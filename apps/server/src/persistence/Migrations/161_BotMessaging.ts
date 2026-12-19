import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE bot_im_channels (
    id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, platform TEXT NOT NULL, app_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL, sender_id TEXT NOT NULL, chat_id TEXT NOT NULL,
    verified_at INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
    revision INTEGER NOT NULL DEFAULT 1, model_json TEXT, thread_id TEXT,
    removed INTEGER NOT NULL DEFAULT 0, accept_after INTEGER NOT NULL DEFAULT 0
  )`;
  yield* sql`CREATE UNIQUE INDEX bot_im_bound ON bot_im_channels(platform, app_id) WHERE removed = 0`;
  yield* sql`CREATE TABLE bot_im_secrets (id TEXT PRIMARY KEY)`;
  yield* sql`CREATE TABLE bot_im_inbox (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, revision INTEGER NOT NULL,
    platform TEXT NOT NULL, app_id TEXT NOT NULL, event_id TEXT NOT NULL,
    chat_id TEXT NOT NULL, sender_id TEXT NOT NULL, received_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, state TEXT NOT NULL, text TEXT NOT NULL,
    thread_id TEXT, message_id TEXT UNIQUE, run_id TEXT, claimed INTEGER NOT NULL DEFAULT 0,
    stopped INTEGER NOT NULL DEFAULT 0, result TEXT, due_at INTEGER NOT NULL DEFAULT 0,
    UNIQUE (platform, app_id, event_id)
  )`;
  yield* sql`CREATE INDEX bot_im_inbox_state ON bot_im_inbox(state,received_at)`;
  yield* sql`CREATE INDEX bot_im_history ON bot_im_inbox(thread_id,received_at)`;
  yield* sql`CREATE INDEX bot_im_received ON bot_im_inbox(channel_id,received_at)`;
  yield* sql`CREATE TABLE bot_im_outbox (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, revision INTEGER NOT NULL, inbox_id TEXT NOT NULL,
    chat_id TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL,
    state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
  )`;
  yield* sql`CREATE INDEX bot_im_outgoing ON bot_im_outbox(channel_id,created_at)`;
  yield* sql`CREATE INDEX bot_im_delivery ON bot_im_outbox(state,created_at)`;
  yield* sql`CREATE TRIGGER bot_im_revoked AFTER UPDATE OF revision ON bot_im_channels
    WHEN OLD.revision != NEW.revision
    BEGIN
      UPDATE bot_im_channels SET accept_after = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id = NEW.id;
      UPDATE bot_im_inbox SET stopped = 1, state = CASE WHEN state = 'received' THEN 'expired' ELSE state END
        WHERE channel_id = NEW.id AND state IN ('received','running');
      UPDATE bot_im_outbox SET state = 'expired', text = '' WHERE channel_id = NEW.id
        AND state IN ('received','failed','uncertain');
    END`;
  yield* sql`CREATE TRIGGER bot_im_paused AFTER UPDATE OF paused,archived_at,deleted_at ON bot_profiles
    WHEN NEW.paused = 1 OR NEW.archived_at IS NOT NULL OR NEW.deleted_at IS NOT NULL
    BEGIN UPDATE bot_im_channels SET revision = revision + 1, enabled = 0,
      removed = CASE WHEN NEW.deleted_at IS NOT NULL THEN 1 ELSE removed END
      WHERE bot_id = NEW.id AND removed = 0; END`;
});
