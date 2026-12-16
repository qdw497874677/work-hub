import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE bot_offers (
    receipt TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    offer_json TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    command_id TEXT NOT NULL UNIQUE,
    source_bot_id TEXT,
    target_thread_id TEXT,
    decision_json TEXT,
    result_json TEXT
  )`;
});
