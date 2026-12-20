import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Only a reservation consumes quota. A merged event has no reservation of
// its own, and a rotated grant or a new UTC day must never receive a refund.
export const releaseQuota = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TRIGGER bot_im_return_quota AFTER UPDATE OF state ON bot_im_inbox
    WHEN OLD.route_id IS NOT NULL AND OLD.claimed=0 AND OLD.state IN ('received','running')
      AND NEW.state IN ('expired','stopped','failed') BEGIN
      UPDATE bot_im_access SET used=used-1 WHERE id=OLD.route_id AND used>0
        AND (duration='once' OR quota_day=CAST(OLD.received_at/86400000 AS INTEGER));
    END`;
});

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* releaseQuota;
  yield* sql`ALTER TABLE bot_im_channels ADD COLUMN model_revision INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE bot_im_channels ADD COLUMN model_after INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE bot_im_inbox ADD COLUMN model_revision INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE TRIGGER bot_im_inbox_model AFTER INSERT ON bot_im_inbox BEGIN
    UPDATE bot_im_inbox SET model_revision=(
      SELECT model_revision FROM bot_im_channels WHERE id=NEW.channel_id
    ) WHERE id=NEW.id;
  END`;
  yield* sql`CREATE TRIGGER bot_im_outbox_model BEFORE INSERT ON bot_im_outbox
    WHEN NEW.manual=0 AND NEW.alert=0 AND EXISTS (
      SELECT 1 FROM bot_im_inbox i JOIN bot_im_channels c ON c.id=i.channel_id
      WHERE i.id=NEW.inbox_id AND i.model_revision!=c.model_revision
        AND i.message_id IS NOT NULL AND i.media_json IS NULL
        AND (c.owner_agent=0 OR i.route_id IS NOT NULL OR i.assistant_id IS NOT NULL)
    ) BEGIN SELECT RAISE(IGNORE); END`;
  // The binding revision revokes grants and ends takeover. A text endpoint change
  // instead fences only text work, even when configuration cycles A → B → A.
  yield* sql`CREATE TRIGGER bot_im_model_changed AFTER UPDATE OF model_json ON bot_im_channels
    WHEN NEW.model_json IS NOT OLD.model_json BEGIN
      UPDATE bot_im_channels SET model_revision=model_revision+1,
        model_after=MAX(model_after,CAST(unixepoch('subsec') * 1000 AS INTEGER)) WHERE id=NEW.id;
      UPDATE bot_im_outbox SET state='expired',text=''
        WHERE channel_id=NEW.id AND revision=NEW.revision AND manual=0 AND alert=0
          AND state IN ('received','sending','failed','uncertain') AND inbox_id IN (
            SELECT id FROM bot_im_inbox WHERE channel_id=NEW.id AND revision=NEW.revision
              AND media_json IS NULL AND (message_id IS NOT NULL OR review_of IS NOT NULL)
              AND (NEW.owner_agent=0 OR route_id IS NOT NULL OR assistant_id IS NOT NULL));
      UPDATE bot_im_inbox SET stopped=1,
        state=CASE WHEN state='received' THEN 'expired' ELSE state END,
        review=CASE WHEN review='pending' THEN 'expired' ELSE review END,
        text=CASE WHEN state='received' OR review='pending' THEN '' ELSE text END
        WHERE channel_id=NEW.id AND revision=NEW.revision AND media_json IS NULL
          AND (state IN ('received','running') OR review='pending')
          AND (NEW.owner_agent=0 OR route_id IS NOT NULL OR assistant_id IS NOT NULL);
    END`;
});
