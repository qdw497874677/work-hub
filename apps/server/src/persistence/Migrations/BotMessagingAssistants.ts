import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bot_im_inbox ADD COLUMN assistant_id TEXT`;
  yield* sql`ALTER TABLE bot_im_channels ADD COLUMN selected_id TEXT`;
  yield* sql`ALTER TABLE bot_im_channels ADD COLUMN assistant_after INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE TABLE bot_im_assistants (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, bot_id TEXT NOT NULL, role TEXT NOT NULL,
    thread_id TEXT, grant_started INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1
  )`;
  yield* sql`CREATE UNIQUE INDEX bot_im_assistant_grant ON bot_im_assistants(channel_id,bot_id) WHERE active=1`;
  yield* sql`CREATE TABLE bot_im_assistant_drafts (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL UNIQUE, handle TEXT NOT NULL,
    display_name TEXT NOT NULL, purpose TEXT NOT NULL
  )`;
  yield* sql`CREATE VIEW bot_im_active_assistants AS
    SELECT a.id,a.channel_id,a.bot_id,a.thread_id,a.role,b.handle
    FROM bot_im_assistants a JOIN bot_im_channels c ON c.id=a.channel_id
    JOIN bot_profiles b ON b.id=a.bot_id JOIN bot_profiles p ON p.id=c.bot_id
    WHERE a.active=1 AND c.enabled=1 AND c.removed=0 AND b.paused=0
      AND b.archived_at IS NULL AND b.deleted_at IS NULL AND p.paused=0
      AND p.archived_at IS NULL AND p.deleted_at IS NULL`;
  yield* sql`CREATE TRIGGER bot_im_assistant_revoke AFTER UPDATE OF active ON bot_im_assistants
    WHEN OLD.active=1 AND NEW.active=0
    BEGIN
      UPDATE bot_im_inbox SET stopped=1, state=CASE WHEN state='received' THEN 'expired' ELSE state END
        WHERE assistant_id=OLD.id AND state IN ('received','running');
      UPDATE bot_im_outbox SET state='expired',text='' WHERE inbox_id IN
        (SELECT id FROM bot_im_inbox WHERE assistant_id=OLD.id)
        AND state IN ('received','failed','uncertain','sending');
      UPDATE bot_im_channels SET owner_revision=owner_revision+1,
        assistant_after=MAX(assistant_after+1,CAST(unixepoch('subsec') * 1000 AS INTEGER)) WHERE id=OLD.channel_id;
    END`;
  yield* sql`CREATE TRIGGER bot_im_assistant_profile AFTER UPDATE OF paused,archived_at,deleted_at ON bot_profiles
    WHEN NEW.paused=1 OR NEW.archived_at IS NOT NULL OR NEW.deleted_at IS NOT NULL
    BEGIN UPDATE bot_im_assistants SET active=0 WHERE bot_id=NEW.id AND active=1; END`;
  yield* sql`CREATE TRIGGER bot_im_assistant_parent AFTER UPDATE OF revision ON bot_im_channels
    WHEN OLD.revision != NEW.revision
    BEGIN
      UPDATE bot_im_assistants SET active=0 WHERE channel_id=NEW.id AND active=1;
      DELETE FROM bot_im_assistant_drafts WHERE channel_id=NEW.id;
      UPDATE bot_im_channels SET selected_id=NULL,assistant_after=CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id=NEW.id;
    END`;
});
