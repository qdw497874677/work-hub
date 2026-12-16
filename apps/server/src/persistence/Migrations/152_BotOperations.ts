import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [profiles] =
    yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_profiles'`;
  if (profiles !== undefined) {
    yield* sql`ALTER TABLE bot_profiles ADD COLUMN policy_json TEXT`;
    yield* sql`ALTER TABLE bot_profiles ADD COLUMN policy_revision INTEGER NOT NULL DEFAULT 0`;
  }
  yield* sql`CREATE TABLE bot_work_acceptances (
    command_id TEXT PRIMARY KEY,
    work_id TEXT NOT NULL,
    request TEXT NOT NULL,
    result TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE bot_stop_snapshots (
    command_id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    targets TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE bot_inspection_dismissals (
    bot_id TEXT NOT NULL,
    evidence TEXT NOT NULL,
    until_ms INTEGER NOT NULL,
    PRIMARY KEY (bot_id, evidence)
  )`;
});
