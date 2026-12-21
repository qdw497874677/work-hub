// oxlint-disable effecttsgo/node-builtin-import -- Pin a runtime without storing its configuration or credentials.
import * as NodeCrypto from "node:crypto";
import {
  BotError,
  type BotId,
  BotTidyAgentPlan,
  BotTidyDirectPlan,
  type BotTidyPlan,
  type BotTidyBatch,
  type ProviderInstanceId,
  type ServerSettings,
  resolveProjectProviderInstanceEnabled,
  textGeneratorForSelection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { currentFixedTimeSlot, nextScheduledRunAt } from "../scheduledTasks/Schedule.ts";

const StoredPlan = Schema.Union([
  BotTidyDirectPlan,
  Schema.Struct({ ...BotTidyAgentPlan.fields, runtimeKey: Schema.String }),
]);
export type StoredPlan = typeof StoredPlan.Type;

function runtimeKey(settings: ServerSettings, id: ProviderInstanceId) {
  const instance = settings.providerInstances[id];
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify([instance?.driver ?? id, instance?.environment, instance?.config]))
    .digest("hex");
}

export function bindPlan(settings: ServerSettings, plan: BotTidyPlan): StoredPlan {
  return "selection" in plan
    ? { ...plan, runtimeKey: runtimeKey(settings, plan.selection.instanceId) }
    : plan;
}

export function publicPlan(plan: StoredPlan | null): BotTidyPlan | null {
  if (!plan || !("runtimeKey" in plan)) return plan;
  const { runtimeKey: _, ...visible } = plan;
  return visible;
}

export function matchesEndpoint(settings: ServerSettings, plan: StoredPlan) {
  if ("selection" in plan) {
    const id = plan.selection.instanceId;
    return (
      resolveProjectProviderInstanceEnabled(settings, null, id) &&
      !textGeneratorForSelection(settings, id) &&
      plan.runtimeKey === runtimeKey(settings, id)
    );
  }
  const selected = textGeneratorForSelection(settings, plan.instanceId);
  return (
    selected?.enabled === true && selected.baseUrl === plan.baseUrl && selected.kind === plan.kind
  );
}

export const localNow = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);
export const iso = (date: DateTime.DateTime) => DateTime.formatIso(DateTime.toUtc(date));
const scheduleFor = (plan: BotTidyPlan) => ({
  type: "fixed_time" as const,
  timeOfDay: plan.time,
  ...(plan.weekday === null ? {} : { weekdays: [plan.weekday] }),
});

export function isCurrentSlot(plan: BotTidyPlan, now: DateTime.DateTime) {
  return plan.mode !== "manual" && currentFixedTimeSlot(scheduleFor(plan), now) !== null;
}

export function nextSlot(plan: BotTidyPlan | null, now: DateTime.DateTime) {
  if (!plan || plan.mode === "manual") return null;
  const next = nextScheduledRunAt(scheduleFor(plan), now);
  return next === null ? null : iso(next);
}

export const consentExpired = new BotError({
  reason: "forbidden",
  detail: "Memory tidy is not authorized. Review and save its settings again.",
});
export const planChanged = new BotError({
  reason: "conflict",
  detail: "Memory tidy settings changed. Read the latest settings before continuing.",
});
const planJson = Schema.fromJsonString(StoredPlan);
const decodePlan = Schema.decodeEffect(planJson);
const encodePlan = Schema.encodeEffect(planJson);

export const revokeTidyPlans = (sql: SqlClient.SqlClient) =>
  sql`UPDATE bot_tidy_plans SET revision = revision + 1, session_id = NULL, next_at = NULL
    WHERE session_id IS NOT NULL`;

// A later re-enable (even at the original address) is not a renewal of consent.
export const revokeChangedTidyEndpoints = Effect.fn("BotTidyPlans.revokeChangedEndpoints")(
  function* (sql: SqlClient.SqlClient, settings: ServerSettings) {
    const plans = yield* sql<{ bot_id: string; revision: number; plan_json: string }>`
    SELECT bot_id, revision, plan_json FROM bot_tidy_plans WHERE session_id IS NOT NULL`;
    for (const row of plans) {
      const parsed = yield* decodePlan(row.plan_json).pipe(Effect.result);
      if (parsed._tag === "Success" && matchesEndpoint(settings, parsed.success)) continue;
      yield* sql`UPDATE bot_tidy_plans SET revision = revision + 1, session_id = NULL, next_at = NULL
      WHERE bot_id = ${row.bot_id} AND revision = ${row.revision}`;
    }
  },
);

export const makeTidyPlans = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const read = Effect.fn("BotTidyPlans.read")(function* (botId: BotId) {
    const [row] = yield* sql<{
      revision: number;
      plan_json: string | null;
      session_id: string | null;
      next_at: string | null;
      cursor: number;
      since_ms: number | null;
      memory_revision: string | null;
    }>`SELECT * FROM bot_tidy_plans WHERE bot_id = ${botId}`;
    const plan = row?.plan_json
      ? yield* decodePlan(row.plan_json).pipe(Effect.mapError(() => consentExpired))
      : null;
    return {
      botId,
      plan,
      revision: row?.revision ?? 0,
      session: row?.session_id ?? null,
      nextAt: row?.next_at ?? null,
      cursor: row?.cursor ?? 0,
      since: row?.since_ms ?? null,
      memoryRevision: row?.memory_revision ?? null,
    };
  });
  const configure = Effect.fn("BotTidyPlans.configure")(function* (
    botId: BotId,
    expected: number,
    plan: StoredPlan | null,
    session: string,
  ) {
    const next = nextSlot(plan, yield* localNow);
    const encoded = plan
      ? yield* encodePlan(plan).pipe(Effect.mapError(() => consentExpired))
      : null;
    if ((yield* read(botId)).revision !== expected) return yield* planChanged;
    const [saved] =
      yield* sql`INSERT INTO bot_tidy_plans(bot_id, revision, plan_json, session_id, next_at)
      VALUES (${botId}, 1, ${encoded}, ${plan ? session : null}, ${next})
      ON CONFLICT(bot_id) DO UPDATE SET revision = revision + 1, plan_json = excluded.plan_json,
        session_id = excluded.session_id, next_at = excluded.next_at
      WHERE revision = ${expected} RETURNING revision`;
    if (!saved) return yield* planChanged;
  });
  const latest = Effect.fn("BotTidyPlans.latest")(function* (botId: BotId) {
    const [row] = yield* sql<Omit<BotTidyBatch, "more"> & { more: number }>`
      SELECT id, mode, created_at AS at, status, count, more FROM bot_tidy_batches
      WHERE bot_id = ${botId} ORDER BY rowid DESC LIMIT 1`;
    return row ? { ...row, more: row.more === 1 } : null;
  });
  return { read, configure, latest };
});
