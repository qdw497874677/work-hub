import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Neither a disabled channel nor a previously selected text API authorizes an Agent.
  yield* sql`ALTER TABLE bot_im_channels ADD COLUMN owner_agent INTEGER NOT NULL DEFAULT 0`;
});
