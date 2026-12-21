// oxlint-disable effecttsgo/node-builtin-import -- opaque batch IDs must be independent of client command IDs.
import * as NodeCrypto from "node:crypto";
import {
  BotError,
  type BotId,
  type BotTidyInput,
  type BotTidySnapshot,
  type ModelSelection,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Scheduler } from "../scheduling/Scheduler.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import type { BotProfiles } from "./BotProfiles.ts";
import { makeTidyChanges } from "./BotTidyChanges.ts";
import { makeTidyModel } from "./BotTidyModel.ts";
import {
  bindPlan,
  consentExpired,
  isCurrentSlot,
  iso,
  localNow,
  makeTidyPlans,
  matchesEndpoint,
  nextSlot,
  planChanged,
  publicPlan,
  revokeChangedTidyEndpoints,
  revokeTidyPlans,
  type StoredPlan,
} from "./BotTidyPlans.ts";
import { makeTidySources } from "./BotTidySources.ts";
import type { TidyAccess, TidyBatchRef } from "./BotTidyTypes.ts";

const unavailable = new BotError({ reason: "unavailable", detail: "Memory tidy is unavailable." });
const isBotError = Schema.is(BotError);
const sanitize = (error: unknown) => (isBotError(error) ? error : unavailable);
type Claim = TidyBatchRef & {
  botId: BotId;
  revision: number;
  plan: StoredPlan;
  session: string;
  cursor: number;
  since: number;
  memoryRevision: string | null;
};

export const makeBotTidy = Effect.fn("BotTidy.make")(function* (
  profiles: Pick<
    BotProfiles["Service"],
    "withAdmission" | "requireActive" | "readHome" | "saveMemoryLocked"
  >,
  notify: Effect.Effect<void>,
) {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettingsService;
  const scheduler = yield* Scheduler;
  const scope = yield* Effect.scope;
  const sources = yield* makeTidySources;
  const changes = yield* makeTidyChanges;
  const model = yield* makeTidyModel;
  const plans = yield* makeTidyPlans;
  const currentSettings = settings.getSettings.pipe(Effect.mapError(() => unavailable));
  const checkOwner = Effect.fn("BotTidy.checkOwner")(function* (session: string) {
    if (!(yield* sources.authorized(session))) return yield* consentExpired;
  });
  const checkGrant = Effect.fn("BotTidy.checkGrant")(function* (job: Claim) {
    const saved = yield* plans.read(job.botId);
    if (saved.revision !== job.revision || saved.session !== job.session) return yield* planChanged;
    if (!matchesEndpoint(yield* currentSettings, job.plan)) return yield* consentExpired;
    if (
      job.plan.kind === "bot" &&
      !modelSelectionsEqual(
        (yield* profiles.requireActive(job.botId)).modelSelection,
        job.plan.selection,
      )
    )
      return yield* planChanged;
  });
  const accessFor = (botId: BotId, session: string, job?: Claim): TidyAccess => {
    const authorize = profiles
      .requireActive(botId)
      .pipe(
        Effect.andThen(checkOwner(session)),
        Effect.andThen(job ? checkGrant(job) : Effect.void),
      );
    return {
      botId,
      authorize,
      read: profiles.readHome({ botId, file: "MEMORY.md" }),
      resolve: (seq) => sources.resolve(botId, seq),
      save: (content, revision) =>
        settings
          .withSettingsSnapshot((snapshot) =>
            Effect.gen(function* () {
              if (!snapshot.botsEnabled || (job && !matchesEndpoint(snapshot, job.plan)))
                return yield* consentExpired;
              yield* checkOwner(session);
              if (job && (yield* plans.read(botId)).revision !== job.revision)
                return yield* planChanged;
              return yield* profiles.saveMemoryLocked(botId, content, revision);
            }),
          )
          .pipe(Effect.mapError(sanitize)),
    };
  };

  const strategy = Effect.fn("BotTidy.strategy")(function* (botId: BotId) {
    const saved = yield* plans.read(botId);
    const config = yield* currentSettings;
    const authorized =
      saved.plan !== null &&
      saved.session !== null &&
      matchesEndpoint(config, saved.plan) &&
      (yield* sources.authorized(saved.session));
    return { saved, config, authorized };
  });

  // Settings needs a label, never private memory, sources or endpoint details.
  const status = Effect.fn("BotTidy.status")(
    function* (botId: BotId, session: string) {
      if (!(yield* sources.authorized(session))) return undefined;
      const { saved, authorized } = yield* strategy(botId);
      if (!saved.plan) return "off" as const;
      if (!authorized) return "expired" as const;
      if (saved.plan.mode !== "manual" && !saved.nextAt) return "paused" as const;
      return saved.plan.mode;
    },
    Effect.orElseSucceed(() => undefined),
  );

  const snapshot = Effect.fn("BotTidy.snapshot")(function* (input: BotTidyInput, session: string) {
    const access = accessFor(input.botId, session);
    yield* access.authorize;
    const { saved, config, authorized } = yield* strategy(input.botId);
    const bot = yield* profiles.requireActive(input.botId);
    const read = input.action === "read" ? input : undefined;
    const view = yield* changes.view(access, read?.before, read?.sourceId);
    const { content, revision } = yield* access.read;
    const unique = new Set<string>();
    const repeated = new Set<string>();
    for (const entry of changes.entries(content)) {
      if (unique.has(entry)) repeated.add(entry);
      unique.add(entry);
    }
    return {
      botId: input.botId,
      plan: publicPlan(saved.plan),
      botModelSelection: bot.modelSelection,
      agentInstanceIds: yield* model.agents.list(config),
      revision: saved.revision,
      authorized,
      endpoints: Object.entries(config.textGenerators).flatMap(([key, value]) =>
        value.enabled
          ? [
              {
                instanceId: ProviderInstanceId.make(key),
                kind: value.kind,
                label: value.label ?? new URL(value.baseUrl).host,
                baseUrl: value.baseUrl,
              },
            ]
          : [],
      ),
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      nextAt: authorized ? saved.nextAt : null,
      latest: yield* plans.latest(input.botId),
      memory: {
        content,
        revision,
        editable: changes.supports(content)
          ? [...unique].filter((entry) => !repeated.has(entry))
          : null,
      },
      ...view,
    } satisfies BotTidySnapshot;
  });

  const claim = Effect.fn("BotTidy.claim")(function* (
    botId: BotId,
    currentModel: ModelSelection,
    request?: Extract<BotTidyInput, { action: "run" }>,
  ) {
    const now = yield* localNow;
    const at = iso(now);
    const saved = yield* plans.read(botId);
    const { plan, revision, session } = saved;
    if (request) {
      const [previous] = yield* sql`SELECT 1 FROM bot_tidy_requests
        WHERE bot_id = ${botId} AND command_id = ${request.commandId}`;
      if (previous) return null;
      if (request.expectedRevision !== revision) return yield* planChanged;
    } else if (saved.nextAt === null || saved.nextAt > at) return null;
    if (!plan || !session) return yield* consentExpired;
    if (
      !(yield* sources.authorized(session)) ||
      !matchesEndpoint(yield* currentSettings, plan) ||
      (plan.kind === "bot" && plan.selection.instanceId !== currentModel.instanceId)
    ) {
      yield* sql`UPDATE bot_tidy_plans SET revision = revision + 1, session_id = NULL, next_at = NULL
        WHERE bot_id = ${botId} AND revision = ${revision}`;
      return null;
    }
    // A late restart advances the schedule, not the unread message cursor.
    if (!request && !isCurrentSlot(plan, now)) {
      yield* sql`UPDATE bot_tidy_plans SET next_at = ${nextSlot(plan, now)} WHERE bot_id = ${botId}`;
      return null;
    }
    const latest = yield* plans.latest(botId);
    if (latest?.status === "running") {
      if (request)
        yield* sql`INSERT INTO bot_tidy_requests VALUES (${botId}, ${request.commandId}, ${latest.id})`;
      if (!request)
        yield* sql`UPDATE bot_tidy_plans SET next_at = ${nextSlot(plan, now)} WHERE bot_id = ${botId}`;
      return null;
    }
    const since = saved.since ?? DateTime.toEpochMillis(now) - 86_400_000;
    const job: Claim = {
      ...saved,
      id: NodeCrypto.randomUUID(),
      session,
      plan: plan.kind === "bot" ? { ...plan, selection: currentModel } : plan,
      mode: plan.mode,
      since,
      createdAt: at,
    };
    yield* sql`INSERT INTO bot_tidy_batches (id, bot_id, revision, mode, created_at, status)
      VALUES (${job.id}, ${botId}, ${revision}, ${plan.mode}, ${at}, 'running')`;
    if (request)
      yield* sql`INSERT INTO bot_tidy_requests VALUES (${botId}, ${request.commandId}, ${job.id})`;
    // A one-off retry is not consent to resume a schedule paused after failure or recovery.
    const nextAt = saved.nextAt === null ? null : nextSlot(plan, now);
    yield* sql`UPDATE bot_tidy_plans SET since_ms = ${since}, next_at = ${nextAt} WHERE bot_id = ${botId}`;
    return job;
  });

  const process = Effect.fn("BotTidy.process")(function* (job: Claim) {
    const { botId, id, plan } = job;
    const access = accessFor(botId, job.session, job);
    const original = yield* access.read;
    if (!changes.supports(original.content)) return yield* unavailable;
    const entries = changes.entries(original.content);
    const { cursor, messages, more } = yield* sources.collect(botId, job.cursor, job.since);
    yield* access.authorize;
    // Resolving a remote secret can take long enough for a source or the plan to be revoked.
    const beforeSend = profiles.withAdmission(
      Effect.gen(function* () {
        if ((yield* access.read).revision !== original.revision) return false;
        const live = yield* sources.collect(botId, job.cursor, job.since);
        if (!messages.every((message, index) => live.messages[index]?.seq === message.seq))
          return false;
        yield* access.authorize;
        return true;
      }).pipe(Effect.orElseSucceed(() => false)),
    );
    // No admission or settings lock is held across the potentially paid request.
    const candidates =
      !messages.length && original.revision === job.memoryRevision
        ? []
        : yield* model.generate(plan, entries, messages, beforeSend);
    yield* profiles.withAdmission(
      Effect.gen(function* () {
        yield* access.authorize;
        const now = DateTime.toEpochMillis(yield* localNow);
        const offers = yield* sql<{ text: string }>`
        SELECT json_extract(offer_json,'$.text') AS text FROM bot_offers
        WHERE result_json IS NULL AND expires_at > ${now}
          AND json_extract(offer_json,'$.type') = 'propose_memory'
          AND json_extract(offer_json,'$.botId') = ${botId}`;
        const outstanding = new Set(offers.map((o) => o.text));
        const ids = yield* sql.withTransaction(
          changes.stage(
            access,
            job,
            candidates.filter((c) => !c.after || !outstanding.has(c.after)),
            original,
          ),
        );
        if (plan.mode === "auto") {
          yield* changes.decide(
            access,
            ids.map((itemId) => ({ id: itemId, decision: "apply" })),
          );
        }
        yield* access.authorize;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const [advanced] =
              yield* sql`UPDATE bot_tidy_plans SET cursor = ${cursor}, memory_revision = ${original.revision}
          WHERE bot_id = ${botId} AND revision = ${job.revision} AND session_id = ${job.session} RETURNING bot_id`;
            if (!advanced) return yield* planChanged;
            yield* sql`UPDATE bot_tidy_batches SET status = ${ids.length ? "complete" : "unchanged"},
          count = ${ids.length}, more = ${more ? 1 : 0} WHERE id = ${id}`;
          }),
        );
      }),
    );
  });
  const stop = Effect.fn("BotTidy.stop")(function* (job: Claim) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const saved = yield* plans.read(job.botId);
        const cancelled = saved.revision !== job.revision;
        yield* sql`UPDATE bot_tidy_batches SET status = ${cancelled ? "cancelled" : "failed"}
        WHERE id = ${job.id} AND status = 'running'`;
        yield* sql`UPDATE bot_tidy_changes SET status = 'stale' WHERE batch_id = ${job.id} AND status = 'pending'`;
        // An interrupted generation is not evidence that the provider didn't bill.
        if (!cancelled)
          yield* sql`UPDATE bot_tidy_plans SET next_at = NULL WHERE bot_id = ${job.botId}`;
      }),
    );
  });
  const start = Effect.fn("BotTidy.start")(function* (
    botId: BotId,
    request?: Extract<BotTidyInput, { action: "run" }>,
  ) {
    const bot = yield* profiles.requireActive(botId);
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const job = yield* sql.withTransaction(claim(botId, bot.modelSelection, request));
        if (!job) return;
        yield* restore(process(job)).pipe(
          Effect.catchCause(() => profiles.withAdmission(stop(job)).pipe(Effect.ignore)),
          Effect.ensuring(notify),
          Effect.forkIn(scope),
        );
      }),
    );
  });
  const command = Effect.fn("BotTidy.command")(function* (input: BotTidyInput, session: string) {
    return yield* profiles.withAdmission(
      Effect.gen(function* () {
        const access = accessFor(input.botId, session);
        yield* access.authorize;
        switch (input.action) {
          case "configure": {
            const { plan, botId, expectedRevision } = input;
            if (
              plan?.kind === "bot" &&
              !modelSelectionsEqual(
                (yield* profiles.requireActive(botId)).modelSelection,
                plan.selection,
              )
            )
              return yield* planChanged;
            yield* settings.withSettingsSnapshot((config) =>
              Effect.gen(function* () {
                const bound = plan ? bindPlan(config, plan) : null;
                if (bound) {
                  if (!config.botsEnabled || !matchesEndpoint(config, bound))
                    return yield* consentExpired;
                  if ("selection" in bound) {
                    const { instanceId, model: slug } = bound.selection;
                    if (!(yield* model.agents.resolve(config, instanceId, slug)))
                      return yield* unavailable;
                  } else if (/^default$/i.test(bound.model)) return yield* consentExpired;
                }
                yield* checkOwner(session);
                yield* plans.configure(botId, expectedRevision, bound, session);
              }),
            );
            break;
          }
          case "run":
            yield* start(input.botId, input);
            break;
          case "decide":
            yield* changes.decide(access, input.decisions);
            break;
          case "read":
            break;
          default:
            yield* changes.control(access, input);
        }
        if (input.action !== "read") yield* notify;
        return yield* snapshot(input, session);
      }),
    );
  }, Effect.mapError(sanitize));

  const recover = sql.withTransaction(
    Effect.gen(function* () {
      yield* changes.recover;
      yield* sql`UPDATE bot_tidy_plans SET next_at = NULL WHERE EXISTS (
      SELECT 1 FROM bot_tidy_batches b WHERE b.bot_id = bot_tidy_plans.bot_id AND b.revision = bot_tidy_plans.revision AND b.status = 'running')`;
      yield* sql`UPDATE bot_tidy_batches SET status = 'uncertain' WHERE status = 'running'`;
    }),
  );
  yield* recover.pipe(Effect.orDie);
  yield* settings
    .withSettingsSnapshot((config) =>
      config.botsEnabled
        ? revokeChangedTidyEndpoints(sql, config)
        : Effect.asVoid(revokeTidyPlans(sql)),
    )
    .pipe(Effect.orDie);
  const tick = Effect.gen(function* () {
    const now = iso(yield* localNow);
    const due = yield* sql<{ bot_id: BotId }>`
      SELECT bot_id FROM bot_tidy_plans WHERE next_at <= ${now} ORDER BY next_at LIMIT 8`;
    for (const row of due) {
      yield* profiles.withAdmission(start(row.bot_id)).pipe(
        Effect.tap(() => notify),
        Effect.ignore,
      );
    }
  });
  yield* scheduler.register("bot-memory-tidy", tick);
  const attention = Effect.fn("BotTidy.attention")(function* (session: string | null) {
    if (!session || !(yield* sources.authorized(session))) return [];
    return yield* changes.attention;
  });
  return { command, attention, status, record: sources.record, invalidate: revokeTidyPlans(sql) };
});
