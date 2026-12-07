import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE bot_work (id TEXT PRIMARY KEY, command_id TEXT NOT NULL UNIQUE, bot_id TEXT NOT NULL, project_id TEXT NOT NULL, data TEXT NOT NULL)`;
  yield* sql`CREATE INDEX bot_work_bot ON bot_work(bot_id, project_id)`;
  yield* sql`CREATE TABLE bot_work_events (command_id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES bot_work(id), data TEXT NOT NULL)`;
  yield* sql`CREATE TABLE bot_work_workers (command_id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES bot_work(id), thread_id TEXT NOT NULL UNIQUE, message_id TEXT NOT NULL UNIQUE, run_id TEXT, state TEXT NOT NULL, result TEXT, delivered INTEGER NOT NULL DEFAULT 0, delivery_error TEXT, request TEXT NOT NULL)`;
  yield* sql`CREATE INDEX bot_work_workers_work ON bot_work_workers(work_id)`;
});
