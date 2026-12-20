import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A pending first DM can acquire the first Home. A restart must never readdress
  // an old prompt or make a delayed answer eligible for delivery again.
  yield* sql`CREATE TRIGGER bot_im_home_changed AFTER UPDATE OF home_thread_id ON bot_profiles
    WHEN NEW.home_thread_id IS NOT OLD.home_thread_id BEGIN
      UPDATE bot_im_inbox SET stopped=1,state=CASE WHEN state='received' THEN 'expired' ELSE state END
        WHERE thread_id=OLD.home_thread_id AND state IN ('received','running')
          AND route_id IS NULL AND assistant_id IS NULL;
      UPDATE bot_im_outbox SET state='expired',text=''
        WHERE state IN ('received','sending','failed','uncertain') AND inbox_id IN (
          SELECT id FROM bot_im_inbox WHERE thread_id=OLD.home_thread_id
            AND route_id IS NULL AND assistant_id IS NULL);
      UPDATE bot_im_channels SET thread_id=NEW.home_thread_id
        WHERE bot_id=NEW.id AND owner_agent=1 AND removed=0;
      UPDATE bot_im_inbox SET thread_id=NEW.home_thread_id
        WHERE OLD.home_thread_id IS NULL AND thread_id IS NULL AND state='received'
          AND route_id IS NULL AND assistant_id IS NULL AND media_json IS NULL
          AND channel_id IN (SELECT id FROM bot_im_channels WHERE bot_id=NEW.id AND owner_agent=1);
    END`;
  yield* sql`CREATE VIEW bot_im_home_threads AS
    SELECT c.id AS channel_id,c.bot_id,t.thread_id,t.project_id,b.model_selection_json
    FROM bot_im_channels c JOIN bot_profiles b ON b.id=c.bot_id AND b.home_thread_id=c.thread_id
    JOIN bot_chats h ON h.thread_id=b.home_thread_id AND h.bot_id=b.id AND h.kind='home'
    JOIN orchestration_v2_projection_threads t ON t.thread_id=h.thread_id
    WHERE c.owner_agent=1 AND c.verified_at>0 AND c.tenant_id!='' AND c.sender_id!='' AND c.chat_id!=''
      AND c.removed=0 AND c.enabled=1 AND c.human=0
      AND b.paused=0 AND b.archived_at IS NULL AND b.deleted_at IS NULL
      AND t.archived_at IS NULL AND t.deleted_at IS NULL
      AND json_extract(t.payload_json,'$.guestShare') IS NULL
      AND json_extract(t.payload_json,'$.linkOrigin') IS NULL
      AND json_extract(t.payload_json,'$.worktreePath') IS NULL
      AND json_extract(t.payload_json,'$.lineage.parentThreadId') IS NULL
      AND COALESCE(json_extract(t.payload_json,'$.handoff.state'),'') NOT IN ('departing','departed')`;
});
