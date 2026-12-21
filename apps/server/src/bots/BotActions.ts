// oxlint-disable effecttsgo/node-builtin-import -- approval commands require random identifiers.
import * as NodeCrypto from "node:crypto";
import {
  BotError,
  type BotId,
  type BotProfile,
  CommandId,
  MessageId,
  OrchestrationV2ConversationMessageJson,
  RunId,
  ThreadId,
  BotOffer,
  BotOfferResult,
  type BotWorkDispatchInput,
  type BotWorkSource,
  type BotOfferDecision,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { decodeBotActionRequest } from "./BotActionRequest.ts";
import { liveOrdinaryThread } from "./BotCoordination.ts";
import { makeBotActionStore } from "./BotActionStore.ts";
import type { BotProfiles } from "./BotProfiles.ts";
import type { makeBotRooms } from "./BotRooms.ts";
import type { makeBotThreads } from "./BotThreads.ts";
import type { makeBotWork } from "./BotWork.ts";
import { resolveRoomMentions } from "./RoomMentions.ts";
import type * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";

const actionError = (detail: string) => new BotError({ reason: "forbidden", detail });
const isBotError = Schema.is(BotError);
const decodeRequest = (request: string) =>
  decodeBotActionRequest(request).pipe(
    Effect.tapError((error) => Effect.logDebug("Bot action decoding failed", error._tag)),
    Effect.mapError(() => new BotError({ reason: "invalid", detail: "Invalid Bot action." })),
  );
const decodeMessage = Schema.decodeEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const offerJson = Schema.fromJsonString(BotOffer);
const resultJson = Schema.fromJsonString(BotOfferResult);
const encodeOffer = Schema.encodeEffect(offerJson);
const decodeOffer = Schema.decodeEffect(offerJson);
const encodeResult = Schema.encodeEffect(resultJson);
const decodeResult = Schema.decodeEffect(resultJson);
const encodeDecision = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const invalidOfferData = () =>
  new BotError({ reason: "unavailable", detail: "Cannot read or save Bot offer." });
const encodeChatMarker = (bot: Pick<BotProfile, "id" | "runtimeMode" | "modelSelection">) =>
  encodeDecision({
    kind: "chat",
    botId: bot.id,
    runtimeMode: bot.runtimeMode,
    modelSelection: bot.modelSelection,
  }).pipe(Effect.mapError(invalidOfferData));
const terminalProofLifetimeMs = 24 * 60 * 60 * 1_000;

export const makeBotActions = Effect.fn("BotActions.make")(function* (deps: {
  readonly profiles: BotProfiles["Service"];
  readonly rooms: Effect.Success<ReturnType<typeof makeBotRooms>>;
  readonly native: Effect.Success<typeof makeBotThreads>;
  readonly work: Effect.Success<ReturnType<typeof makeBotWork>>;
  readonly scheduled: ScheduledTasks.ScheduledTaskService["Service"];
}) {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* makeBotActionStore;
  const { profiles, rooms, native, work, scheduled } = deps;

  const commandReceipt = (commandId: string) =>
    sql<{
      readonly aggregate_kind: string;
      readonly aggregate_id: string;
      readonly command_type: string;
      readonly status: string;
    }>`SELECT aggregate_kind, aggregate_id, command_type, status FROM orchestration_command_receipts WHERE command_id = ${commandId}`.pipe(
      Effect.map(([receipt]) => receipt ?? null),
    );

  const sourceMessage = Effect.fn("BotActions.sourceMessage")(function* (
    threadId: ThreadId,
    runId: RunId,
    receipt: string,
  ) {
    const [record] = yield* sql<{ payload: string; interaction_mode: string | null }>`
      SELECT m.payload_json AS payload,
        json_extract(a.payload_json, '$.startedModes.interactionMode') AS interaction_mode
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_threads th ON th.thread_id = r.thread_id
        AND th.archived_at IS NULL AND th.deleted_at IS NULL
        AND json_extract(th.payload_json, '$.linkOrigin') IS NULL
        AND json_extract(th.payload_json, '$.guestShare') IS NULL
        AND COALESCE(json_extract(th.payload_json, '$.handoff.state'), '') NOT IN ('departing', 'departed')
      JOIN orchestration_v2_projection_run_attempts a
        ON a.attempt_id = json_extract(r.payload_json, '$.activeAttemptId')
        AND a.run_id = r.run_id AND a.thread_id = r.thread_id AND a.status = 'completed'
      JOIN orchestration_v2_projection_messages m
        ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
        AND m.thread_id = r.thread_id AND m.role = 'user'
      WHERE r.run_id = ${runId} AND r.thread_id = ${threadId} AND r.status = 'completed'
        AND (SELECT count(*) FROM orchestration_v2_projection_run_attempts x WHERE x.run_id = r.run_id AND x.thread_id = r.thread_id) = 1
        AND 1 = (
          SELECT count(*) FROM bot_action_store s
          JOIN orchestration_v2_projection_provider_turns t
            ON t.thread_id = r.thread_id AND t.run_attempt_id = a.attempt_id
            AND (a.provider_turn_id IS NULL OR t.provider_turn_id = a.provider_turn_id)
            AND t.provider_thread_id = a.provider_thread_id AND t.node_id = a.root_node_id
            AND t.status = 'completed'
          WHERE s.receipt = ${receipt} AND s.thread_id = r.thread_id AND s.run_id = r.run_id
            AND (s.staged_run_id = r.run_id OR (s.staged_run_id IS NULL
              AND json_extract(t.payload_json, '$.botActionProviderSessionId') = s.provider_session_id
              AND EXISTS (SELECT 1 FROM json_each(t.payload_json, '$.botActionReceipts') proof
                WHERE json_extract(proof.value, '$.receipt') = s.receipt
                  AND json_extract(proof.value, '$.requestSha256') = s.request_sha256)))
        )
    `;
    if (record === undefined) return yield* actionError("The source run is no longer available.");
    if (record.interaction_mode !== "default")
      return yield* actionError("The source run does not allow Bot actions.");
    const message = yield* decodeMessage(record.payload);
    if (
      message.id.startsWith("bot-im:") ||
      message.createdBy !== "user" ||
      message.context?.guest != null ||
      (message.creationSource !== "web" && message.creationSource !== "mobile") ||
      message.senderThreadId !== undefined ||
      message.linkedSender !== undefined ||
      message.scheduledTaskId !== undefined ||
      message.notification !== undefined ||
      message.idleCompaction !== undefined ||
      message.workflowScript === true ||
      message.delegatedCompletion !== undefined
    )
      return yield* actionError("Only the original owner message permits this request.");
    return message;
  });

  const checkCoordinatorGrant = Effect.fn("BotActions.checkCoordinatorGrant")(function* (
    threadId: ThreadId,
    handle: string,
  ) {
    const [revoked] = yield* sql`
      SELECT 1 FROM bot_thread_coordination c
      JOIN bot_profiles b ON b.id = c.bot_id
      WHERE c.thread_id = ${threadId} AND b.handle = ${handle}
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads t
          JOIN bot_project_grants g ON g.bot_id = c.bot_id AND g.project_id = t.project_id
          WHERE t.thread_id = c.thread_id AND ${liveOrdinaryThread(sql)}
        )
    `.pipe(Effect.mapError(invalidOfferData));
    if (revoked) return yield* actionError("The coordinator no longer has project access.");
  });

  const validateOffer = Effect.fn("BotActions.validateOffer")(function* (
    offer: BotOffer,
    sourceBotId: string | null,
  ) {
    yield* profiles.requireEnabled;
    const message = yield* sourceMessage(offer.sourceThreadId, offer.runId, offer.receipt);
    const binding = yield* profiles.ownership.lookup(offer.sourceThreadId);
    if (offer.type === "create_schedule" || offer.type === "propose_memory") {
      const [stored] = yield* sql<{
        request: string;
        request_sha256: string;
        coordination_marker: string | null;
        memory_revision: string | null;
      }>`
        SELECT request, request_sha256, coordination_marker, memory_revision FROM bot_action_store
        WHERE receipt = ${offer.receipt} AND thread_id = ${offer.sourceThreadId} AND run_id = ${offer.runId}
      `.pipe(Effect.mapError(invalidOfferData));
      const bot = yield* profiles.requireActive(offer.botId);
      const marker = yield* encodeChatMarker(bot);
      if (
        stored === undefined ||
        stored.coordination_marker !== marker ||
        stored.request_sha256 !==
          NodeCrypto.createHash("sha256").update(stored.request, "utf8").digest("hex") ||
        binding?.kind !== "chat" ||
        binding.botId !== offer.botId ||
        sourceBotId !== offer.botId
      )
        return yield* actionError("The source Bot chat has changed.");
      const request = yield* decodeRequest(stored.request);
      if (request.type !== offer.type) return yield* actionError("The source request has changed.");
      if (bot.handle !== offer.handle) return yield* actionError("The target Bot has changed.");
      if (offer.type === "propose_memory" && request.type === "propose_memory") {
        if (request.text !== offer.text || stored.memory_revision !== offer.revision)
          return yield* actionError("The memory request has changed.");
      } else if (offer.type === "create_schedule" && request.type === "create_schedule") {
        if (
          !Equal.equals(
            [
              request.title,
              request.prompt,
              request.enabled,
              request.schedule,
              request.target,
              request.resultTarget,
              request.source,
              bot.runtimeMode,
              bot.modelSelection,
            ],
            [
              offer.title,
              offer.prompt,
              offer.enabled,
              offer.schedule,
              offer.target,
              offer.resultTarget,
              offer.source,
              offer.runtimeMode,
              offer.modelSelection,
            ],
          )
        )
          return yield* actionError("The schedule request or Bot configuration has changed.");
      }
      return;
    }
    if (offer.type === "propose_bot") {
      const [stored] = yield* sql<{
        request: string;
        request_sha256: string;
        coordination_marker: string | null;
      }>`SELECT request, request_sha256, coordination_marker FROM bot_action_store
        WHERE receipt = ${offer.receipt} AND thread_id = ${offer.sourceThreadId} AND run_id = ${offer.runId}`;
      if (
        stored === undefined ||
        stored.request_sha256 !==
          NodeCrypto.createHash("sha256").update(stored.request, "utf8").digest("hex")
      )
        return yield* actionError("The source request has changed.");
      const request = yield* decodeRequest(stored.request);
      if (
        request.type !== "propose_bot" ||
        !Equal.equals(
          [request.handle, request.displayName, request.purpose],
          [offer.handle, offer.displayName, offer.purpose],
        )
      )
        return yield* actionError("The source request has changed.");
      if (binding?.kind === "chat" && binding.botId === sourceBotId) {
        yield* profiles.requireActive(binding.botId);
        const marker = yield* encodeDecision({ kind: "proposal-chat", botId: binding.botId }).pipe(
          Effect.mapError(invalidOfferData),
        );
        const [legacy] =
          stored.coordination_marker === null
            ? yield* sql`SELECT 1 FROM bot_offers WHERE receipt = ${offer.receipt} AND source_bot_id = ${binding.botId}`
            : [];
        if (stored.coordination_marker !== marker && legacy === undefined)
          return yield* actionError("The source conversation has changed.");
      } else if (binding === null && sourceBotId === null) {
        const [thread] = yield* sql<{
          project_id: string;
        }>`SELECT t.project_id FROM orchestration_v2_projection_threads t
          WHERE t.thread_id = ${offer.sourceThreadId} AND ${liveOrdinaryThread(sql)}
            AND json_extract(t.payload_json, '$.guestShare') IS NULL`;
        if (thread === undefined) return yield* actionError("The source conversation has changed.");
        const marker = yield* encodeDecision({
          kind: "proposal-ordinary",
          projectId: thread.project_id,
        }).pipe(Effect.mapError(invalidOfferData));
        if (stored.coordination_marker !== marker)
          return yield* actionError("The source conversation has changed.");
      } else return yield* actionError("The source conversation has changed.");
      return;
    }
    if (binding !== null) return yield* actionError("Only an owner conversation can ask a Bot.");
    const bot = yield* profiles.requireActive(offer.botId);
    if (bot.handle !== offer.handle) return yield* actionError("The target Bot has changed.");
    yield* checkCoordinatorGrant(offer.sourceThreadId, offer.handle);
    if (sourceBotId !== null) {
      const [current] = yield* sql`
        SELECT 1 FROM bot_thread_coordination c
        JOIN orchestration_v2_projection_threads t ON t.thread_id = c.thread_id
        WHERE c.thread_id = ${offer.sourceThreadId} AND c.bot_id = ${offer.botId}
          AND ('coordinator:' || c.revision || ':' || c.bot_id) = ${sourceBotId}
          AND ${liveOrdinaryThread(sql)}
      `.pipe(Effect.mapError(invalidOfferData));
      if (current === undefined) return yield* actionError("The coordination has changed.");
    }
    const members = (yield* profiles.list)
      .filter((member) => !member.paused)
      .map((member) => ({ botId: member.id, handle: member.handle, displayName: member.handle }));
    const { recipientBotIds } = resolveRoomMentions({
      text: message.text,
      members,
      senderBotId: "",
      defaultReply: { mode: "mention-only" },
    });
    if (!recipientBotIds.includes(offer.botId))
      return yield* actionError("The owner did not mention this Bot in the original message.");
  });

  const stage = Effect.fn("BotActions.stage")(function* (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: string;
    readonly request: string;
    readonly stagedRunId?: RunId | undefined;
  }) {
    return yield* profiles.withAdmission(
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* profiles.requireEnabled;
            if (input.threadId.startsWith("bot-im:"))
              return yield* actionError("Bot actions are unavailable for IM messages.");
            const [imRun] = yield* sql`
              SELECT 1 FROM orchestration_v2_projection_runs r
              WHERE r.thread_id = ${input.threadId}
                AND substr(json_extract(r.payload_json, '$.userMessageId'), 1, 7) = 'bot-im:'
                AND (r.run_id = ${input.stagedRunId ?? null} OR
                  (r.status IN ('preparing', 'starting', 'running', 'waiting')))
              LIMIT 1
            `;
            if (imRun !== undefined)
              return yield* actionError("Bot actions are unavailable for IM messages.");
            const binding = yield* profiles.ownership.lookup(input.threadId);
            const request = yield* decodeRequest(input.request);
            if (binding === null && request.type !== "ask_bot" && request.type !== "propose_bot")
              return yield* actionError(
                "Only Bot chats and active room turns can manage Bot work.",
              );
            if (request.type === "ask_bot")
              yield* checkCoordinatorGrant(input.threadId, request.handle);
            if (binding !== null) {
              if (
                (binding.kind !== "chat" && binding.kind !== "room") ||
                request.type === "ask_bot" ||
                ((request.type === "propose_bot" ||
                  request.type === "create_schedule" ||
                  request.type === "propose_memory") &&
                  binding.kind !== "chat")
              )
                return yield* actionError("This action is not available in this thread.");
              yield* profiles.requireActive(binding.botId);
            }
            const [coordinator] =
              request.type === "ask_bot"
                ? yield* sql<{ readonly marker: string }>`
        SELECT 'coordinator:' || c.revision || ':' || c.bot_id AS marker
        FROM bot_thread_coordination c JOIN bot_profiles b ON b.id = c.bot_id
        WHERE c.thread_id = ${input.threadId} AND b.handle = ${request.handle}
      `
                : [];
            const receipt = yield* store.stage(input).pipe(
              Effect.tapError((error) => Effect.logDebug("Bot action staging failed", error._tag)),
              Effect.mapError(
                () => new BotError({ reason: "unavailable", detail: "Cannot stage action." }),
              ),
            );
            if (coordinator !== undefined)
              yield* sql`
        UPDATE bot_action_store SET coordination_marker = ${coordinator.marker} WHERE receipt = ${receipt}
      `;
            if (request.type === "propose_bot") {
              let marker: string;
              if (binding?.kind === "chat") {
                const [thread] = yield* sql`SELECT 1 FROM orchestration_v2_projection_threads t
                  WHERE t.thread_id = ${input.threadId} AND t.deleted_at IS NULL AND t.archived_at IS NULL
                    AND json_extract(t.payload_json, '$.guestShare') IS NULL
                    AND json_extract(t.payload_json, '$.linkOrigin') IS NULL
                    AND COALESCE(json_extract(t.payload_json, '$.handoff.state'), '') NOT IN ('departing', 'departed')`;
                if (thread === undefined)
                  return yield* actionError("The source conversation is not eligible.");
                marker = yield* encodeDecision({
                  kind: "proposal-chat",
                  botId: binding.botId,
                }).pipe(Effect.mapError(invalidOfferData));
              } else {
                const [thread] = yield* sql<{
                  project_id: string;
                }>`SELECT t.project_id FROM orchestration_v2_projection_threads t
                  WHERE t.thread_id = ${input.threadId} AND ${liveOrdinaryThread(sql)}
                    AND json_extract(t.payload_json, '$.guestShare') IS NULL`;
                if (thread === undefined)
                  return yield* actionError("The source conversation is not eligible.");
                marker = yield* encodeDecision({
                  kind: "proposal-ordinary",
                  projectId: thread.project_id,
                }).pipe(Effect.mapError(invalidOfferData));
              }
              yield* sql`UPDATE bot_action_store SET coordination_marker = ${marker} WHERE receipt = ${receipt}`;
            }
            if (
              (request.type === "create_schedule" || request.type === "propose_memory") &&
              binding?.kind === "chat"
            ) {
              const bot = yield* profiles.requireActive(binding.botId);
              const marker = yield* encodeChatMarker(bot);
              const revision =
                request.type === "propose_memory"
                  ? (yield* profiles.readHome({ botId: binding.botId, file: "MEMORY.md" })).revision
                  : null;
              yield* sql`UPDATE bot_action_store SET coordination_marker = ${marker}, memory_revision = ${revision} WHERE receipt = ${receipt}`;
            }
            return receipt;
          }),
        )
        .pipe(Effect.mapError((error) => (isBotError(error) ? error : invalidOfferData()))),
    );
  });

  const applyLocked = Effect.fn("BotActions.applyLocked")(function* (action: {
    readonly receipt: string;
    readonly threadId: string;
    readonly runId: string;
    readonly request: string;
    readonly createdAt: number;
  }) {
    yield* profiles.requireEnabled;
    const threadId = ThreadId.make(action.threadId);
    const runId = RunId.make(action.runId);
    if (threadId.startsWith("bot-im:"))
      return yield* actionError("Bot actions are unavailable for IM messages.");
    const [sourceRun] = yield* sql<{ readonly message_id: string | null }>`
      SELECT json_extract(payload_json, '$.userMessageId') AS message_id
      FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} AND run_id = ${runId}
    `;
    if (sourceRun === undefined || typeof sourceRun.message_id !== "string")
      return yield* actionError("The source run is no longer available.");
    if (sourceRun.message_id.startsWith("bot-im:"))
      return yield* actionError("Bot actions are unavailable for IM messages.");
    const commandId = CommandId.make(action.receipt);
    const request = yield* decodeRequest(action.request);
    const binding = yield* profiles.ownership.lookup(threadId);
    if (
      request.type === "ask_bot" ||
      request.type === "propose_bot" ||
      request.type === "create_schedule" ||
      request.type === "propose_memory"
    ) {
      if (request.type === "ask_bot") {
        const receipt = yield* commandReceipt(action.receipt);
        if (receipt !== null) {
          const [target] = yield* sql<{ readonly thread_id: string }>`
            SELECT c.thread_id FROM bot_chats c JOIN bot_profiles b ON b.id = c.bot_id
            WHERE c.thread_id = ${receipt.aggregate_id} AND b.handle = ${request.handle}
          `;
          if (
            receipt.aggregate_kind === "thread" &&
            receipt.command_type === "message.dispatch" &&
            receipt.status === "accepted" &&
            target !== undefined
          )
            return;
          return yield* actionError(
            "The earlier Bot send was not accepted for the expected target.",
          );
        }
      }
      const now = yield* Clock.currentTimeMillis;
      const expiresAt = action.createdAt + terminalProofLifetimeMs;
      if (now >= expiresAt) return yield* actionError("The offer has expired.");
      let offer: BotOffer;
      if (request.type === "ask_bot") {
        const target = (yield* profiles.list).find(
          (bot) => bot.handle === request.handle && !bot.paused,
        );
        if (target === undefined)
          return yield* actionError("The target Bot is no longer available.");
        offer = {
          receipt: action.receipt,
          sourceThreadId: threadId,
          runId,
          expiresAt,
          ...request,
          botId: target.id,
        };
      } else if (request.type === "propose_bot") {
        offer = { receipt: action.receipt, sourceThreadId: threadId, runId, expiresAt, ...request };
      } else {
        const [staged] = yield* sql<{
          coordination_marker: string | null;
          memory_revision: string | null;
        }>`SELECT coordination_marker, memory_revision FROM bot_action_store WHERE receipt = ${action.receipt} AND thread_id = ${threadId} AND run_id = ${runId}`;
        if (binding?.kind !== "chat") return yield* actionError("The source Bot chat has changed.");
        const bot = yield* profiles.requireActive(binding.botId);
        const marker = yield* encodeChatMarker(bot);
        if (staged?.coordination_marker !== marker)
          return yield* actionError("The source Bot chat has changed.");
        if (request.type === "create_schedule") {
          offer = {
            receipt: action.receipt,
            sourceThreadId: threadId,
            runId,
            expiresAt,
            ...request,
            botId: bot.id,
            handle: bot.handle,
            runtimeMode: bot.runtimeMode,
            modelSelection: bot.modelSelection,
          };
        } else {
          if (staged.memory_revision === null)
            return yield* actionError("The memory revision is unavailable.");
          offer = {
            receipt: action.receipt,
            sourceThreadId: threadId,
            runId,
            expiresAt,
            ...request,
            botId: bot.id,
            handle: bot.handle,
            revision: staged.memory_revision,
          };
        }
      }
      const [coordinator] =
        offer.type === "ask_bot"
          ? yield* sql<{ readonly marker: string }>`
        SELECT coordination_marker AS marker FROM bot_action_store
        WHERE receipt = ${action.receipt} AND thread_id = ${threadId} AND coordination_marker IS NOT NULL
      `.pipe(Effect.mapError(invalidOfferData))
          : [];
      const sourceBotId =
        request.type !== "ask_bot" && binding?.kind === "chat"
          ? binding.botId
          : (coordinator?.marker ?? null);
      yield* validateOffer(offer, sourceBotId);
      const commandId = `workhub-bot-offer:${NodeCrypto.randomUUID()}`;
      const encodedOffer = yield* encodeOffer(offer).pipe(Effect.mapError(invalidOfferData));
      yield* sql`INSERT INTO bot_offers (receipt, thread_id, run_id, offer_json, expires_at, command_id, source_bot_id)
        VALUES (${action.receipt}, ${threadId}, ${runId}, ${encodedOffer}, ${expiresAt}, ${commandId}, ${sourceBotId})
        ON CONFLICT(receipt) DO NOTHING`;
      return;
    }
    // A recorded run may have been rolled back or removed before crash recovery.
    const [record] = yield* sql<{
      readonly payload: string;
      readonly interaction_mode: string | null;
    }>`
      SELECT m.payload_json AS payload,
        json_extract(a.payload_json, '$.startedModes.interactionMode') AS interaction_mode
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_run_attempts a
        ON a.attempt_id = json_extract(r.payload_json, '$.activeAttemptId')
        AND a.run_id = r.run_id AND a.status = 'completed'
      JOIN orchestration_v2_projection_messages m
        ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
        AND m.thread_id = r.thread_id AND m.role = 'user'
      WHERE r.run_id = ${runId} AND r.thread_id = ${threadId} AND r.status = 'completed'
    `;
    if (record === undefined) return yield* actionError("The source run is no longer available.");
    if (record.interaction_mode !== "default")
      return yield* actionError("The source run does not allow Bot actions.");
    const message = yield* decodeMessage(record.payload);
    if (binding === null || (binding.kind !== "chat" && binding.kind !== "room"))
      return yield* actionError("Only Bot chats and active room turns can manage Bot work.");
    yield* profiles.requireActive(binding.botId);
    let source: BotWorkSource = { kind: "thread", threadId };
    if (binding.kind === "room") {
      const room = yield* rooms.sourceForRun(threadId, runId);
      if (room === null || room.botId !== binding.botId)
        return yield* actionError("The room request has stopped or the membership has changed.");
      source = { kind: "room", roomId: room.roomId, rootId: room.rootId };
    }
    const dispatch = Effect.fn("BotActions.dispatch")(function* (input: BotWorkDispatchInput) {
      const launched = yield* work.dispatchAutomaticLocked(input);
      if (launched === null) {
        yield* store.queue({
          receipt: action.receipt,
          runId,
          workId: input.workId,
          rootId: source.kind === "room" ? source.rootId : null,
        });
        return "queued" as const;
      }
      if (launched.runId === null)
        return yield* new BotError({
          reason: "unavailable",
          detail: "Worker launch is unconfirmed.",
        });
    });
    switch (request.type) {
      case "reply_to_source": {
        const target = message.senderThreadId;
        if (
          binding.kind !== "chat" ||
          message.createdBy !== "agent" ||
          target === undefined ||
          target === threadId ||
          (yield* profiles.ownership.lookup(target)) !== null
        )
          return yield* actionError("This turn has no eligible originating thread to reply to.");
        yield* native.send({
          threadId: target,
          messageId: MessageId.make(commandId),
          commandId,
          senderThreadId: threadId,
          createdBy: "agent",
          text: request.text,
          attachments: [],
        });
        return;
      }
      case "create_work":
        if ((yield* profiles.getGrant(binding.botId, request.projectId)) === null)
          return yield* actionError("This Bot is not authorized for the requested project.");
        yield* work.createLocked({ ...request, source, botId: binding.botId, commandId });
        return;
      case "create_and_dispatch_work": {
        if ((yield* profiles.getGrant(binding.botId, request.projectId)) === null)
          return yield* actionError("This Bot is not authorized for the requested project.");
        const item = yield* work.createLocked({
          ...request,
          source,
          botId: binding.botId,
          commandId: CommandId.make(`${commandId}:create`),
        });
        return yield* dispatch({
          workId: item.id,
          text: request.text,
          ...(request.mode === undefined ? {} : { mode: request.mode }),
          ...(request.baseRef === undefined ? {} : { baseRef: request.baseRef }),
          commandId: CommandId.make(`${commandId}:dispatch`),
        });
      }
      case "dispatch_work":
      case "update_work": {
        const detail = yield* work.get(request.workId);
        if (detail.work.botId !== binding.botId)
          return yield* actionError("The requested item does not belong to this Bot.");
        if (request.type === "dispatch_work") return yield* dispatch({ ...request, commandId });
        yield* work.updateLocked({ ...request, commandId });
        return;
      }
    }
  });

  const reconcile = Effect.fn("BotActions.reconcile")(function* (
    threadId?: ThreadId,
    includeQueued = false,
  ) {
    return yield* profiles.withAdmission(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          DELETE FROM bot_action_store
          WHERE run_id IS NULL AND staged_run_id IS NOT NULL
            ${threadId === undefined ? sql`` : sql`AND thread_id = ${threadId}`}
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs r
              WHERE r.thread_id = bot_action_store.thread_id
                AND r.run_id = bot_action_store.staged_run_id
                AND r.status IN ('failed', 'cancelled', 'interrupted', 'rolled_back')
            )
        `;
        const proofs = yield* sql<{
          readonly thread_id: string;
          readonly run_id: string;
          readonly provider_session_id: string;
          readonly receipt: string;
          readonly hash: string;
        }>`
          SELECT s.thread_id, r.run_id, s.provider_session_id, s.receipt, s.request_sha256 AS hash
          FROM bot_action_store s
          JOIN orchestration_v2_projection_provider_turns t
            ON t.thread_id = s.thread_id AND t.status = 'completed'
            AND json_extract(t.payload_json, '$.botActionProviderSessionId') = s.provider_session_id
          JOIN orchestration_v2_projection_run_attempts a
            ON a.attempt_id = t.run_attempt_id AND a.thread_id = t.thread_id
            AND (a.provider_turn_id IS NULL OR a.provider_turn_id = t.provider_turn_id)
            AND a.provider_thread_id = t.provider_thread_id
            AND a.root_node_id = t.node_id AND a.status = 'completed'
          JOIN orchestration_v2_projection_runs r
            ON r.run_id = a.run_id AND r.thread_id = t.thread_id AND r.status = 'completed'
            AND json_extract(r.payload_json, '$.activeAttemptId') = a.attempt_id
            AND r.provider_thread_id = t.provider_thread_id
          JOIN json_each(t.payload_json, '$.botActionReceipts') proof
            ON json_extract(proof.value, '$.receipt') = s.receipt
            AND json_extract(proof.value, '$.requestSha256') = s.request_sha256
          WHERE s.run_id IS NULL AND s.staged_run_id IS NULL
            AND s.created_at > ${now - terminalProofLifetimeMs}
            ${threadId === undefined ? sql`` : sql`AND s.thread_id = ${threadId}`}
          ORDER BY s.created_at, s.rowid
        `;
        const stagedRunProofs = yield* sql<{
          readonly thread_id: string;
          readonly run_id: string;
          readonly provider_session_id: string;
          readonly receipt: string;
          readonly hash: string;
        }>`
          SELECT s.thread_id, r.run_id, s.provider_session_id, s.receipt, s.request_sha256 AS hash
          FROM bot_action_store s
          JOIN orchestration_v2_projection_runs r
            ON r.thread_id = s.thread_id AND r.run_id = s.staged_run_id AND r.status = 'completed'
          JOIN orchestration_v2_projection_run_attempts a
            ON a.attempt_id = json_extract(r.payload_json, '$.activeAttemptId')
            AND a.run_id = r.run_id AND a.thread_id = r.thread_id
            AND a.provider_thread_id = r.provider_thread_id AND a.status = 'completed'
          WHERE s.run_id IS NULL AND s.staged_run_id IS NOT NULL
            AND s.created_at > ${now - terminalProofLifetimeMs}
            ${threadId === undefined ? sql`` : sql`AND s.thread_id = ${threadId}`}
            AND 1 = (
              SELECT count(*) FROM orchestration_v2_projection_provider_turns t
              WHERE t.thread_id = r.thread_id
                AND t.run_attempt_id = a.attempt_id
                AND (a.provider_turn_id IS NULL OR t.provider_turn_id = a.provider_turn_id)
                AND t.provider_thread_id = a.provider_thread_id
                AND t.node_id = a.root_node_id
                AND t.status = 'completed'
            )
          ORDER BY s.created_at, s.rowid
        `;
        const unique = new Map<string, (typeof proofs)[number] | null>();
        for (const proof of [...proofs, ...stagedRunProofs])
          unique.set(proof.receipt, unique.has(proof.receipt) ? null : proof);
        for (const proof of unique.values()) {
          if (proof === null) continue;
          yield* store.claim({
            threadId: proof.thread_id,
            runId: proof.run_id,
            providerSessionId: proof.provider_session_id,
            receipts: [{ receipt: proof.receipt, requestSha256: proof.hash }],
          });
        }
        let afterRowId = 0;
        let changed = false;
        for (;;) {
          const pending = yield* store.pending({
            ...(threadId === undefined ? {} : { threadId }),
            includeQueued,
            afterRowId,
          });
          if (pending.length === 0) break;
          for (const action of pending) {
            afterRowId = action.rowid;
            changed = true;
            const outcome = yield* applyLocked(action).pipe(
              Effect.catch((error) =>
                Effect.succeed(
                  isBotError(error)
                    ? error
                    : new BotError({
                        reason: "unavailable",
                        detail: "Unable to apply Bot action.",
                      }),
                ),
              ),
            );
            if (outcome === "queued") continue;
            if (outcome?.reason === "unavailable")
              yield* store.defer({
                receipt: action.receipt,
                runId: action.runId,
                error:
                  "Unable to apply this Bot action. Check the source conversation and try again.",
              });
            else
              yield* store.finish({
                receipt: action.receipt,
                runId: action.runId,
                error: outcome?.detail ?? null,
              });
          }
        }
        return changed;
      }),
    );
  });

  type OfferRow = {
    readonly offer_json: string;
    readonly source_bot_id: string | null;
    readonly expires_at: number;
    readonly command_id: string;
    readonly target_thread_id: string | null;
    readonly decision_json: string | null;
    readonly result_json: string | null;
  };
  const offers = profiles.withAdmission(
    Effect.gen(function* () {
      yield* profiles.requireEnabled;
      const now = yield* Clock.currentTimeMillis;
      const rows =
        yield* sql<OfferRow>`SELECT * FROM bot_offers WHERE result_json IS NULL AND expires_at > ${now} ORDER BY rowid`;
      const result: BotOffer[] = [];
      for (const row of rows) {
        const offer = yield* decodeOffer(row.offer_json).pipe(
          Effect.tap((offer) => validateOffer(offer, row.source_bot_id)),
          Effect.orElseSucceed(() => null),
        );
        if (offer !== null) result.push(offer);
      }
      return result as readonly BotOffer[];
    }),
  );

  const decideOffer = Effect.fn("BotActions.decideOffer")(function* (input: BotOfferDecision) {
    return yield* profiles.withAdmission(
      Effect.gen(function* () {
        yield* profiles.requireEnabled;
        const [row] =
          yield* sql<OfferRow>`SELECT * FROM bot_offers WHERE receipt = ${input.receipt} AND thread_id = ${input.sourceThreadId}`;
        if (row === undefined) return yield* actionError("Offer not found.");
        const decision = yield* encodeDecision(input).pipe(Effect.mapError(invalidOfferData));
        if (row.decision_json !== null && row.decision_json !== decision) {
          if (input.decision !== "reject" || row.result_json !== null)
            return yield* actionError("The offer has already been decided.");
          const offer = yield* decodeOffer(row.offer_json).pipe(Effect.mapError(invalidOfferData));
          if (offer.type !== "propose_memory")
            return yield* actionError("The offer has already been decided.");
          const expected = yield* encodeDecision({
            receipt: input.receipt,
            sourceThreadId: input.sourceThreadId,
            decision: "remember",
            botId: offer.botId,
          }).pipe(Effect.mapError(invalidOfferData));
          if (
            row.decision_json !== expected ||
            (yield* profiles.hasRemembered(
              offer.botId,
              offer.text,
              offer.revision,
              CommandId.make(row.command_id),
            )) ||
            (yield* profiles.readHome({ botId: offer.botId, file: "MEMORY.md" })).revision ===
              offer.revision
          )
            return yield* actionError("The offer has already been decided.");
          yield* sql`UPDATE bot_offers SET decision_json = NULL WHERE receipt = ${input.receipt} AND decision_json = ${expected} AND result_json IS NULL`;
        }
        if (row.result_json !== null)
          return yield* decodeResult(row.result_json).pipe(Effect.mapError(invalidOfferData));
        if (row.decision_json !== null && input.decision === "remember") {
          const offer = yield* decodeOffer(row.offer_json).pipe(Effect.mapError(invalidOfferData));
          if (
            offer.type !== "propose_memory" ||
            offer.botId !== input.botId ||
            offer.receipt !== input.receipt ||
            offer.sourceThreadId !== input.sourceThreadId
          )
            return yield* actionError("The target Bot does not match the offer.");
          if (
            yield* profiles.hasRemembered(
              offer.botId,
              offer.text,
              offer.revision,
              CommandId.make(row.command_id),
            )
          ) {
            const result: BotOfferResult = { status: "remembered", botId: offer.botId };
            const encodedResult = yield* encodeResult(result).pipe(
              Effect.mapError(invalidOfferData),
            );
            yield* sql`UPDATE bot_offers SET result_json = ${encodedResult} WHERE receipt = ${input.receipt} AND result_json IS NULL`;
            return result;
          }
        }
        if (row.decision_json !== null && input.decision === "send") {
          const receipt = yield* commandReceipt(row.command_id);
          if (receipt !== null) {
            if (
              row.target_thread_id === null ||
              receipt.aggregate_kind !== "thread" ||
              receipt.aggregate_id !== row.target_thread_id ||
              receipt.command_type !== "message.dispatch" ||
              receipt.status !== "accepted"
            )
              return yield* actionError("The Bot send was not accepted for the expected target.");
            const result: BotOfferResult = {
              status: "sent",
              threadId: ThreadId.make(row.target_thread_id),
            };
            const encodedResult = yield* encodeResult(result).pipe(
              Effect.mapError(invalidOfferData),
            );
            yield* sql`UPDATE bot_offers SET result_json = ${encodedResult} WHERE receipt = ${input.receipt}`;
            return result;
          }
        }
        if (row.decision_json !== null && input.decision === "create") {
          const [created] = yield* sql<{
            id: BotId;
          }>`SELECT id FROM bot_profiles WHERE command_id = ${row.command_id}`;
          if (created !== undefined) {
            const result: BotOfferResult = { status: "created", botId: created.id };
            const encodedResult = yield* encodeResult(result).pipe(
              Effect.mapError(invalidOfferData),
            );
            yield* sql`UPDATE bot_offers SET result_json = ${encodedResult} WHERE receipt = ${input.receipt}`;
            return result;
          }
        }
        const now = yield* Clock.currentTimeMillis;
        if (now >= row.expires_at) return yield* actionError("The offer has expired.");
        const offer = yield* decodeOffer(row.offer_json).pipe(Effect.mapError(invalidOfferData));
        if (input.decision === "send" && (offer.type !== "ask_bot" || input.botId !== offer.botId))
          return yield* actionError("The target Bot does not match the offer.");
        if (input.decision === "create" && offer.type !== "propose_bot")
          return yield* actionError("This offer cannot create a Bot.");
        if (
          input.decision === "schedule" &&
          (offer.type !== "create_schedule" || input.botId !== offer.botId)
        )
          return yield* actionError("The target Bot does not match the offer.");
        if (
          input.decision === "remember" &&
          (offer.type !== "propose_memory" || input.botId !== offer.botId)
        )
          return yield* actionError("The target Bot does not match the offer.");
        if (input.decision !== "reject") yield* validateOffer(offer, row.source_bot_id);
        if (input.decision === "create" && row.decision_json === null) {
          const [collision] = yield* sql<{
            readonly id: string;
          }>`SELECT id FROM bot_profiles WHERE handle = ${input.profile.handle}`;
          if (collision !== undefined)
            return yield* new BotError({
              reason: "conflict",
              detail: "This handle has already been used.",
            });
        }
        const commandId = CommandId.make(row.command_id);
        if (input.decision === "schedule" && offer.type === "create_schedule") {
          const projectId = yield* native.homeProjectId(offer.botId);
          return yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* validateOffer(offer, row.source_bot_id);
                yield* sql`UPDATE bot_offers SET decision_json = ${decision} WHERE receipt = ${input.receipt} AND decision_json IS NULL`;
                yield* scheduled
                  .createBotActionLocked(
                    {
                      commandId,
                      title: offer.title,
                      prompt: offer.prompt,
                      enabled: offer.enabled,
                      schedule: offer.schedule,
                      ...(offer.source === undefined ? {} : { source: offer.source }),
                      projectId,
                      threadId: null,
                      workspaceStrategy: { type: "root" },
                      modelSelection: offer.modelSelection,
                      runtimeMode: offer.runtimeMode,
                      interactionMode: "default",
                      createdBy: "agent",
                      creationSource: "provider",
                      botSchedule: {
                        botId: offer.botId,
                        target: offer.target,
                        ...(offer.resultTarget === undefined
                          ? {}
                          : { resultTarget: offer.resultTarget }),
                      },
                    },
                    offer.receipt,
                  )
                  .pipe(
                    Effect.tapError((error) =>
                      Effect.logDebug("Bot schedule creation failed", error._tag),
                    ),
                    Effect.mapError(
                      () =>
                        new BotError({
                          reason: "unavailable",
                          detail: "Cannot create Bot schedule.",
                        }),
                    ),
                  );
                return { status: "scheduled" as const, botId: offer.botId };
              }),
            )
            .pipe(Effect.mapError((error) => (isBotError(error) ? error : invalidOfferData())));
        }
        if (
          input.decision === "remember" &&
          offer.type === "propose_memory" &&
          row.decision_json === null
        ) {
          const memory = yield* profiles.readHome({ botId: offer.botId, file: "MEMORY.md" });
          if (memory.revision !== offer.revision)
            return yield* new BotError({
              reason: "conflict",
              detail: "This memory changed. Read the latest version before saving.",
            });
        }
        yield* sql`UPDATE bot_offers SET decision_json = ${decision} WHERE receipt = ${input.receipt} AND decision_json IS NULL`;
        let result: BotOfferResult;
        if (input.decision === "reject") {
          result = { status: "rejected" };
        } else if (input.decision === "send" && offer.type === "ask_bot") {
          const chat = yield* profiles.openChatLocked({
            botId: offer.botId,
            target: "home",
            commandId,
          });
          yield* sql`UPDATE bot_offers SET target_thread_id = ${chat.threadId} WHERE receipt = ${input.receipt}`;
          yield* native.send({
            threadId: chat.threadId,
            messageId: MessageId.make(commandId),
            commandId,
            senderThreadId: offer.sourceThreadId,
            createdBy: "agent",
            text: offer.text,
            attachments: [],
          });
          result = { status: "sent", threadId: chat.threadId };
        } else if (input.decision === "create") {
          const bot = yield* profiles.createLocked({ ...input.profile, commandId });
          result = { status: "created", botId: bot.id };
        } else if (input.decision === "remember" && offer.type === "propose_memory") {
          yield* profiles.rememberLocked(offer.botId, offer.text, offer.revision, commandId).pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                if (
                  error.reason === "conflict" &&
                  !(yield* profiles.hasRemembered(
                    offer.botId,
                    offer.text,
                    offer.revision,
                    commandId,
                  ))
                )
                  yield* sql`UPDATE bot_offers SET decision_json = NULL WHERE receipt = ${input.receipt} AND decision_json = ${decision} AND result_json IS NULL`;
                return yield* error;
              }),
            ),
          );
          result = { status: "remembered", botId: offer.botId };
        } else return yield* actionError("Invalid offer decision.");
        const encodedResult = yield* encodeResult(result).pipe(Effect.mapError(invalidOfferData));
        yield* sql`UPDATE bot_offers SET result_json = ${encodedResult} WHERE receipt = ${input.receipt}`;
        return result;
      }),
    );
  });

  return { stage, reconcile, offers, decideOffer };
});
