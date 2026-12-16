import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const inboxFilesMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bot_remote_inbox ADD COLUMN file_base64 TEXT`;
  yield* sql`ALTER TABLE bot_remote_inbox ADD COLUMN file_deadline INTEGER`;
  yield* sql`CREATE INDEX bot_remote_incoming_deadline ON bot_remote_inbox(file_deadline) WHERE state = 'transferring'`;
  yield* sql`CREATE TRIGGER bot_remote_file_unpublished AFTER UPDATE OF active ON bot_remote_publications
    WHEN NEW.active = 0 AND OLD.active = 1 BEGIN
    UPDATE bot_remote_inbox SET state = 'revoked', file_base64 = NULL WHERE publication_id = OLD.id AND state = 'transferring';
  END`;
  yield* sql`CREATE TRIGGER bot_remote_drop_incoming_file AFTER UPDATE OF state ON bot_remote_inbox
    WHEN NEW.file_base64 IS NOT NULL AND NEW.state NOT IN ('transferring', 'running') BEGIN
    UPDATE bot_remote_inbox SET file_base64 = NULL WHERE authority = NEW.authority AND request_id = NEW.request_id;
  END`;
});

export const outboxFilesMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bot_remote_outbox ADD COLUMN file_json TEXT`;
  yield* sql`ALTER TABLE bot_remote_outbox ADD COLUMN file_base64 TEXT`;
  yield* sql`ALTER TABLE bot_remote_outbox ADD COLUMN upload_id TEXT`;
  yield* sql`ALTER TABLE bot_remote_outbox ADD COLUMN file_deadline INTEGER`;
  yield* sql`CREATE TRIGGER bot_remote_drop_outgoing_file AFTER UPDATE OF state ON bot_remote_outbox
    WHEN NEW.file_base64 IS NOT NULL AND NEW.state NOT IN ('queued', 'uncertain', 'pending', 'transferring') BEGIN
    UPDATE bot_remote_outbox SET file_base64 = NULL WHERE request_id = NEW.request_id;
  END`;
});

export default Effect.gen(function* () {
  yield* inboxFilesMigration;
  yield* outboxFilesMigration;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TRIGGER bot_remote_file_source_paused AFTER UPDATE OF paused, archived_at, deleted_at ON bot_profiles
    WHEN NEW.paused != 0 OR NEW.archived_at IS NOT NULL OR NEW.deleted_at IS NOT NULL BEGIN
    UPDATE bot_remote_outbox SET state = CASE WHEN attempted = 0 THEN 'stopped' ELSE 'stopping' END
      WHERE source_bot_id = OLD.id AND file_json IS NOT NULL AND state IN ('queued','uncertain','pending','transferring');
  END`;
});
