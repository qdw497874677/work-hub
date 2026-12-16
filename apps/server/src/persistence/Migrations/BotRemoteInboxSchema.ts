import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const remoteInboxMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE bot_remote_publications (
    id TEXT PRIMARY KEY, peer_id TEXT NOT NULL, authority TEXT NOT NULL,
    bot_id TEXT NOT NULL, project_id TEXT NOT NULL, label TEXT NOT NULL,
    model_json TEXT NOT NULL, runtime_mode TEXT NOT NULL, grant_mode TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1
  )`;
  yield* sql`CREATE UNIQUE INDEX bot_remote_publication_active ON bot_remote_publications(authority, bot_id, project_id) WHERE active = 1`;
  yield* sql`CREATE TABLE bot_remote_grants (
    id TEXT PRIMARY KEY, publication_id TEXT NOT NULL, authority TEXT NOT NULL,
    peer_id TEXT NOT NULL, source_bot_id TEXT NOT NULL, source_label TEXT NOT NULL,
    operation TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1
  )`;
  yield* sql`CREATE UNIQUE INDEX bot_remote_grant_active ON bot_remote_grants(publication_id, authority, peer_id, source_bot_id, source_label, operation) WHERE active = 1`;
  yield* sql`CREATE TABLE bot_remote_inbox (
    authority TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL, peer_id TEXT NOT NULL,
    publication_id TEXT, payload_json TEXT, target_bot_id TEXT, target_label TEXT, project_id TEXT,
    state TEXT NOT NULL, grant_id TEXT, created_at TEXT NOT NULL,
    dispatch_command TEXT, thread_id TEXT, message_id TEXT, work_id TEXT, stop_requested INTEGER NOT NULL DEFAULT 0,
    dispatch_attempts INTEGER NOT NULL DEFAULT 0,
    reply TEXT, PRIMARY KEY(authority, request_id)
  )`;
  yield* sql`CREATE INDEX bot_remote_inbox_thread ON bot_remote_inbox(thread_id, message_id)`;
  yield* sql`CREATE TRIGGER bot_remote_publication_invalidated AFTER UPDATE OF active ON bot_remote_publications
    WHEN NEW.active = 0 AND OLD.active = 1 BEGIN
    UPDATE bot_remote_grants SET active = 0 WHERE publication_id = OLD.id;
    UPDATE bot_remote_inbox SET state = CASE WHEN state = 'running' THEN 'revoked-running' ELSE 'revoked' END, reply = NULL WHERE publication_id = OLD.id AND state IN ('pending', 'running', 'completed');
  END`;
  yield* sql`CREATE TRIGGER bot_remote_grant_invalidated AFTER UPDATE OF active ON bot_remote_grants
    WHEN NEW.active = 0 AND OLD.active = 1 BEGIN
    UPDATE bot_remote_inbox SET state = CASE WHEN state = 'running' THEN 'revoked-running' ELSE 'revoked' END, reply = NULL WHERE grant_id = OLD.id AND state IN ('pending', 'running', 'completed');
  END`;
  yield* sql`CREATE TRIGGER bot_remote_profile_changed AFTER UPDATE OF model_selection_json, runtime_mode, policy_json, paused, archived_at, deleted_at ON bot_profiles
    WHEN OLD.model_selection_json IS NOT NEW.model_selection_json OR OLD.runtime_mode IS NOT NEW.runtime_mode OR OLD.policy_json IS NOT NEW.policy_json OR NEW.paused != 0 OR NEW.archived_at IS NOT NULL OR NEW.deleted_at IS NOT NULL BEGIN
    UPDATE bot_remote_publications SET active = 0 WHERE bot_id = OLD.id AND active = 1;
  END`;
  yield* sql`CREATE TRIGGER bot_remote_project_grant_changed AFTER UPDATE OF mode ON bot_project_grants
    WHEN OLD.mode IS NOT NEW.mode BEGIN
    UPDATE bot_remote_publications SET active = 0 WHERE bot_id = OLD.bot_id AND project_id = OLD.project_id AND active = 1;
  END`;
  yield* sql`CREATE TRIGGER bot_remote_project_grant_deleted AFTER DELETE ON bot_project_grants BEGIN
    UPDATE bot_remote_publications SET active = 0 WHERE bot_id = OLD.bot_id AND project_id = OLD.project_id AND active = 1;
  END`;
  yield* sql`CREATE TRIGGER bot_remote_project_disabled AFTER UPDATE OF archived_at, deleted_at ON projection_projects
    WHEN NEW.archived_at IS NOT NULL OR NEW.deleted_at IS NOT NULL BEGIN
    UPDATE bot_remote_publications SET active = 0 WHERE project_id = OLD.project_id AND active = 1;
  END`;
});
