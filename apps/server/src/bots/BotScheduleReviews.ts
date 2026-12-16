import {
  BOT_MISSED_RUN_WINDOW_MS,
  BotError,
  BotId,
  ScheduledTaskId,
  ThreadId,
  type BotOfferDecision,
  type BotOfferResult,
  type BotScheduleReview,
  ScheduledTask,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const receiptPrefix = "bot-schedule-review:";
const reviewError = (detail: string) => new BotError({ reason: "conflict", detail });
const encodeSchedule = Schema.encodeEffect(Schema.fromJsonString(ScheduledTask.fields.schedule));

export const enqueueMissedRun = Effect.fn("BotScheduleReviews.enqueueMissedRun")(function* (
  task: ScheduledTask,
  slotAt: string,
  next: string | null,
  now: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const slot = Date.parse(slotAt);
  const current = Date.parse(now);
  const cursor = task.nextRunAt === null ? NaN : Date.parse(task.nextRunAt);
  const binding = task.botSchedule;
  if (
    !Number.isFinite(slot) ||
    DateTime.formatIso(DateTime.makeUnsafe(slot)) !== slotAt ||
    !Number.isFinite(current) ||
    !Number.isFinite(cursor) ||
    slot < cursor ||
    slot > current ||
    current >= slot + BOT_MISSED_RUN_WINDOW_MS ||
    !task.enabled ||
    task.schedule.type !== "fixed_time" ||
    binding === undefined ||
    binding.target.type !== "thread" ||
    (binding.missedRunPolicy !== "latest" && binding.missedRunPolicy !== "ask") ||
    (binding.action != null &&
      (binding.action !== "propose_memory" || binding.resultTarget != null)) ||
    (next !== null && (!Number.isFinite(Date.parse(next)) || Date.parse(next) <= current))
  )
    return false;
  const policy = binding.missedRunPolicy;
  const action = binding.action ?? null;
  const target = binding.target.threadId;
  const resultThread = binding.resultTarget?.threadId ?? null;
  const scheduleJson = yield* encodeSchedule(task.schedule);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [updated] = yield* sql<{
        task_id: string;
      }>`UPDATE scheduled_tasks SET next_run_at = ${next}
      WHERE task_id = ${task.id} AND next_run_at = ${task.nextRunAt} AND updated_at = ${task.updatedAt}
        AND created_at = ${task.createdAt} AND enabled = 1 AND project_id = ${task.projectId}
          AND schedule_json = ${scheduleJson} AND last_run_status <> 'running'
        AND EXISTS (SELECT 1 FROM bot_schedule_bindings b
          JOIN bot_profiles bot ON bot.id = b.bot_id AND bot.paused = 0 AND bot.archived_at IS NULL AND bot.deleted_at IS NULL
          JOIN projection_projects p ON p.project_id = ${task.projectId} AND p.project_id = 'bot-home:' || b.bot_id AND p.archived_at IS NULL AND p.deleted_at IS NULL
          JOIN bot_chats c ON c.bot_id = b.bot_id AND c.thread_id = b.target_thread_id
          JOIN orchestration_v2_projection_threads th ON th.thread_id = c.thread_id AND th.project_id = p.project_id AND th.archived_at IS NULL AND th.deleted_at IS NULL
          WHERE b.task_id = scheduled_tasks.task_id AND b.bot_id = ${binding.botId}
            AND b.target_type = 'thread' AND b.target_thread_id = ${target}
            AND b.result_thread_id IS ${resultThread} AND b.missed_run_policy = ${policy} AND b.action IS ${action})
        AND NOT EXISTS (SELECT 1 FROM bot_work_schedule_events WHERE task_id = ${task.id} AND slot_at = ${slotAt})
      RETURNING task_id`;
      if (!updated) return false;
      const [count] = yield* sql<{
        count: number;
      }>`SELECT count(*) AS count FROM bot_work_schedule_events
      WHERE bot_id = ${binding.botId} AND (state IN ('pending', 'running') OR (state = 'waiting_owner' AND expires_at > ${current}))`;
      if ((count?.count ?? 0) >= 1000)
        return yield* reviewError("Bot schedule queue limit reached.");
      yield* sql`INSERT INTO bot_work_schedule_events
      (task_id, bot_id, project_id, thread_id, result_thread_id, slot_at, expires_at, state)
      VALUES (${task.id}, ${binding.botId}, ${task.projectId}, ${target}, ${resultThread}, ${slotAt},
        ${slot + BOT_MISSED_RUN_WINDOW_MS}, ${policy === "ask" ? "waiting_owner" : "pending"})`;
      return true;
    }),
  );
});

const expireReviews = Effect.fn("BotScheduleReviews.expireReviews")(function* (now: number) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE bot_work_schedule_events SET state = 'failed', invalidated = 1
    WHERE slot_at IS NOT NULL AND state IN ('waiting_owner', 'pending') AND expires_at <= ${now} AND invalidated = 0`;
});

export const readMissedRuns = Effect.fn("BotScheduleReviews.readMissedRuns")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  yield* expireReviews(now);
  const rows = yield* sql<{
    id: number;
    task_id: string;
    bot_id: string;
    thread_id: string;
    title: string;
    slot_at: string;
    expires_at: number;
    prompt: string;
    action: string | null;
    result_thread_id: string | null;
  }>`SELECT e.id, e.task_id, e.bot_id, e.thread_id, e.slot_at, e.expires_at, e.result_thread_id,
      t.title, t.prompt, b.action
    FROM bot_work_schedule_events e
    JOIN scheduled_tasks t ON t.task_id = e.task_id AND t.enabled = 1 AND t.project_id = e.project_id
    JOIN bot_schedule_bindings b ON b.task_id = e.task_id AND b.bot_id = e.bot_id
      AND b.target_type = 'thread' AND b.target_thread_id = e.thread_id
      AND b.result_thread_id IS e.result_thread_id AND b.missed_run_policy = 'ask'
    JOIN bot_profiles bot ON bot.id = e.bot_id AND bot.paused = 0 AND bot.archived_at IS NULL AND bot.deleted_at IS NULL
    JOIN projection_projects p ON p.project_id = e.project_id AND p.project_id = 'bot-home:' || e.bot_id AND p.archived_at IS NULL AND p.deleted_at IS NULL
    JOIN bot_chats c ON c.bot_id = e.bot_id AND c.thread_id = e.thread_id
    JOIN orchestration_v2_projection_threads th ON th.thread_id = c.thread_id AND th.project_id = p.project_id AND th.archived_at IS NULL AND th.deleted_at IS NULL
    WHERE e.slot_at IS NOT NULL AND e.state = 'waiting_owner' AND e.invalidated = 0 AND e.expires_at > ${now}
      AND json_extract(t.schedule_json, '$.type') = 'fixed_time'
      AND (b.action IS NULL OR (b.action = 'propose_memory' AND b.result_thread_id IS NULL)) ORDER BY e.id`;
  return rows.map((row): BotScheduleReview => ({
    type: "missed_run",
    receipt: `${receiptPrefix}${row.id}`,
    taskId: ScheduledTaskId.make(row.task_id),
    botId: BotId.make(row.bot_id),
    sourceThreadId: ThreadId.make(row.thread_id),
    title: row.title,
    expiresAt: row.expires_at,
    slotAt: row.slot_at,
    prompt: row.prompt,
    resultThreadId: row.result_thread_id === null ? null : ThreadId.make(row.result_thread_id),
    ...(row.action === "propose_memory" ? { action: "propose_memory" as const } : {}),
  }));
});

export const decideMissedRun = Effect.fn("BotScheduleReviews.decideMissedRun")(function* (
  input: BotOfferDecision,
) {
  if (input.decision !== "run_missed" && input.decision !== "skip_missed")
    return yield* reviewError("Invalid schedule review decision.");
  const id = Number(input.receipt.slice(receiptPrefix.length));
  if (!Number.isSafeInteger(id) || id <= 0 || input.receipt !== `${receiptPrefix}${id}`)
    return yield* reviewError("Schedule review not found.");
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [event] = yield* sql<{
        decision: string | null;
        invalidated: number;
        expires_at: number;
        state: string;
      }>`
      SELECT decision, invalidated, expires_at, state FROM bot_work_schedule_events
      WHERE id = ${id} AND slot_at IS NOT NULL AND bot_id = ${input.botId} AND thread_id = ${input.sourceThreadId}`;
      if (!event) return yield* reviewError("Schedule review not found.");
      if (event.decision !== null) {
        if (event.decision !== input.decision)
          return yield* reviewError("Schedule review already decided.");
        return input.decision === "run_missed"
          ? ({ status: "queued", botId: input.botId } satisfies BotOfferResult)
          : ({ status: "rejected" } satisfies BotOfferResult);
      }
      if (event.invalidated !== 0 || event.state !== "waiting_owner" || now >= event.expires_at)
        return yield* reviewError("Schedule review expired or invalidated.");
      const [updated] = yield* sql<{
        id: number;
      }>`UPDATE bot_work_schedule_events SET decision = ${input.decision},
      state = ${input.decision === "run_missed" ? "pending" : "failed"}
      WHERE id = ${id} AND state = 'waiting_owner' AND invalidated = 0 AND expires_at > ${now}
        AND EXISTS (SELECT 1 FROM scheduled_tasks t
          JOIN bot_schedule_bindings b ON b.task_id = t.task_id AND b.bot_id = bot_work_schedule_events.bot_id
            AND b.target_type = 'thread' AND b.target_thread_id = bot_work_schedule_events.thread_id
            AND b.result_thread_id IS bot_work_schedule_events.result_thread_id AND b.missed_run_policy = 'ask'
          JOIN bot_profiles bot ON bot.id = b.bot_id AND bot.paused = 0 AND bot.archived_at IS NULL AND bot.deleted_at IS NULL
          JOIN projection_projects p ON p.project_id = t.project_id AND p.project_id = 'bot-home:' || b.bot_id AND p.archived_at IS NULL AND p.deleted_at IS NULL
          JOIN bot_chats c ON c.bot_id = b.bot_id AND c.thread_id = b.target_thread_id
          JOIN orchestration_v2_projection_threads th ON th.thread_id = c.thread_id AND th.project_id = p.project_id AND th.archived_at IS NULL AND th.deleted_at IS NULL
          WHERE t.task_id = bot_work_schedule_events.task_id AND t.enabled = 1 AND t.project_id = bot_work_schedule_events.project_id
            AND json_extract(t.schedule_json, '$.type') = 'fixed_time'
            AND (b.action IS NULL OR (b.action = 'propose_memory' AND b.result_thread_id IS NULL))) RETURNING id`;
      if (!updated) return yield* reviewError("Schedule review expired or invalidated.");
      return input.decision === "run_missed"
        ? ({ status: "queued", botId: input.botId } satisfies BotOfferResult)
        : ({ status: "rejected" } satisfies BotOfferResult);
    }),
  );
});
