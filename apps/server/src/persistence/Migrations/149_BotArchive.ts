import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bot_profiles ADD COLUMN archived_at TEXT`;
  yield* sql`ALTER TABLE bot_profiles ADD COLUMN archive_revision INTEGER NOT NULL DEFAULT 0`;
  const [pending] =
    yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'scheduled_task_webhook_pending'`;
  if (pending !== undefined)
    yield* sql`ALTER TABLE scheduled_task_webhook_pending ADD COLUMN bot_source_thread_id TEXT`;
});
