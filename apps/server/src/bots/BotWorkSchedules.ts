import { BotError, type BotWork } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as SqlClient from "effect/sql/SqlClient";

const eventMessagePrefix = (taskId: string) => `scheduled-task-message:${taskId}:work-accepted:`;

export const isAcceptedWorkMessage = (taskId: string, messageId: string) =>
  messageId.startsWith(eventMessagePrefix(taskId));

// A dispatch receipt can precede model admission or forwarding the result by hours.
export const readAcceptedWorkEvent = Effect.fn("BotWorkSchedules.readAcceptedWorkEvent")(function* (
  sql: SqlClient.SqlClient,
  taskId: string,
  messageId: string,
  threadId: string,
) {
  const prefix = eventMessagePrefix(taskId);
  const id = Number(messageId.slice(prefix.length));
  if (!Number.isSafeInteger(id) || id <= 0 || messageId !== `${prefix}${id}`) return null;
  const [event] = yield* sql<{
    state: string;
    work_id: string;
    proof_run_id: string;
    result_thread_id: string | null;
  }>`SELECT e.state, e.work_id, e.proof_run_id, e.result_thread_id
    FROM bot_work_schedule_events e
    JOIN scheduled_tasks t ON t.task_id = e.task_id AND t.enabled = 1
    JOIN bot_schedule_bindings b ON b.task_id = t.task_id AND b.bot_id = e.bot_id
      AND b.target_type = 'thread' AND b.target_thread_id = e.thread_id
      AND b.result_thread_id IS e.result_thread_id
    JOIN bot_work w ON w.id = e.work_id AND w.bot_id = e.bot_id AND w.project_id = e.project_id
    JOIN bot_project_grants g ON g.bot_id = e.bot_id AND g.project_id = e.project_id
    JOIN projection_projects p ON p.project_id = e.project_id AND p.deleted_at IS NULL AND p.archived_at IS NULL
    WHERE e.id = ${id} AND e.task_id = ${taskId} AND e.thread_id = ${threadId}
      AND e.slot_at IS NULL AND e.invalidated = 0 AND e.state IN ('running', 'completed')
      AND json_extract(t.schedule_json, '$.type') = 'work_accepted'
      AND json_extract(w.data, '$.status') = 'done'
      AND json_extract(w.data, '$.accepted.runId') = e.proof_run_id
      AND json_extract(w.data, '$.accepted.revision') = e.proof_revision`;
  return event ?? null;
});

export const readFixedSlotEvent = Effect.fn("BotWorkSchedules.readFixedSlotEvent")(function* (
  sql: SqlClient.SqlClient,
  taskId: string,
  messageId: string,
  threadId: string,
) {
  const prefix = `scheduled-task-message:${taskId}:fixed-slot:`;
  const id = Number(messageId.slice(prefix.length));
  if (!Number.isSafeInteger(id) || id <= 0 || messageId !== `${prefix}${id}`) return null;
  const [event] = yield* sql<{ state: string; result_thread_id: string | null }>`
    SELECT e.state, e.result_thread_id FROM bot_work_schedule_events e
    JOIN scheduled_tasks t ON t.task_id = e.task_id AND t.enabled = 1 AND t.project_id = e.project_id
    JOIN bot_schedule_bindings b ON b.task_id = t.task_id AND b.bot_id = e.bot_id
      AND b.target_type = 'thread' AND b.target_thread_id = e.thread_id
      AND b.result_thread_id IS e.result_thread_id AND b.action IS NULL
      AND b.missed_run_policy IN ('latest', 'ask')
    JOIN bot_profiles bot ON bot.id = e.bot_id AND bot.paused = 0 AND bot.archived_at IS NULL AND bot.deleted_at IS NULL
    JOIN projection_projects p ON p.project_id = e.project_id AND p.project_id = 'bot-home:' || e.bot_id AND p.deleted_at IS NULL AND p.archived_at IS NULL
    JOIN bot_chats c ON c.bot_id = e.bot_id AND c.thread_id = e.thread_id
    JOIN orchestration_v2_projection_threads th ON th.thread_id = c.thread_id AND th.project_id = p.project_id AND th.archived_at IS NULL AND th.deleted_at IS NULL
    WHERE e.id = ${id} AND e.task_id = ${taskId} AND e.thread_id = ${threadId}
      AND e.slot_at IS NOT NULL AND e.invalidated = 0 AND e.state IN ('running', 'completed')
      AND json_extract(t.schedule_json, '$.type') = 'fixed_time'`;
  return event ?? null;
});

export const invalidateDisabledBotWorkSchedules = Effect.fn(
  "BotWorkSchedules.invalidateDisabledBotWorkSchedules",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE bot_work_schedule_events
    SET invalidated = 1, state = CASE WHEN state = 'completed' THEN state ELSE 'failed' END
    WHERE invalidated = 0 AND state IN ('waiting_owner', 'pending', 'running', 'completed')`;
});

// The caller holds Bot admission and the transaction that records acceptance.
export const enqueueAcceptedWork = Effect.fn("BotWorkSchedules.enqueueAcceptedWork")(function* (
  work: BotWork,
) {
  if (work.status !== "done" || work.accepted === undefined)
    return yield* new BotError({ reason: "invalid", detail: "Accepted worker proof is required." });
  const sql = yield* SqlClient.SqlClient;
  const subscriptions = yield* sql<{
    task_id: string;
    target_thread_id: string;
    result_thread_id: string | null;
  }>`SELECT t.task_id, b.target_thread_id, b.result_thread_id
    FROM bot_schedule_bindings b JOIN scheduled_tasks t ON t.task_id = b.task_id
    WHERE b.bot_id = ${work.botId} AND t.enabled = 1
      AND b.target_type = 'thread' AND b.target_thread_id IS NOT NULL
      AND CASE WHEN json_valid(t.schedule_json) THEN json_extract(t.schedule_json, '$.type') = 'work_accepted' ELSE 0 END
    ORDER BY t.task_id LIMIT 33`;
  if (subscriptions.length > 32)
    return yield* new BotError({
      reason: "conflict",
      detail: "Bot work schedule subscription limit reached.",
    });
  const now = yield* Clock.currentTimeMillis;
  const pending = yield* sql<{
    count: number;
  }>`SELECT count(*) AS count FROM bot_work_schedule_events
    WHERE bot_id = ${work.botId} AND (state IN ('pending', 'running') OR (state = 'waiting_owner' AND expires_at > ${now}))`;
  const existing = yield* sql<{ task_id: string }>`SELECT task_id FROM bot_work_schedule_events
    WHERE bot_id = ${work.botId} AND work_id = ${work.id}
      AND proof_run_id = ${work.accepted.runId} AND proof_revision = ${work.accepted.revision}`;
  const seen = new Set(existing.map((row) => row.task_id));
  if (
    (pending[0]?.count ?? 0) + subscriptions.filter((row) => !seen.has(row.task_id)).length >
    1000
  )
    return yield* new BotError({
      reason: "conflict",
      detail: "Bot work schedule queue limit reached.",
    });
  for (const subscription of subscriptions) {
    yield* sql`INSERT INTO bot_work_schedule_events
      (task_id, bot_id, work_id, project_id, proof_run_id, proof_revision, thread_id, result_thread_id, state)
      VALUES (${subscription.task_id}, ${work.botId}, ${work.id}, ${work.projectId},
        ${work.accepted.runId}, ${work.accepted.revision}, ${subscription.target_thread_id},
        ${subscription.result_thread_id}, 'pending')
      ON CONFLICT(task_id, work_id, proof_run_id, proof_revision) DO NOTHING`;
  }
});
