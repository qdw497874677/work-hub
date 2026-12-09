import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bot_action_store ADD COLUMN staged_run_id TEXT`;
  yield* sql`CREATE INDEX bot_action_staged_run ON bot_action_store(thread_id, staged_run_id) WHERE run_id IS NULL AND staged_run_id IS NOT NULL`;
});
