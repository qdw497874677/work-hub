import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE bot_work_owner_answers (command_id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES bot_work(id), work_snapshot TEXT NOT NULL, answer TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0, delivery_error TEXT)`;
});
