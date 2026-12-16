import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE bot_thread_coordination (
      thread_id TEXT PRIMARY KEY,
      bot_id TEXT,
      revision INTEGER NOT NULL CHECK(revision > 0)
    )
  `;
  const [store] = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'bot_action_store'
  `;
  if (store !== undefined)
    yield* sql`ALTER TABLE bot_action_store ADD COLUMN coordination_marker TEXT`;
});
