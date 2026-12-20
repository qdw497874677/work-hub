import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bot_im_local_turns ADD COLUMN stopped INTEGER NOT NULL DEFAULT 0`;
  // Keep revoked turns visible to reconciliation until the native run actually settles.
  yield* sql`CREATE VIEW bot_im_local_active AS
    SELECT l.channel_id,l.revision,l.owner_after,l.session_id,l.thread_id,l.message_id,l.stopped,
      r.run_id,r.status
    FROM orchestration_v2_projection_runs r
    JOIN bot_im_local_turns l ON l.thread_id=r.thread_id
      AND l.message_id=json_extract(r.payload_json,'$.userMessageId')
      AND (l.run_id IS NULL OR l.run_id=r.run_id)
    WHERE r.status IN ('queued','preparing','starting','running','waiting')`;
});
