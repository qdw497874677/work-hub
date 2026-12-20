import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Several original messages can be merged into one Agent turn. Each has its own Typing handle.
  yield* sql`CREATE TABLE bot_im_reactions (
    inbox_id TEXT PRIMARY KEY, reservation_id TEXT NOT NULL, reaction_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0
  )`;
});
