import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const remoteHandoffMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE bot_remote_handoff_offers (
    request_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, bot_id TEXT NOT NULL, revision INTEGER NOT NULL,
    project_id TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX bot_remote_handoff_thread ON bot_remote_handoff_offers(thread_id, revision)`;
  yield* sql`CREATE TABLE bot_remote_handoff_coordination (
    thread_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, request_id TEXT NOT NULL UNIQUE,
    peer_id TEXT NOT NULL, bot_id TEXT NOT NULL, label TEXT NOT NULL, publication_id TEXT NOT NULL
  )`;
  yield* sql`CREATE TRIGGER bot_remote_handoff_coordination_changed AFTER UPDATE OF revision ON bot_thread_coordination
    WHEN NEW.revision != OLD.revision BEGIN
    DELETE FROM bot_remote_handoff_coordination WHERE thread_id = OLD.thread_id;
    UPDATE bot_remote_outbox SET state = CASE WHEN attempted = 0 THEN 'stopped' ELSE 'stopping' END
      WHERE request_id IN (SELECT request_id FROM bot_remote_handoff_offers WHERE thread_id = OLD.thread_id)
      AND state IN ('queued', 'uncertain', 'pending', 'transferring', 'running', 'revoked-running');
  END`;
  yield* sql`CREATE TRIGGER bot_remote_handoff_grant_removed AFTER DELETE ON bot_project_grants BEGIN
    UPDATE bot_remote_outbox SET state = CASE WHEN attempted = 0 THEN 'stopped' ELSE 'stopping' END
      WHERE request_id IN (
        SELECT h.request_id FROM bot_remote_handoff_offers h
        WHERE h.bot_id = OLD.bot_id AND h.project_id = OLD.project_id
      ) AND state IN ('queued', 'uncertain', 'pending', 'transferring', 'running', 'revoked-running');
  END`;
  yield* sql`CREATE TRIGGER bot_remote_handoff_project_changed AFTER UPDATE OF project_id ON orchestration_v2_projection_threads
    WHEN NEW.project_id IS NOT OLD.project_id BEGIN
    UPDATE bot_remote_outbox SET state = CASE WHEN attempted = 0 THEN 'stopped' ELSE 'stopping' END
      WHERE request_id IN (SELECT request_id FROM bot_remote_handoff_offers
        WHERE thread_id = OLD.thread_id AND project_id = OLD.project_id)
      AND state IN ('queued', 'uncertain', 'pending', 'transferring', 'running', 'revoked-running');
  END`;
  yield* sql`CREATE TRIGGER bot_remote_handoff_profile_inactive AFTER UPDATE OF paused, archived_at, deleted_at ON bot_profiles
    WHEN NEW.paused != 0 OR NEW.archived_at IS NOT NULL OR NEW.deleted_at IS NOT NULL BEGIN
    UPDATE bot_remote_outbox SET state = CASE WHEN attempted = 0 THEN 'stopped' ELSE 'stopping' END
      WHERE request_id IN (SELECT request_id FROM bot_remote_handoff_offers WHERE bot_id = NEW.id)
      AND state IN ('queued', 'uncertain', 'pending', 'transferring', 'running', 'revoked-running');
  END`;
});
