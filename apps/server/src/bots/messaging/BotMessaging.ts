import {
  BotError,
  type BotMessagingChannel,
  type BotMessagingInput,
  BotMessagingModel,
  type BotMessagingSnapshot,
  ProviderInstanceId,
  textGeneratorForSelection,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { ServerSettingsService } from "../../serverSettings.ts";
import type { BotProfiles } from "../BotProfiles.ts";
import type { makeBotThreads } from "../BotThreads.ts";
import { makeTidySources } from "../BotTidySources.ts";
import { makeChannelDispatch } from "./ChannelDispatch.ts";
import { makeChannelDelivery } from "./ChannelDelivery.ts";
import {
  type ChannelRow,
  deliveryWindow,
  makeChannelInbox,
  stale,
  unavailable,
} from "./ChannelInbox.ts";
import { makeChannelSetup } from "./ChannelSetup.ts";
import type { ChannelTransport } from "./ChannelTransport.ts";
import { feishuTransport } from "./Feishu.ts";
import { dingTalkTransport } from "./DingTalk.ts";
import { makeChannelAccess } from "./ChannelAccess.ts";
import { makeChannelOwner } from "./ChannelOwner.ts";
import { makeChannelAlerts } from "./ChannelAlerts.ts";
import { makeChannelReactions } from "./ChannelReactions.ts";
import { makeChannelLocalDispatch } from "./ChannelLocalTurns.ts";

type Activity = BotMessagingChannel["activity"][number];
const model = Schema.fromJsonString(BotMessagingModel);
const isBotError = Schema.is(BotError);
const safe = (error: unknown) => (isBotError(error) ? error : unavailable());

const startLoop = Effect.fn("BotMessaging.startLoop")(function* (
  tick: Effect.Effect<number | null, BotError>,
) {
  const queue = yield* Queue.sliding<void>(1);
  yield* Effect.gen(function* () {
    const delay = yield* tick.pipe(Effect.orElseSucceed(() => 5000));
    if (delay === null) yield* Queue.take(queue);
    else if (delay > 0) yield* Queue.take(queue).pipe(Effect.timeoutOption(delay));
  }).pipe(Effect.forever, Effect.forkScoped);
  return Queue.offer(queue, undefined).pipe(Effect.asVoid);
});

export const makeBotMessaging = Effect.fn("BotMessaging.make")(function* (
  profiles: Pick<
    BotProfiles["Service"],
    | "requireActive"
    | "readEnabled"
    | "requireEnabled"
    | "withAdmission"
    | "createLocked"
    | "openChatLocked"
  >,
  native: Effect.Success<typeof makeBotThreads>,
  notify: Effect.Effect<void>,
  transports: Partial<Record<BotMessagingChannel["platform"], ChannelTransport>> = {
    feishu: feishuTransport,
    dingtalk: dingTalkTransport,
  },
) {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettingsService;
  const sources = yield* makeTidySources;
  const inbox = yield* makeChannelInbox;
  const access = yield* makeChannelAccess;
  const owner = yield* makeChannelOwner;
  const alerts = yield* makeChannelAlerts;
  const received = yield* Queue.sliding<void>(1);
  const signal = Queue.offer(received, undefined).pipe(Effect.asVoid);
  const setup = yield* makeChannelSetup({
    profiles,
    transports,
    notify,
    onReady: signal,
    receive: (id, revision, message) =>
      profiles.withAdmission(inbox.receive(id, revision, message)).pipe(Effect.andThen(signal)),
  });
  const reconcile = yield* makeChannelDispatch(profiles, native, inbox, setup.download);
  const delivery = yield* makeChannelDelivery(setup, notify);
  const refresh = setup.refresh.pipe(
    Effect.catch(() => Effect.logWarning("Could not refresh messaging connections.")),
  );
  yield* delivery.resume.pipe(Effect.orDie);
  yield* refresh;
  const deliver = yield* startLoop(delivery.deliver());
  const reactions = yield* makeChannelReactions(setup);
  const react = yield* startLoop(reactions());
  const wakeAlerts = yield* startLoop(alerts.tick().pipe(Effect.tap(() => deliver)));
  const wake = yield* startLoop(
    reconcile().pipe(
      Effect.tap(() => react),
      Effect.tap((delay) => (delay === 0 ? notify : Effect.void)),
      Effect.tap(() => deliver),
    ),
  );
  const changed = Effect.all([react, notify, wake, wakeAlerts, deliver], { discard: true });
  const dispatchLocal = yield* makeChannelLocalDispatch(profiles, native, wake);
  yield* Queue.take(received).pipe(Effect.andThen(changed), Effect.forever, Effect.forkScoped);

  const snapshot = Effect.fn("BotMessaging.snapshot")(function* (session: string) {
    const config = yield* settings.getSettings;
    const setupInfo = yield* setup.snapshot(session);
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql<
      ChannelRow & {
        model_revision: number;
        paused: number;
        opened_thread: ChannelRow["thread_id"];
      }
    >`SELECT c.*, (b.paused OR b.archived_at IS NOT NULL) AS paused,
      CASE WHEN c.owner_agent=1 THEN (
        SELECT h.thread_id FROM bot_chats h JOIN orchestration_v2_projection_threads t ON t.thread_id=h.thread_id
        WHERE h.bot_id=b.id AND h.kind='home' AND h.thread_id=b.home_thread_id
          AND c.verified_at>0 AND c.tenant_id!='' AND t.archived_at IS NULL AND t.deleted_at IS NULL
      ) ELSE (SELECT t.thread_id FROM bot_im_inbox i
        JOIN orchestration_v2_projection_threads t ON t.thread_id=i.thread_id
        WHERE i.channel_id=c.id AND i.route_id IS NULL AND i.assistant_id IS NULL
          AND t.deleted_at IS NULL AND i.thread_id=c.thread_id
        ORDER BY i.received_at DESC,i.rowid DESC LIMIT 1) END AS opened_thread
      FROM bot_im_channels c JOIN bot_profiles b ON b.id = c.bot_id WHERE c.removed = 0 AND b.deleted_at IS NULL
      ORDER BY c.verified_at DESC`;
    const channels = yield* Effect.forEach(rows, (row) =>
      Effect.gen(function* () {
        const activity = yield* sql<{
          id: string;
          ts: number;
          direction: Activity["direction"];
          state: Activity["state"];
          revision: number;
        }>`SELECT * FROM (
          SELECT id,received_at AS ts,'in' AS direction,state,revision FROM bot_im_inbox
            WHERE channel_id = ${row.id} AND state!='ignored' ORDER BY received_at DESC LIMIT 20
        ) UNION ALL SELECT * FROM (
          SELECT id,created_at AS ts,'out' AS direction,CASE WHEN state = 'sending' THEN 'running' ELSE state END,revision
            FROM bot_im_outbox WHERE channel_id = ${row.id} ORDER BY created_at DESC LIMIT 20
        ) ORDER BY ts DESC LIMIT 20`;
        const status = row.paused ? "paused" : !row.enabled ? "disabled" : setup.status(row.id);
        return {
          id: row.id,
          revision: row.revision,
          modelRevision: row.model_revision,
          botId: row.bot_id,
          platform: row.platform,
          appId: row.app_id,
          sender: `•••${row.sender_id.slice(-4)}`,
          status,
          verifiedAt: DateTime.formatIso(DateTime.makeUnsafe(row.verified_at)),
          ...(!row.tenant_id ? { awaitingFirstMessage: true as const } : {}),
          ...(setup.reactionPermissionMissing(row.id)
            ? { reactionPermissionMissing: true as const }
            : {}),
          ...(row.owner_agent ? { ownerAgent: true as const } : {}),
          model: row.model_json ? yield* Schema.decodeEffect(model)(row.model_json) : null,
          threadId: row.opened_thread,
          media: Boolean(row.media),
          access: yield* access.snapshot(row.id),
          owner: yield* owner.snapshot(row),
          activity: activity.map(({ id, ts, direction, state, revision }) => ({
            id,
            at: DateTime.formatIso(DateTime.makeUnsafe(ts)),
            direction,
            state,
            retryable:
              direction === "out" &&
              status === "online" &&
              revision === row.revision &&
              (state === "failed" || (row.platform === "feishu" && state === "uncertain")) &&
              ts > now - deliveryWindow,
          })),
        } satisfies BotMessagingChannel;
      }),
    );
    return {
      channels,
      setup: setupInfo,
      endpoints: Object.entries(config.textGenerators).flatMap(([key, value]) =>
        value.enabled
          ? [{ instanceId: ProviderInstanceId.make(key), kind: value.kind, baseUrl: value.baseUrl }]
          : [],
      ),
    } satisfies BotMessagingSnapshot;
  });
  const command = Effect.fn("BotMessaging.command")(function* (
    input: BotMessagingInput,
    session: string,
  ) {
    yield* profiles.requireEnabled;
    if (!(yield* sources.authorized(session)))
      return yield* new BotError({
        reason: "forbidden",
        detail: "Manage messaging channels from a paired owner session.",
      });
    if (
      "channelId" in input &&
      input.action !== "remove" &&
      input.action !== "disable" &&
      input.action !== "enable" &&
      input.action !== "reconnect"
    ) {
      const [pending] =
        yield* sql`SELECT 1 FROM bot_im_channels WHERE id=${input.channelId} AND tenant_id=''`;
      if (pending) return yield* stale;
    }
    // Revoke under the same lock as native publication; a later turn check cannot undo an attachment.
    if (input.action === "approve-draft") {
      yield* profiles.withAdmission(owner.approveDraft(input, profiles.createLocked));
    } else if ("ownerRevision" in input) {
      yield* profiles.withAdmission(owner.command(input));
    } else if (input.action === "access") {
      yield* profiles.withAdmission(access.decide(input));
    } else if (input.action === "media") {
      const changed = yield* profiles.withAdmission(
        Effect.gen(function* () {
          return yield* sql`UPDATE bot_im_channels SET media=${Number(input.enabled)},media_after=${yield* Clock.currentTimeMillis}
        WHERE id=${input.channelId} AND revision=${input.revision} AND removed=0 AND platform='feishu' AND owner_agent=0
          AND media=${Number(input.expectedEnabled)}
          AND EXISTS (SELECT 1 FROM bot_profiles b WHERE b.id=bot_im_channels.bot_id AND b.deleted_at IS NULL AND b.archived_at IS NULL AND b.paused=0)
          RETURNING id`;
        }),
      );
      if (!changed.length) return yield* stale;
    } else if (input.action === "configure") {
      const selected = input.model;
      const encoded = selected ? yield* Schema.encodeEffect(model)(selected) : null;
      yield* profiles.withAdmission(
        settings.withSettingsSnapshot((config) =>
          Effect.gen(function* () {
            if (!config.botsEnabled) return yield* stale;
            if (selected) {
              const endpoint = textGeneratorForSelection(config, selected.instanceId);
              if (
                !endpoint?.enabled ||
                endpoint.kind !== selected.kind ||
                endpoint.baseUrl !== selected.baseUrl
              )
                return yield* stale;
            }
            const changed = yield* sql`UPDATE bot_im_channels SET model_json = ${encoded}
          WHERE id = ${input.channelId} AND revision = ${input.revision} AND removed = 0
            AND model_revision = ${input.modelRevision ?? 0}
            AND EXISTS(SELECT 1 FROM bot_profiles b WHERE b.id = bot_im_channels.bot_id AND b.deleted_at IS NULL AND b.paused = 0 AND b.archived_at IS NULL)
          RETURNING id`;
            if (!changed.length) return yield* stale;
          }),
        ),
      );
    } else if (input.action === "resend") {
      yield* delivery.resend(input);
    } else if (input.action === "disable" || input.action === "remove") {
      yield* setup.withClosing(
        input,
        session,
        reactions
          .cleanup(input.channelId, input.revision)
          .pipe(Effect.andThen(profiles.withAdmission(setup.command(input, session)))),
      );
    } else if (input.action === "confirm") {
      yield* profiles.withAdmission(setup.command(input, session));
    } else if (input.action !== "read") {
      yield* setup.command(input, session);
    }
    if (input.action !== "read") yield* changed;
    return yield* snapshot(session);
  }, Effect.mapError(safe));
  return {
    command,
    dispatchLocal,
    wake,
    wakeAlerts,
    refresh: refresh.pipe(Effect.andThen(wake), Effect.andThen(wakeAlerts)),
  };
});
