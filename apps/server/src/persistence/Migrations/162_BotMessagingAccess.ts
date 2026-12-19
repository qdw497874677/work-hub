import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bot_im_inbox ADD COLUMN route_id TEXT`;
  yield* sql`ALTER TABLE bot_im_outbox ADD COLUMN route_id TEXT`;
  yield* sql`ALTER TABLE bot_im_inbox ADD COLUMN media_json TEXT`;
  yield* sql`ALTER TABLE bot_im_inbox ADD COLUMN review TEXT`;
  yield* sql`ALTER TABLE bot_im_inbox ADD COLUMN review_of TEXT`;
  yield* sql`ALTER TABLE bot_im_channels ADD COLUMN media INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE bot_im_channels ADD COLUMN media_after INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE TRIGGER bot_im_media_off AFTER UPDATE OF media ON bot_im_channels
    WHEN NEW.media = 0 AND OLD.media != NEW.media
    BEGIN
      UPDATE bot_im_inbox SET stopped=1, state=CASE WHEN state='received' THEN 'expired' ELSE state END
      WHERE channel_id=NEW.id AND media_json IS NOT NULL AND state IN ('received','running');
    END`;
  yield* sql`CREATE TABLE bot_im_access (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, parent_revision INTEGER NOT NULL,
    tenant_id TEXT NOT NULL, kind TEXT NOT NULL, chat_id TEXT NOT NULL, sender_id TEXT,
    revision INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'pending', duration TEXT,
    grant_started INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL DEFAULT 0,
    daily_limit INTEGER NOT NULL DEFAULT 1, quota_day INTEGER NOT NULL DEFAULT -1,
    used INTEGER NOT NULL DEFAULT 0, thread_id TEXT,
    UNIQUE(channel_id,tenant_id,kind,chat_id,sender_id)
  )`;
  yield* sql`CREATE UNIQUE INDEX bot_im_access_group ON bot_im_access(channel_id,tenant_id,chat_id)
    WHERE kind = 'group'`;
  yield* sql`CREATE INDEX bot_im_access_channel ON bot_im_access(channel_id)`;
  yield* sql`CREATE INDEX bot_im_inbox_route ON bot_im_inbox(route_id,state)`;
  yield* sql`CREATE INDEX bot_im_outbox_route ON bot_im_outbox(route_id,state)`;
  yield* sql`CREATE VIEW bot_im_allowed AS
    SELECT a.id,a.channel_id,a.thread_id,a.sender_id,a.chat_id,
      CASE WHEN a.kind = 'member' THEN 1 ELSE 0 END AS is_group,a.expires_at
    FROM bot_im_access a JOIN bot_im_channels c ON c.id = a.channel_id
    JOIN bot_profiles b ON b.id = c.bot_id
    WHERE a.kind IN ('member','dm') AND a.state = 'allowed' AND a.parent_revision = c.revision
      AND c.enabled = 1 AND c.removed = 0 AND b.paused = 0 AND b.archived_at IS NULL AND b.deleted_at IS NULL
      AND (a.expires_at = 0 OR a.expires_at > CAST(unixepoch('subsec') * 1000 AS INTEGER))
      AND (a.kind = 'dm' OR EXISTS (
        SELECT 1 FROM bot_im_access g WHERE g.channel_id = a.channel_id AND g.tenant_id = a.tenant_id
          AND g.kind = 'group' AND g.chat_id = a.chat_id AND g.state = 'allowed'
          AND g.parent_revision = c.revision
          AND (g.expires_at = 0 OR g.expires_at > CAST(unixepoch('subsec') * 1000 AS INTEGER))
      ))`;
  yield* sql`CREATE TRIGGER bot_im_access_fence AFTER UPDATE OF id,state,grant_started,parent_revision ON bot_im_access
    WHEN OLD.id != NEW.id OR OLD.state != NEW.state OR OLD.grant_started != NEW.grant_started OR OLD.parent_revision != NEW.parent_revision
    BEGIN
      UPDATE bot_im_inbox SET stopped = 1, state = CASE WHEN state = 'received' THEN 'expired' ELSE state END
        WHERE route_id = OLD.id AND state IN ('received','running');
      UPDATE bot_im_outbox SET state = 'expired', text = '' WHERE route_id = OLD.id
        AND state IN ('received','failed','uncertain','sending');
      UPDATE bot_im_access SET thread_id = NULL WHERE id = NEW.id;
    END`;
  yield* sql`CREATE TRIGGER bot_im_group_fence AFTER UPDATE OF state,grant_started,parent_revision ON bot_im_access
    WHEN NEW.kind = 'group' AND (OLD.state != NEW.state OR OLD.grant_started != NEW.grant_started OR OLD.parent_revision != NEW.parent_revision)
    BEGIN
      UPDATE bot_im_inbox SET stopped = 1, state = CASE WHEN state = 'received' THEN 'expired' ELSE state END
        WHERE route_id IN (SELECT id FROM bot_im_access WHERE channel_id = NEW.channel_id AND tenant_id = NEW.tenant_id AND chat_id = NEW.chat_id AND kind = 'member')
          AND state IN ('received','running');
      UPDATE bot_im_outbox SET state = 'expired', text = ''
        WHERE route_id IN (SELECT id FROM bot_im_access WHERE channel_id = NEW.channel_id AND tenant_id = NEW.tenant_id AND chat_id = NEW.chat_id AND kind = 'member')
          AND state IN ('received','failed','uncertain','sending');
      UPDATE bot_im_access SET id = lower(hex(randomblob(16))), revision = revision + 1,
        state = CASE WHEN state IN ('denied','blocked') THEN state ELSE 'pending' END,
        duration = NULL, expires_at = 0, used = 0, quota_day = -1,
        thread_id = NULL, grant_started = MAX(grant_started + 1, NEW.grant_started)
        WHERE channel_id = NEW.channel_id AND tenant_id = NEW.tenant_id AND chat_id = NEW.chat_id AND kind = 'member';
    END`;
  yield* sql`CREATE TRIGGER bot_im_access_parent AFTER UPDATE OF revision ON bot_im_channels
    WHEN OLD.revision != NEW.revision
    BEGIN
      UPDATE bot_im_access SET id = lower(hex(randomblob(16))),
        state = CASE WHEN state IN ('denied','blocked') THEN state ELSE 'pending' END,
        duration = NULL, expires_at = 0, used = 0, quota_day = -1,
        thread_id = NULL, revision = revision + 1, parent_revision = NEW.revision,
        grant_started = CAST(unixepoch('subsec') * 1000 AS INTEGER)
        WHERE channel_id = NEW.id;
    END`;
});
