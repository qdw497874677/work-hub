import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bot_im_outbox ADD COLUMN alert INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE TABLE bot_im_alerts (
    channel_id TEXT PRIMARY KEY, revision INTEGER NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0, success INTEGER NOT NULL DEFAULT 1,
    failure INTEGER NOT NULL DEFAULT 1, decision INTEGER NOT NULL DEFAULT 1,
    daily INTEGER NOT NULL DEFAULT 0, inspection INTEGER NOT NULL DEFAULT 0,
    hour INTEGER NOT NULL DEFAULT 9, quiet_start INTEGER, quiet_end INTEGER,
    slot INTEGER NOT NULL DEFAULT -1, success_pending INTEGER NOT NULL DEFAULT 0,
    failure_pending INTEGER NOT NULL DEFAULT 0, decision_pending INTEGER NOT NULL DEFAULT 0,
    pending_at INTEGER NOT NULL DEFAULT 0
  )`;
  yield* sql`CREATE VIEW bot_im_alertable AS
    SELECT c.id AS channel_id FROM bot_im_channels c
    JOIN bot_profiles b ON b.id = c.bot_id JOIN bot_im_alerts a ON a.channel_id = c.id
    WHERE c.enabled = 1 AND c.removed = 0 AND c.human = 0 AND c.revision = a.revision
      AND c.verified_at > 0 AND c.tenant_id != '' AND c.sender_id != '' AND c.chat_id != ''
      AND b.paused = 0 AND b.archived_at IS NULL AND b.deleted_at IS NULL AND a.enabled = 1
      AND (a.quiet_start IS NULL OR a.quiet_end IS NULL OR a.quiet_start = a.quiet_end OR
        CASE WHEN a.quiet_start < a.quiet_end THEN
          CAST(strftime('%H','now') AS INTEGER) < a.quiet_start OR CAST(strftime('%H','now') AS INTEGER) >= a.quiet_end
        ELSE CAST(strftime('%H','now') AS INTEGER) < a.quiet_start AND CAST(strftime('%H','now') AS INTEGER) >= a.quiet_end END)`;
  yield* sql`CREATE TRIGGER bot_im_alert_revision AFTER UPDATE OF revision ON bot_im_channels
    WHEN OLD.revision != NEW.revision BEGIN
      DELETE FROM bot_im_alerts WHERE channel_id = NEW.id;
      UPDATE bot_im_outbox SET state = 'expired', text = '' WHERE channel_id = NEW.id AND alert = 1
        AND state IN ('received','failed','uncertain','sending');
    END`;
  yield* sql`CREATE TRIGGER bot_im_alert_takeover AFTER UPDATE OF human ON bot_im_channels
    WHEN NEW.human = 1 AND OLD.human != NEW.human BEGIN
      UPDATE bot_im_alerts SET success_pending=0,failure_pending=0,decision_pending=0,pending_at=0 WHERE channel_id=NEW.id;
      UPDATE bot_im_outbox SET state='expired',text='' WHERE channel_id=NEW.id AND alert=1
        AND state IN ('received','failed','uncertain','sending');
    END`;
  const tables = yield* sql<{
    name: string;
  }>`SELECT name FROM sqlite_master WHERE type='table' AND name IN ('bot_work','bot_work_workers')`;
  if (tables.some((table) => table.name === "bot_work")) {
    yield* sql`CREATE TRIGGER bot_im_alert_work AFTER UPDATE OF data ON bot_work
      WHEN json_valid(NEW.data) AND json_valid(OLD.data)
        AND json_extract(NEW.data,'$.status') != json_extract(OLD.data,'$.status')
        AND json_extract(NEW.data,'$.status') IN ('done','waiting-owner')
      BEGIN
        UPDATE bot_im_alerts SET
          success_pending = success_pending + CASE WHEN json_extract(NEW.data,'$.status') = 'done' AND success = 1 THEN 1 ELSE 0 END,
          decision_pending = decision_pending + CASE WHEN json_extract(NEW.data,'$.status') = 'waiting-owner' AND decision = 1 THEN 1 ELSE 0 END,
          pending_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
        WHERE channel_id IN (SELECT c.id FROM bot_im_channels c JOIN bot_im_alertable v ON v.channel_id=c.id WHERE c.bot_id = NEW.bot_id)
          AND ((json_extract(NEW.data,'$.status') = 'done' AND success = 1) OR (json_extract(NEW.data,'$.status') = 'waiting-owner' AND decision = 1));
      END`;
  }
  if (tables.length === 2) {
    yield* sql`CREATE TRIGGER bot_im_alert_worker AFTER UPDATE OF state ON bot_work_workers
      WHEN OLD.state != NEW.state AND NEW.state = 'failed'
      BEGIN
        UPDATE bot_im_alerts SET failure_pending = failure_pending + 1, pending_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
        WHERE failure = 1 AND channel_id IN (SELECT c.id FROM bot_im_channels c JOIN bot_im_alertable v ON v.channel_id=c.id
          JOIN bot_work w ON w.bot_id=c.bot_id WHERE w.id=NEW.work_id);
      END`;
    yield* sql`CREATE TRIGGER bot_im_alert_worker_insert AFTER INSERT ON bot_work_workers
      WHEN NEW.state = 'failed'
      BEGIN
        UPDATE bot_im_alerts SET failure_pending = failure_pending + 1, pending_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
        WHERE failure = 1 AND channel_id IN (SELECT c.id FROM bot_im_channels c JOIN bot_im_alertable v ON v.channel_id=c.id
          JOIN bot_work w ON w.bot_id=c.bot_id WHERE w.id=NEW.work_id);
      END`;
  }
});
