import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [actions] =
    yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_action_store'`;
  if (actions !== undefined)
    yield* sql`ALTER TABLE bot_action_store ADD COLUMN memory_revision TEXT`;
  yield* sql`CREATE TABLE bot_scoped_memory (
    scope TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    content TEXT NOT NULL,
    revision TEXT NOT NULL,
    previous_content TEXT,
    previous_revision TEXT,
    PRIMARY KEY (scope, bot_id, project_id)
  )`;
});
