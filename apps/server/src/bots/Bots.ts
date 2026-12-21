import {
  BotError,
  BotId,
  MessageId,
  RunId,
  ServerSettingsError,
  ThreadId,
  type BotArchiveInput,
  type BotCoordinateInput,
  type BotCreateInput,
  type BotDismissInspectionInput,
  type BotEmergencyStopInput,
  type BotLookupInput,
  type BotOfferDecision,
  type BotPolicyInput,
  type BotSetGrantInput,
  type BotThreadBindingsInput,
  type ProjectId,
  type BotWorkAcceptInput,
  type BotWorkCreateInput,
  type BotWorkLookupInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeBotActions } from "./BotActions.ts";
import { cancelQueuedBotActions } from "./BotActionStore.ts";
import { readBotAttentionFailures } from "./BotAttention.ts";
import { makeBotCoordination } from "./BotCoordination.ts";
import { makeBotEmergencyStop } from "./BotEmergencyStop.ts";
import { dismissBotInspection, readBotInspections } from "./BotInspections.ts";
import { invalidateMemoryDrafts, makeBotMemoryDrafts } from "./BotMemoryDrafts.ts";
import { BotProfiles } from "./BotProfiles.ts";
import { makeBotRemote } from "./BotRemote.ts";
import { makeBotRoomAttachments } from "./BotRoomAttachments.ts";
import { makeBotRooms } from "./BotRooms.ts";
import { decideMissedRun, readMissedRuns } from "./BotScheduleReviews.ts";
import { readBotThreadBindings } from "./BotThreadBindings.ts";
import { makeBotThreads } from "./BotThreads.ts";
import { makeBotTidy } from "./BotTidy.ts";
import { makeBotMessaging } from "./messaging/BotMessaging.ts";
import { makeBotWork } from "./BotWork.ts";
import { enqueueAcceptedWork, invalidateDisabledBotWorkSchedules } from "./BotWorkSchedules.ts";

const disabled = new BotError({
  reason: "disabled",
  detail: "Enable Bots in General settings first.",
});
const storageError = () =>
  new BotError({ reason: "unavailable", detail: "Bot state is unavailable." });
const isBotError = Schema.is(BotError);
const isSettingsError = Schema.is(ServerSettingsError);

const make = Effect.gen(function* () {
  const profiles = yield* BotProfiles;
  const drafts = yield* makeBotMemoryDrafts(profiles);
  const coordination = yield* makeBotCoordination(profiles);
  const scheduled = yield* ScheduledTasks.ScheduledTaskService;
  const events = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const native = yield* makeBotThreads;
  const revision = yield* SubscriptionRef.make(0);
  const publish = SubscriptionRef.update(revision, (value) => value + 1);
  const messaging = yield* makeBotMessaging(profiles, native, publish);
  const notify = publish.pipe(Effect.andThen(messaging.wakeAlerts));
  const tidy = yield* makeBotTidy(profiles, notify);
  const changed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.tap(() => notify));

  const rooms = yield* makeBotRooms({
    attachments: yield* makeBotRoomAttachments(),
    requireEnabled: profiles.requireEnabled,
    getBot: (id) =>
      profiles.getBot(id).pipe(
        Effect.filterOrFail(
          (bot) => bot !== null,
          () => new BotError({ reason: "not-found", detail: "Bot not found." }),
        ),
      ),
    prepare: (bot, room, threadId, commandId) =>
      profiles.prepare(bot).pipe(
        Effect.flatMap((projectId) =>
          native.openChat({
            bot,
            projectId,
            threadId,
            commandId,
            title: `${room.name} · ${bot.displayName}`,
          }),
        ),
      ),
    send: native.send,
    findRun: (threadId, messageId) =>
      threads.getThreadShell(threadId).pipe(
        Effect.mapError(storageError),
        Effect.flatMap((shell) =>
          shell === null || shell.deletedAt !== null
            ? Effect.succeed(null)
            : native.findRun(threadId, messageId),
        ),
      ),
    cancel: native.cancel,
    hasReceipt: native.hasReceipt,
    admit: profiles.withAdmission,
  });
  const work = yield* makeBotWork({
    onLaunchRejected: notify,
    // Settings file reloads bypass WS admission. Serialize the final reservation, not
    // workspace preparation or the launch, with the settings service's write lock.
    withWorkerReservation: <A, E, R>(reserve: Effect.Effect<A, E, R>) =>
      settings
        .withSettingsSnapshot<A, E | BotError, R>(({ botsEnabled }) =>
          botsEnabled ? reserve : Effect.fail(disabled),
        )
        .pipe(Effect.mapError((error) => (isSettingsError(error) ? storageError() : error))),
    enqueueAcceptedWork: (work) =>
      enqueueAcceptedWork(work).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError((error) => (isBotError(error) ? error : storageError())),
      ),
    workerLimit: () =>
      settings.getSettings.pipe(
        Effect.map((value) => value.botWorkerLimit),
        Effect.mapError(storageError),
      ),
    deviceLimit: settings.getSettings.pipe(
      Effect.map((value) => value.botDeviceWorkerLimit),
      Effect.mapError(storageError),
    ),
    requireEnabled: profiles.requireEnabled,
    requireActive: profiles.requireActive,
    getGrant: profiles.getGrant,
    withAdmission: profiles.withAdmission,
    deliverOwnerAnswer: Effect.fn("Bots.deliverOwnerAnswer")(
      function* ({ work, question, answer, commandId }) {
        const text = `Recorded owner answer for item ${work.id} (${work.title}):\n\n${
          question === null ? "" : `Question:\n${question}\n\n`
        }Answer:\n${answer}`;
        if (work.source?.kind === "room") {
          const [origin] = yield* sql<{ thread_id: string; run_id: string }>`
            SELECT a.thread_id, a.run_id FROM bot_work w JOIN bot_action_store a
              ON a.receipt = w.command_id OR
                 (substr(w.command_id, -7) = ':create' AND a.receipt = substr(w.command_id, 1, length(w.command_id) - 7))
            WHERE w.id = ${work.id} AND a.run_id IS NOT NULL LIMIT 1
          `.pipe(Effect.mapError(storageError));
          if (origin === undefined)
            return { ok: false as const, reason: "The original room turn is unavailable." };
          const roomThreadId = ThreadId.make(origin.thread_id);
          yield* rooms.enqueueOwnerAnswerLocked({
            roomId: work.source.roomId,
            rootId: work.source.rootId,
            botId: work.botId,
            threadId: roomThreadId,
            runId: RunId.make(origin.run_id),
            commandId,
            text,
          });
          return { ok: true as const, roomThreadId };
        }
        if (yield* native.hasReceipt(commandId)) return { ok: true as const };
        const chat =
          work.source === null
            ? yield* profiles.openChatLocked({ botId: work.botId, target: "home", commandId })
            : yield* profiles.getLiveChat(work.botId, work.source.threadId);
        yield* native.send({
          threadId: chat.threadId,
          commandId,
          messageId: MessageId.make(commandId),
          createdBy: "system",
          text,
          attachments: [],
        });
        return { ok: true as const };
      },
      Effect.catch((error) =>
        Effect.succeed({
          ok: false as const,
          reason: error.reason === "unavailable" ? "Could not deliver this answer." : error.detail,
        }),
      ),
    ),
    deliverResult: Effect.fn("Bots.deliverResult")(
      function* (input) {
        yield* profiles.requireEnabled;
        const text = `Worker result for ${input.workId}:\n\n${input.result}`;
        if (input.source.kind === "room") {
          yield* rooms.publishResult({
            roomId: input.source.roomId,
            rootId: input.source.rootId,
            botId: input.botId,
            threadId: input.threadId,
            commandId: input.commandId,
            text,
          });
        } else {
          yield* native.send({
            threadId: input.source.threadId,
            commandId: input.commandId,
            messageId: MessageId.make(input.commandId),
            senderThreadId: input.threadId,
            createdBy: "agent",
            text,
            attachments: [],
          });
        }
        return { ok: true as const };
      },
      Effect.catch((error) => Effect.succeed({ ok: false as const, reason: error.message })),
    ),
  });
  const releasedSlots = yield* Queue.sliding<ThreadId>(1);
  const remote = yield* makeBotRemote({
    profiles,
    native,
    work,
    notify,
    onSlotReleased: (id) => Queue.offer(releasedSlots, id).pipe(Effect.asVoid),
  });
  const changedLinked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    changed(effect).pipe(Effect.tap(() => remote.wakeOutbox));
  const emergencyStop = yield* makeBotEmergencyStop({
    profiles,
    expireWaitingLocked: rooms.expireWaitingLocked,
    stopRemoteLocked: remote.stopRemoteLocked,
  });
  const actions = yield* makeBotActions({ profiles, rooms, native, work, scheduled });

  const safe = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError((error) => (isBotError(error) ? error : storageError())));
  const decideOffer = Effect.fn("Bots.decideOffer")(function* (input: BotOfferDecision) {
    const { decision } = input;
    if (
      decision !== "run_missed" &&
      decision !== "skip_missed" &&
      decision !== "save_draft" &&
      decision !== "discard_draft"
    ) {
      return yield* actions.decideOffer(input);
    }
    return yield* profiles.withAdmission(
      profiles.requireEnabled.pipe(
        Effect.andThen(
          decision === "run_missed" || decision === "skip_missed"
            ? decideMissedRun(input)
            : drafts.decide(input),
        ),
        Effect.provideService(SqlClient.SqlClient, sql),
      ),
    );
  });
  const invalidatePending = sql.withTransaction(
    invalidateDisabledBotWorkSchedules().pipe(
      Effect.andThen(cancelQueuedBotActions(sql)),
      Effect.andThen(invalidateMemoryDrafts()),
      Effect.andThen(tidy.invalidate),
      Effect.andThen(remote.invalidateLocked),
      Effect.provideService(SqlClient.SqlClient, sql),
    ),
  );
  const archive = Effect.fn("Bots.archive")(function* ({ botId, archived }: BotArchiveInput) {
    const result = yield* profiles.withAdmission(
      sql.withTransaction(
        Effect.gen(function* () {
          const bot = yield* profiles.archiveLocked(botId, archived);
          if (archived) yield* rooms.expireWaitingLocked(botId);
          return bot;
        }),
      ),
    );
    if (archived) yield* scheduled.notifyBotArchive;
    return result;
  });
  const remove = Effect.fn("Bots.remove")(function* ({ botId }: BotLookupInput) {
    yield* profiles.withAdmission(
      Effect.gen(function* () {
        yield* sql.withTransaction(
          profiles.softDeleteLocked(botId).pipe(Effect.andThen(rooms.removeBot(botId))),
        );
        yield* scheduled.deleteForBot(botId).pipe(Effect.mapError(storageError));
      }),
    );
    yield* rooms.reconcile();
    yield* notify;
  });
  const createWork = Effect.fn("Bots.createWork")(function* (input: BotWorkCreateInput) {
    if (input.source !== null) {
      // This owner-facing call has no authenticated originating Bot turn.
      return yield* new BotError({
        reason: "forbidden",
        detail: "This action cannot assign a Bot turn as its source.",
      });
    }
    return yield* work.create(input);
  });
  const update = Effect.fn("Bots.update")(function* (
    input: Parameters<typeof profiles.updateLocked>[0],
  ) {
    return yield* profiles
      .withAdmission(
        Effect.gen(function* () {
          const bot = yield* profiles.updateLocked(input);
          if (input.paused === true) yield* rooms.expireWaitingLocked(bot.id);
          return bot;
        }),
      )
      .pipe(Effect.mapError((error) => (isBotError(error) ? error : storageError())));
  });
  const settle = Effect.fn("Bots.settle")(function* (threadId?: ThreadId) {
    if (threadId?.startsWith("bot-im:")) return yield* messaging.wake;
    if (threadId?.startsWith("bot-chat-")) yield* messaging.wake;
    const workerThread =
      threadId === undefined ||
      (yield* sql<{ found: number }>`
      SELECT 1 AS found FROM bot_work_workers WHERE thread_id = ${threadId}
    `.pipe(Effect.map(([row]) => row !== undefined)));
    const actionChanged = yield* actions
      .reconcile(threadId, workerThread)
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Bot action reconciliation did not complete", cause).pipe(
            Effect.as(false),
          ),
        ),
      );
    const roomThread = threadId === undefined || (yield* rooms.ownsThread(threadId));
    const answerThreads = workerThread ? yield* work.reconcile() : [];
    if (roomThread) yield* rooms.reconcile(threadId);
    if (threadId !== undefined)
      for (const answerThread of answerThreads)
        if (!roomThread || answerThread !== threadId) yield* rooms.reconcile(answerThread);
    yield* scheduled.reconcileBotResults(threadId);
    if (roomThread || workerThread || actionChanged) yield* notify;
  });
  const report = (cause: unknown) =>
    Effect.logWarning("Bot reconciliation did not complete", cause);
  // Rejected remote reservations have no terminal run event. A single wake scans
  // the whole waiting queue, outside the inbox's admission permit.
  yield* Stream.fromQueue(releasedSlots).pipe(
    Stream.runForEach((id) =>
      profiles.requireEnabled.pipe(
        Effect.andThen(actions.reconcile(id, true)),
        Effect.tap(() => notify),
        Effect.catch(report),
      ),
    ),
    Effect.forkScoped,
  );
  const deliverOwnerAnswers = Effect.fn("Bots.deliverOwnerAnswers")(function* () {
    for (const threadId of yield* work.reconcileOwnerAnswers()) yield* rooms.reconcile(threadId);
  }, Effect.catch(report));
  const reconcileRemovedBots = profiles.withAdmission(
    Effect.gen(function* () {
      const pending = yield* sql<{ readonly id: string }>`
        SELECT p.id FROM bot_profiles p
        WHERE p.deleted_at IS NOT NULL AND (
          EXISTS (SELECT 1 FROM bot_schedule_bindings b WHERE b.bot_id = p.id)
          OR EXISTS (SELECT 1 FROM bot_schedule_results r WHERE r.bot_id = p.id)
        )
      `;
      for (const { id } of pending) yield* scheduled.deleteForBot(BotId.make(id));
    }),
  );
  const changes = yield* settings.subscribeChanges;
  yield* changes.pipe(
    Stream.changesWith(
      (previous, next) =>
        previous.botsEnabled === next.botsEnabled &&
        previous.botWorkerLimit === next.botWorkerLimit &&
        previous.botDeviceWorkerLimit === next.botDeviceWorkerLimit &&
        previous.textGenerators === next.textGenerators,
    ),
    Stream.runForEach(({ botsEnabled: enabled }) =>
      (enabled
        ? settle()
        : profiles.withAdmission(
            invalidatePending.pipe(
              Effect.andThen(rooms.expireWaitingLocked()),
              Effect.tap(() => remote.wakeOutbox),
            ),
          )
      ).pipe(Effect.andThen(messaging.refresh), Effect.andThen(notify), Effect.catch(report)),
    ),
    Effect.forkScoped,
  );
  yield* scheduled.changes.pipe(
    Stream.runForEach(() =>
      profiles.readEnabled.pipe(Effect.flatMap((enabled) => (enabled ? notify : Effect.void))),
    ),
    Effect.forkScoped,
  );
  yield* Effect.gen(function* () {
    const afterSequence = yield* events.latestSequence();
    yield* reconcileRemovedBots;
    const enabled = yield* profiles.withAdmission(
      Effect.gen(function* () {
        const enabled = yield* profiles.readEnabled;
        if (!enabled) yield* invalidatePending;
        return enabled;
      }),
    );
    if (enabled) yield* settle().pipe(Effect.catch(report));
    yield* events.stream({ afterSequence, eventType: "run.updated" }).pipe(
      Stream.runForEach(({ event }) => {
        if (
          event.type !== "run.updated" ||
          !["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(
            event.payload.status,
          )
        )
          return Effect.void;
        return profiles.readEnabled.pipe(
          Effect.flatMap((enabled) => (enabled ? settle(event.payload.threadId) : Effect.void)),
          Effect.catch(report),
        );
      }),
    );
  }).pipe(
    Effect.tapError(report),
    // oxlint-disable-next-line t3code/no-unbounded-retry -- the event subscription must recover until the service scope closes
    Effect.retry(Schedule.spaced("1 second")),
    Effect.forkScoped,
  );

  const watch = SubscriptionRef.changes(revision).pipe(
    Stream.mapEffect((value) =>
      profiles.readEnabled.pipe(
        Effect.flatMap((enabled) => (enabled ? Effect.succeed(value) : Effect.fail(disabled))),
      ),
    ),
  );
  return {
    stageAction: actions.stage,
    list: profiles.list,
    archived: profiles.archived,
    archive: (input: BotArchiveInput) =>
      changed(safe(archive(input)).pipe(Effect.tap(() => messaging.refresh))),
    coordination: coordination.read,
    coordinate: (input: BotCoordinateInput) => changedLinked(coordination.assign(input)),
    tidy: tidy.command,
    messaging: messaging.command,
    dispatchChannelMessage: messaging.dispatchLocal,
    recordTidySource: tidy.record,
    attentionFailures: (session: string | null) =>
      safe(
        profiles.requireEnabled.pipe(
          Effect.andThen(readBotAttentionFailures()),
          Effect.zipWith(
            Effect.all([
              actions.offers,
              readBotInspections(),
              profiles.withAdmission(Effect.all([readMissedRuns(), drafts.read()])),
              tidy.attention(session),
            ]),
            (snapshot, [offers, inspections, [missed, memory], summaries]) => ({
              ...snapshot,
              ...(summaries.length === 0 ? {} : { tidy: summaries }),
              offers,
              ...inspections,
              scheduleReviews: [...missed, ...memory],
            }),
          ),
          Effect.provideService(SqlClient.SqlClient, sql),
        ),
      ),
    decideOffer: (input: BotOfferDecision) => changed(safe(decideOffer(input))),
    dismissInspection: (input: BotDismissInspectionInput) =>
      changed(
        safe(
          profiles.withAdmission(
            profiles.requireEnabled.pipe(
              Effect.andThen(dismissBotInspection(input)),
              Effect.provideService(SqlClient.SqlClient, sql),
            ),
          ),
        ),
      ),
    threadBindings: (input: BotThreadBindingsInput) =>
      safe(readBotThreadBindings(input).pipe(Effect.provideService(SqlClient.SqlClient, sql))),
    detail: Effect.fn("Bots.detail")(function* (
      { botId }: BotLookupInput,
      session: string | null = null,
    ) {
      const detail = yield* profiles.detail(botId);
      if (!session || detail.bot.archivedAt) return detail;
      const tidyStatus = yield* tidy.status(botId, session);
      return tidyStatus ? { ...detail, tidyStatus } : detail;
    }),
    create: (input: BotCreateInput) => changed(profiles.create(input)),
    setPolicy: (input: BotPolicyInput) =>
      changed(
        profiles.setPolicy(input).pipe(Effect.tap(() => settle().pipe(Effect.catch(report)))),
      ),
    emergencyStop: (input: BotEmergencyStopInput) =>
      safe(emergencyStop(input)).pipe(
        Effect.ensuring(
          notify.pipe(Effect.andThen(remote.wakeOutbox), Effect.andThen(messaging.refresh)),
        ),
      ),
    remote: remote.remote,
    update: (input: Parameters<typeof profiles.updateLocked>[0]) =>
      changed(
        update(input).pipe(
          Effect.tap(() => messaging.refresh),
          Effect.tap(() => deliverOwnerAnswers()),
        ),
      ),
    remove: (input: BotLookupInput) => safe(remove(input)).pipe(Effect.ensuring(messaging.refresh)),
    chat: (input: Parameters<typeof profiles.openChat>[0]) => changed(profiles.openChat(input)),
    readHome: profiles.readHome,
    saveHome: (input: Parameters<typeof profiles.saveHome>[0]) => changed(profiles.saveHome(input)),
    setGrant: (input: BotSetGrantInput) => changedLinked(profiles.setGrant(input)),
    rooms: safe(rooms.snapshot),
    room: (input: Parameters<typeof rooms.room>[0]) => safe(rooms.room(input)),
    saveGroup: (input: Parameters<typeof rooms.saveGroup>[0]) =>
      changedLinked(safe(rooms.saveGroup(input))),
    createRoom: (input: Parameters<typeof rooms.createRoom>[0]) =>
      changed(safe(rooms.createRoom(input))),
    post: (input: Parameters<typeof rooms.post>[0]) => changed(safe(rooms.post(input))),
    stopRoom: (input: Parameters<typeof rooms.stop>[0]) => changedLinked(safe(rooms.stop(input))),
    resolveRoot: (input: Parameters<typeof rooms.resolveRoot>[0]) =>
      changedLinked(safe(rooms.resolveRoot(input))),
    listWork: ({ botId }: BotLookupInput) => safe(work.list(botId)),
    getWork: ({ workId }: BotWorkLookupInput) => safe(work.get(workId)),
    activeWorkers: ({ botId, projectId }: BotLookupInput & { readonly projectId?: ProjectId }) =>
      safe(work.activeWorkers(botId, projectId)),
    createWork: (input: BotWorkCreateInput) => changed(safe(createWork(input))),
    acceptWork: (input: BotWorkAcceptInput) => changed(safe(work.accept(input))),
    updateWork: (input: Parameters<typeof work.update>[0], owner: boolean) =>
      changed(safe(work.update(input, owner)).pipe(Effect.tap(() => deliverOwnerAnswers()))),
    dispatchWork: (input: Parameters<typeof work.dispatch>[0]) =>
      changed(safe(work.dispatch(input))),
    instructWork: (input: Parameters<typeof work.instruct>[0]) =>
      changed(safe(work.instruct(input))),
    stopWork: (input: Parameters<typeof work.stop>[0]) => changed(safe(work.stop(input))),
    watch,
  };
});

export class Bots extends Context.Service<Bots, Effect.Success<typeof make>>()(
  "work-hub/bots/Bots",
) {}

export const layer = Layer.effect(Bots, make);
