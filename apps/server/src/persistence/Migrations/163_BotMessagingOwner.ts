import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import alerts from "./BotMessagingAlerts.ts";
import assistants from "./BotMessagingAssistants.ts";

// Both native admission and the final provider call must check the same routing decision.
export const dispatchable = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE VIEW bot_im_dispatchable AS
    SELECT i.id, COALESCE(a.bot_id,c.bot_id) AS bot_id, a.role, r.expires_at AS grant_expires
    FROM bot_im_inbox i JOIN bot_im_channels c ON i.channel_id=c.id
    JOIN bot_profiles b ON b.id=c.bot_id
    LEFT JOIN bot_im_active_assistants a ON a.id=i.assistant_id AND a.channel_id=c.id AND a.thread_id=i.thread_id
    LEFT JOIN bot_im_allowed r ON r.id=i.route_id AND r.channel_id=c.id AND r.thread_id=i.thread_id
      AND r.chat_id=i.chat_id AND r.sender_id=i.sender_id
    WHERE c.enabled=1 AND c.removed=0 AND c.revision=i.revision
      AND b.paused=0 AND b.deleted_at IS NULL AND b.archived_at IS NULL
      AND i.state='running' AND i.stopped=0 AND (
        (i.route_id IS NULL AND c.human=0 AND c.sender_id=i.sender_id AND c.chat_id=i.chat_id AND (
          (i.assistant_id IS NULL AND c.thread_id=i.thread_id AND (i.media_json IS NULL OR c.media=1))
          OR (a.id IS NOT NULL AND i.media_json IS NULL)))
        OR (r.id IS NOT NULL AND i.media_json IS NULL AND i.assistant_id IS NULL))`;
});

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bot_im_channels ADD COLUMN human INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE bot_im_channels ADD COLUMN owner_revision INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE bot_im_channels ADD COLUMN owner_after INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE bot_im_channels ADD COLUMN device_request TEXT`;
  yield* sql`ALTER TABLE bot_im_channels ADD COLUMN device_until INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE TABLE bot_im_entries (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, revision INTEGER NOT NULL, kind TEXT NOT NULL,
    text TEXT NOT NULL, created_at INTEGER NOT NULL, command_id TEXT UNIQUE
  )`;
  yield* sql`CREATE INDEX bot_im_entries_recent ON bot_im_entries(channel_id,revision,created_at)`;
  yield* sql`ALTER TABLE bot_im_outbox ADD COLUMN manual INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE TRIGGER bot_im_owner_reset AFTER UPDATE OF revision ON bot_im_channels
    WHEN NEW.revision!=OLD.revision BEGIN
      UPDATE bot_im_channels SET human=0,owner_revision=owner_revision+1,device_request=NULL,
        device_until=0 WHERE id=NEW.id;
      DELETE FROM bot_im_entries WHERE channel_id=NEW.id AND NEW.removed=1;
    END`;
  yield* sql`CREATE TRIGGER bot_im_handoff AFTER UPDATE OF human ON bot_im_channels
    WHEN NEW.human!=OLD.human BEGIN
      UPDATE bot_im_inbox SET stopped=1,state=CASE WHEN state='received' THEN 'expired' ELSE state END
        WHERE channel_id=NEW.id AND route_id IS NULL AND state IN ('received','running');
      UPDATE bot_im_inbox SET review='expired',text=''
        WHERE channel_id=NEW.id AND route_id IS NULL AND review='pending';
      UPDATE bot_im_outbox SET state='expired',text=''
        WHERE channel_id=NEW.id AND route_id IS NULL AND state IN ('received','sending','failed','uncertain');
    END`;
  yield* assistants;
  yield* alerts;
  yield* dispatchable;
  yield* sql`CREATE VIEW bot_im_sendable AS
    SELECT o.id FROM bot_im_outbox o JOIN bot_im_channels c ON c.id=o.channel_id
    LEFT JOIN bot_im_inbox i ON i.id=o.inbox_id AND i.channel_id=c.id AND i.revision=c.revision
    WHERE c.enabled=1 AND c.removed=0 AND c.revision=o.revision AND (
      (o.route_id IS NULL AND c.chat_id=o.chat_id AND (
        (o.manual=1 AND c.human=1 AND EXISTS (
          SELECT 1 FROM bot_im_entries e WHERE e.id=o.inbox_id AND e.kind='reply'
            AND e.channel_id=c.id AND e.revision=c.revision))
        OR (o.alert=1 AND c.human=0 AND EXISTS (SELECT 1 FROM bot_im_alertable WHERE channel_id=c.id))
        OR (o.alert=0 AND o.manual=0 AND c.human=0 AND i.route_id IS NULL AND i.sender_id=c.sender_id
          AND i.chat_id=c.chat_id AND (i.assistant_id IS NULL OR EXISTS (
            SELECT 1 FROM bot_im_active_assistants a WHERE a.channel_id=c.id AND a.id=i.assistant_id)))))
      OR (o.manual=0 AND o.alert=0 AND i.route_id=o.route_id AND i.chat_id=o.chat_id
        AND EXISTS (SELECT 1 FROM bot_im_allowed r WHERE r.id=o.route_id AND r.channel_id=c.id
          AND r.chat_id=o.chat_id AND r.sender_id=i.sender_id)))`;
});
