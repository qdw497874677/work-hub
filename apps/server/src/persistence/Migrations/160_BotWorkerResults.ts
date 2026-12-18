import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bot_work_workers ADD COLUMN invalidated INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE bot_worker_instructions ADD COLUMN state TEXT NOT NULL DEFAULT 'legacy'`;
  yield* sql`ALTER TABLE bot_worker_instructions ADD COLUMN run_id TEXT`;
  yield* sql`ALTER TABLE bot_worker_instructions ADD COLUMN result TEXT`;
  yield* sql`ALTER TABLE bot_worker_instructions ADD COLUMN delivered INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE bot_worker_instructions ADD COLUMN delivery_error TEXT`;
  yield* sql`ALTER TABLE bot_worker_instructions ADD COLUMN invalidated INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE INDEX bot_worker_instructions_unsettled ON bot_worker_instructions(state, invalidated, delivered) WHERE state IN ('pending', 'completed')`;
  yield* sql`UPDATE bot_worker_instructions SET state = 'pending' WHERE NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = bot_worker_instructions.thread_id AND CASE WHEN json_valid(r.payload_json) THEN json_extract(r.payload_json, '$.userMessageId') = bot_worker_instructions.message_id ELSE 0 END
  ) OR EXISTS (
    SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = bot_worker_instructions.thread_id AND CASE WHEN json_valid(r.payload_json) THEN json_extract(r.payload_json, '$.userMessageId') = bot_worker_instructions.message_id ELSE 0 END AND r.status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
  )`;
  yield* sql`UPDATE bot_work_workers SET invalidated = 1 WHERE NOT EXISTS (
    SELECT 1 FROM bot_work b JOIN bot_project_grants g ON g.bot_id = b.bot_id AND g.project_id = b.project_id
    WHERE b.id = bot_work_workers.work_id AND (CASE WHEN json_valid(bot_work_workers.request) THEN json_extract(bot_work_workers.request, '$.mode') IS NOT 'direct' OR g.mode = 'direct' ELSE 0 END)
  )`;
  yield* sql`UPDATE bot_worker_instructions SET invalidated = 1 WHERE thread_id IN (SELECT thread_id FROM bot_work_workers WHERE invalidated = 1)`;
  yield* sql`UPDATE bot_work_workers SET invalidated = 1
    WHERE command_id NOT GLOB 'bot-remote-dispatch:*'
      AND (state = 'pending' OR (state = 'completed' AND delivered = 0))
      AND EXISTS (SELECT 1 FROM bot_work b WHERE b.id = bot_work_workers.work_id
        AND CASE WHEN json_valid(b.data) THEN json_type(b.data, '$.source') IS NOT 'null' ELSE 1 END)`;
  yield* sql`UPDATE bot_worker_instructions SET invalidated = 1
    WHERE state = 'pending' AND EXISTS (
      SELECT 1 FROM bot_work_workers w JOIN bot_work b ON b.id = w.work_id
      WHERE w.thread_id = bot_worker_instructions.thread_id AND w.command_id NOT GLOB 'bot-remote-dispatch:*'
        AND CASE WHEN json_valid(b.data) THEN json_type(b.data, '$.source') IS NOT 'null' ELSE 1 END
    )`;
  yield* sql`CREATE TRIGGER bot_worker_grant_removed AFTER DELETE ON bot_project_grants BEGIN
    UPDATE bot_work_workers SET invalidated = 1 WHERE work_id IN (SELECT id FROM bot_work WHERE bot_id = OLD.bot_id AND project_id = OLD.project_id);
    UPDATE bot_worker_instructions SET invalidated = 1 WHERE work_id IN (SELECT id FROM bot_work WHERE bot_id = OLD.bot_id AND project_id = OLD.project_id);
  END`;
  yield* sql`CREATE TRIGGER bot_worker_grant_changed AFTER UPDATE OF mode ON bot_project_grants WHEN OLD.mode = 'direct' AND NEW.mode != 'direct' BEGIN
    UPDATE bot_worker_instructions SET invalidated = 1 WHERE thread_id IN (SELECT thread_id FROM bot_work_workers WHERE work_id IN (SELECT id FROM bot_work WHERE bot_id = OLD.bot_id AND project_id = OLD.project_id) AND CASE WHEN json_valid(request) THEN json_extract(request, '$.mode') = 'direct' ELSE 1 END);
    UPDATE bot_work_workers SET invalidated = 1 WHERE work_id IN (SELECT id FROM bot_work WHERE bot_id = OLD.bot_id AND project_id = OLD.project_id) AND CASE WHEN json_valid(request) THEN json_extract(request, '$.mode') = 'direct' ELSE 1 END;
  END`;
  yield* sql`CREATE VIEW bot_worker_current AS
    SELECT w.rowid AS worker_rowid, w.work_id, w.thread_id,
      CASE WHEN i.rowid IS NOT NULL THEN i.message_id ELSE w.message_id END AS message_id,
      CASE WHEN i.rowid IS NOT NULL THEN i.run_id ELSE w.run_id END AS run_id,
      CASE WHEN i.rowid IS NOT NULL THEN i.state ELSE w.state END AS state,
      CASE WHEN i.rowid IS NOT NULL THEN i.result ELSE w.result END AS result,
      CASE WHEN i.rowid IS NOT NULL THEN i.delivery_error ELSE w.delivery_error END AS delivery_error,
      CASE WHEN i.rowid IS NOT NULL THEN i.delivered ELSE w.delivered END AS delivered,
      CASE WHEN i.rowid IS NOT NULL THEN i.invalidated ELSE w.invalidated END AS invalidated
    FROM bot_work_workers w LEFT JOIN bot_worker_instructions i ON i.rowid = (
      SELECT latest.rowid FROM bot_worker_instructions latest
      WHERE latest.thread_id = w.thread_id AND latest.state != 'legacy'
      ORDER BY latest.rowid DESC LIMIT 1
    )`;
});
