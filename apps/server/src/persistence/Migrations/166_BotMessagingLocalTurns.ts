import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A paired owner can continue the same thread without creating an external reply destination.
  yield* sql`CREATE TABLE bot_im_local_turns (
    message_id TEXT PRIMARY KEY, command_id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL,
    channel_id TEXT NOT NULL, revision INTEGER NOT NULL, owner_after INTEGER NOT NULL,
    session_id TEXT NOT NULL, run_id TEXT
  )`;
  yield* sql`CREATE INDEX bot_im_local_thread ON bot_im_local_turns(thread_id)`;
  yield* sql`CREATE VIEW bot_im_owner_threads AS
    SELECT c.id AS channel_id,c.revision,c.owner_after,c.bot_id,c.thread_id,t.project_id,b.model_selection_json
    FROM bot_im_channels c JOIN bot_profiles b ON b.id=c.bot_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id=c.thread_id
    WHERE c.enabled=1 AND c.removed=0 AND c.human=0 AND c.owner_agent=1
      AND c.tenant_id!='' AND c.verified_at>0 AND c.sender_id!='' AND c.chat_id!=''
      AND b.paused=0 AND b.archived_at IS NULL AND b.deleted_at IS NULL
      AND t.archived_at IS NULL AND t.deleted_at IS NULL
      AND json_extract(t.payload_json,'$.guestShare') IS NULL
      AND json_extract(t.payload_json,'$.linkOrigin') IS NULL
      AND json_extract(t.payload_json,'$.worktreePath') IS NULL
      AND json_extract(t.payload_json,'$.runtimeMode')='approval-required'
      AND json_extract(t.payload_json,'$.lineage.parentThreadId') IS NULL
      AND COALESCE(json_extract(t.payload_json,'$.handoff.state'),'') NOT IN ('departing','departed')`;
});
