import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE bot_action_store (
      receipt TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      provider_session_id TEXT NOT NULL,
      request_sha256 TEXT NOT NULL,
      request TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      run_id TEXT,
      completed_at INTEGER,
      error TEXT,
      CHECK (completed_at IS NULL OR run_id IS NOT NULL)
    )
  `;
  yield* sql`CREATE INDEX bot_action_unclaimed ON bot_action_store(created_at) WHERE run_id IS NULL`;
  yield* sql`CREATE INDEX bot_action_unclaimed_thread ON bot_action_store(thread_id) WHERE run_id IS NULL`;
  yield* sql`CREATE INDEX bot_action_pending ON bot_action_store(created_at) WHERE run_id IS NOT NULL AND completed_at IS NULL`;
});
