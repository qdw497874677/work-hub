import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bot_work_workers ADD COLUMN model_selection TEXT`;
  yield* sql`ALTER TABLE bot_work_workers ADD COLUMN runtime_mode TEXT`;
  yield* sql`CREATE TABLE bot_worker_instructions (command_id TEXT PRIMARY KEY, work_id TEXT NOT NULL, thread_id TEXT NOT NULL, message_id TEXT NOT NULL UNIQUE, text TEXT NOT NULL)`;
  yield* sql`CREATE INDEX bot_worker_instructions_thread ON bot_worker_instructions(thread_id)`;
});
