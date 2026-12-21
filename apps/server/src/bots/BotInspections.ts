// oxlint-disable effecttsgo/node-builtin-import -- Evidence is a stable, bounded digest.
import * as NodeCrypto from "node:crypto";
import {
  BotError,
  BotId,
  BotWorkId,
  ProjectId,
  type BotDismissInspectionInput,
  type BotInspection,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { JAVASCRIPT_TRIM_WHITESPACE } from "../orchestration-v2/deferredCommandMessage.ts";

const dismissalDuration = 30 * 24 * 60 * 60 * 1_000;
const limit = 100;
const encodeKey = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.NullOr(Schema.Union([Schema.String, Schema.Number])))),
);

export const readBotInspections = Effect.fn("BotInspections.read")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const rows = yield* sql<{
    bot_id: string;
    project_id: string;
    work_id: string;
    title: string;
    policy: number;
    status: string;
    event_id: number | null;
    worker_id: number | null;
    worker_state: string | null;
    worker_run: string | null;
    worker_message: string | null;
    has_result: number;
    has_error: number;
    delivery_error: string | null;
    latest_run_id: string | null;
    latest_run_status: string | null;
    latest_instruction: string | null;
    latest_run_message: string | null;
    busy: number;
  }>`
    SELECT w.bot_id, w.project_id, w.id AS work_id,
      json_extract(w.data, '$.title') AS title,
      CASE WHEN json_valid(b.policy_json) THEN json_extract(b.policy_json, '$.inspections') ELSE 0 END AS policy,
      json_extract(w.data, '$.status') AS status,
      (SELECT max(e.rowid) FROM bot_work_events e WHERE e.work_id = w.id) AS event_id,
      worker.worker_rowid AS worker_id, worker.state AS worker_state, worker.run_id AS worker_run, worker.message_id AS worker_message,
      CASE WHEN length(trim(
        CASE WHEN item.turn_item_id IS NOT NULL THEN
          CASE WHEN json_extract(item.payload_json, '$.textOmitted') = 1 THEN
            (SELECT json_extract(m.payload_json, '$.text') FROM orchestration_v2_projection_messages m
             WHERE m.message_id = json_extract(item.payload_json, '$.messageId') AND m.run_id = latest.run_id AND m.role = 'assistant')
          ELSE json_extract(item.payload_json, '$.text') END
        WHEN terminal.provider_turn_id IS NOT NULL AND json_extract(terminal.payload_json, '$.resultMessageId') IS NULL THEN
          (SELECT json_extract(m.payload_json, '$.text') FROM orchestration_v2_projection_messages m
           WHERE m.run_id = latest.run_id AND m.thread_id = latest.thread_id AND m.role = 'assistant'
             AND length(trim(json_extract(m.payload_json, '$.text'), ${JAVASCRIPT_TRIM_WHITESPACE})) > 0
           ORDER BY m.updated_at DESC, m.created_at DESC LIMIT 1)
        END, ${JAVASCRIPT_TRIM_WHITESPACE})) > 0 THEN 1 ELSE 0 END AS has_result,
      CASE WHEN worker.delivery_error IS NOT NULL THEN 1 ELSE 0 END AS has_error,
      worker.delivery_error,
      latest.run_id AS latest_run_id, latest.status AS latest_run_status,
      (SELECT i.message_id FROM bot_worker_instructions i WHERE i.thread_id = worker.thread_id ORDER BY i.rowid DESC LIMIT 1) AS latest_instruction,
      json_extract(latest.payload_json, '$.userMessageId') AS latest_run_message,
      EXISTS (
        SELECT 1 FROM bot_work_workers active WHERE active.work_id = w.id AND (
          (active.state = 'pending' AND active.invalidated = 0)
          OR EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = active.thread_id AND r.status IN ('preparing', 'queued', 'starting', 'running', 'waiting'))
          OR (active.invalidated = 0 AND NOT (active.state = 'failed' AND active.run_id IS NULL) AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = active.thread_id AND json_extract(r.payload_json, '$.userMessageId') = active.message_id
          ))
          OR EXISTS (
            SELECT 1 FROM bot_worker_instructions i WHERE i.thread_id = active.thread_id AND i.invalidated = 0 AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = active.thread_id AND json_extract(r.payload_json, '$.userMessageId') = i.message_id
            )
          )
          OR (active.invalidated = 0 AND NOT (active.state = 'failed' AND active.run_id IS NULL) AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = active.thread_id
              AND r.ordinal = (SELECT max(last.ordinal) FROM orchestration_v2_projection_runs last WHERE last.thread_id = active.thread_id)
              AND json_extract(r.payload_json, '$.userMessageId') != COALESCE(
                (SELECT i.message_id FROM bot_worker_instructions i WHERE i.thread_id = active.thread_id ORDER BY i.rowid DESC LIMIT 1), active.message_id)
          ))
        )
      ) AS busy
    FROM bot_work w
    JOIN bot_profiles b ON b.id = w.bot_id AND b.paused = 0 AND b.deleted_at IS NULL AND b.archived_at IS NULL
    JOIN bot_project_grants g ON g.bot_id = w.bot_id AND g.project_id = w.project_id
    JOIN projection_projects p ON p.project_id = w.project_id AND p.deleted_at IS NULL AND p.archived_at IS NULL
    LEFT JOIN bot_worker_current worker ON worker.worker_rowid = COALESCE(
      (SELECT failed.rowid FROM bot_work_workers failed
       WHERE failed.work_id = w.id AND failed.invalidated = 0 AND failed.state = 'failed' AND failed.run_id IS NULL
         AND failed.rowid > COALESCE((SELECT max(prior.rowid) FROM bot_work_workers prior WHERE prior.work_id = w.id AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = prior.thread_id)), 0)
       ORDER BY failed.rowid DESC LIMIT 1),
      (SELECT candidate.worker_rowid FROM bot_worker_current candidate
       JOIN orchestration_v2_projection_runs r ON r.thread_id = candidate.thread_id
       WHERE candidate.work_id = w.id AND candidate.invalidated = 0
       ORDER BY r.requested_at DESC, r.ordinal DESC, r.thread_id DESC LIMIT 1),
      (SELECT max(candidate.rowid) FROM bot_work_workers candidate WHERE candidate.work_id = w.id)
    )
    LEFT JOIN orchestration_v2_projection_runs latest ON latest.run_id = (SELECT r.run_id FROM orchestration_v2_projection_runs r WHERE r.thread_id = worker.thread_id ORDER BY r.ordinal DESC LIMIT 1)
    LEFT JOIN orchestration_v2_projection_provider_turns terminal ON terminal.provider_turn_id = (
      SELECT t.provider_turn_id FROM orchestration_v2_projection_provider_turns t
      WHERE t.thread_id = latest.thread_id AND t.provider_thread_id = latest.provider_thread_id
        AND t.run_attempt_id = json_extract(latest.payload_json, '$.activeAttemptId') AND t.status = 'completed'
      ORDER BY t.ordinal DESC LIMIT 1
    )
    LEFT JOIN orchestration_v2_projection_turn_items item ON item.turn_item_id = (
      SELECT i.turn_item_id FROM orchestration_v2_projection_turn_items i
      WHERE i.run_id = latest.run_id AND i.thread_id = latest.thread_id
        AND i.provider_turn_id = terminal.provider_turn_id AND i.type = 'assistant_message'
        AND i.status = 'completed' AND COALESCE(json_extract(i.payload_json, '$.streaming'), 0) = 0
        AND COALESCE(json_extract(i.payload_json, '$.delivery'), '') <> 'async'
        AND (CASE WHEN json_extract(terminal.payload_json, '$.resultMessageId') IS NOT NULL THEN
          json_extract(i.payload_json, '$.messageId') = json_extract(terminal.payload_json, '$.resultMessageId')
          AND 1 = (SELECT count(*) FROM orchestration_v2_projection_turn_items match_item
            WHERE match_item.run_id = latest.run_id AND match_item.thread_id = latest.thread_id
              AND match_item.provider_turn_id = terminal.provider_turn_id AND match_item.type = 'assistant_message'
              AND match_item.status = 'completed' AND COALESCE(json_extract(match_item.payload_json, '$.streaming'), 0) = 0
              AND COALESCE(json_extract(match_item.payload_json, '$.delivery'), '') <> 'async'
              AND json_extract(match_item.payload_json, '$.messageId') = json_extract(terminal.payload_json, '$.resultMessageId'))
        ELSE json_extract(i.payload_json, '$.textOmitted') = 1
          OR length(trim(json_extract(i.payload_json, '$.text'), ${JAVASCRIPT_TRIM_WHITESPACE})) > 0 END)
      ORDER BY (json_extract(i.payload_json, '$.phase') = 'final_answer') DESC, i.ordinal DESC LIMIT 1
    )
    WHERE json_extract(w.data, '$.status') IN ('open', 'waiting-external')
      AND (worker.worker_rowid IS NULL OR worker.invalidated = 0)
      AND NOT EXISTS (SELECT 1 FROM bot_action_store a WHERE a.queued_work_id = w.id AND a.completed_at IS NULL)
    ORDER BY w.rowid DESC LIMIT 500
  `;
  const inspections: BotInspection[] = [];
  const reviews: { workId: BotWorkId; botId: BotId; title: string }[] = [];
  for (const row of rows) {
    if (row.busy) continue;
    const review =
      row.has_result === 1 &&
      row.latest_run_status === "completed" &&
      row.latest_run_message === (row.latest_instruction ?? row.worker_message);
    if (review) {
      if (reviews.length < limit)
        reviews.push({
          workId: BotWorkId.make(row.work_id),
          botId: BotId.make(row.bot_id),
          title: row.title,
        });
      continue;
    }
    if (row.policy !== 1) continue;
    const reason =
      row.worker_state === "failed" ||
      row.worker_state === "stopped" ||
      row.has_error === 1 ||
      ["failed", "stopped", "cancelled", "interrupted", "rolled_back"].includes(
        row.latest_run_status ?? "",
      )
        ? "failure"
        : "idle";
    if (reason === "idle" && row.status !== "open") continue;
    const evidence = NodeCrypto.createHash("sha256")
      .update(
        encodeKey([
          row.work_id,
          row.status,
          row.event_id,
          row.worker_id,
          row.worker_state,
          row.worker_run,
          row.has_result,
          row.delivery_error,
          row.latest_run_id,
          row.latest_run_status,
          row.latest_instruction,
        ]),
      )
      .digest("hex");
    inspections.push({
      botId: BotId.make(row.bot_id),
      projectId: ProjectId.make(row.project_id),
      workId: BotWorkId.make(row.work_id),
      title: row.title,
      reason,
      evidence,
    });
  }
  const dismissals =
    inspections.length === 0
      ? []
      : yield* sql<{ bot_id: string; evidence: string }>`
    SELECT bot_id, evidence FROM bot_inspection_dismissals WHERE until_ms > ${now}
      AND bot_id IN ${sql.in(inspections.map((inspection) => inspection.botId))}
      AND evidence IN ${sql.in(inspections.map((inspection) => inspection.evidence))}
  `;
  const dismissed = new Set(dismissals.map((row) => encodeKey([row.bot_id, row.evidence])));
  return {
    inspections: inspections
      .filter((inspection) => !dismissed.has(encodeKey([inspection.botId, inspection.evidence])))
      .slice(0, limit),
    reviews,
  };
});

export const dismissBotInspection = Effect.fn("BotInspections.dismiss")(function* (
  input: BotDismissInspectionInput,
) {
  const sql = yield* SqlClient.SqlClient;
  if (input.dismissed) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const existing =
          yield* sql`SELECT 1 FROM bot_inspection_dismissals WHERE bot_id = ${input.botId} AND evidence = ${input.evidence} AND until_ms > ${now}`;
        if (existing.length > 0) return;
        const { inspections } = yield* readBotInspections();
        if (
          !inspections.some(
            (item) => item.botId === input.botId && item.evidence === input.evidence,
          )
        ) {
          return yield* new BotError({
            reason: "conflict",
            detail: "Inspection is no longer current.",
          });
        }
        yield* sql`DELETE FROM bot_inspection_dismissals WHERE until_ms <= ${now}`;
        yield* sql`INSERT INTO bot_inspection_dismissals (bot_id, evidence, until_ms) VALUES (${input.botId}, ${input.evidence}, ${now + dismissalDuration}) ON CONFLICT (bot_id, evidence) DO UPDATE SET until_ms = excluded.until_ms`;
      }),
    );
  } else {
    yield* sql`DELETE FROM bot_inspection_dismissals WHERE bot_id = ${input.botId} AND evidence = ${input.evidence}`;
  }
});
