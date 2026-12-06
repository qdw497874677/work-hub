import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bot_schedule_bindings ADD COLUMN result_thread_id TEXT`;
  yield* sql`
    CREATE TABLE bot_schedule_results (
      message_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      source_thread_id TEXT NOT NULL,
      destination_thread_id TEXT NOT NULL,
      source_command_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      fresh_context INTEGER NOT NULL,
      created_by TEXT NOT NULL,
      creation_source TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending', 'delivered', 'failed')),
      error TEXT
    )
  `;
  yield* sql`CREATE INDEX bot_schedule_results_pending ON bot_schedule_results(state, source_thread_id)`;
});
