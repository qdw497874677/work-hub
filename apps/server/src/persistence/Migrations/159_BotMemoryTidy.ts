import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { tidyChangeMigration } from "../../bots/BotTidyChanges.ts";
import { tidySourceMigration } from "../../bots/BotTidySources.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* tidySourceMigration;
  yield* sql`CREATE TABLE bot_tidy_plans (
    bot_id TEXT PRIMARY KEY REFERENCES bot_profiles(id),
    revision INTEGER NOT NULL, plan_json TEXT, session_id TEXT, next_at TEXT,
    since_ms INTEGER, cursor INTEGER NOT NULL DEFAULT 0, memory_revision TEXT
  )`;
  yield* sql`CREATE INDEX bot_tidy_due ON bot_tidy_plans(next_at) WHERE next_at IS NOT NULL`;
  yield* sql`CREATE TABLE bot_tidy_batches (
    id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bot_profiles(id),
    mode TEXT NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL,
    status TEXT NOT NULL, more INTEGER NOT NULL DEFAULT 0, count INTEGER NOT NULL DEFAULT 0
  )`;
  yield* sql`CREATE INDEX bot_tidy_batch_by_bot ON bot_tidy_batches(bot_id)`;
  yield* sql`CREATE UNIQUE INDEX bot_tidy_one_running ON bot_tidy_batches(bot_id) WHERE status = 'running'`;
  yield* sql`CREATE TABLE bot_tidy_requests (
    bot_id TEXT NOT NULL, command_id TEXT NOT NULL, batch_id TEXT NOT NULL REFERENCES bot_tidy_batches(id),
    PRIMARY KEY(bot_id, command_id)
  )`;
  yield* tidyChangeMigration;
  yield* sql`CREATE TRIGGER bot_tidy_disabled AFTER UPDATE OF paused, archived_at, deleted_at ON bot_profiles
    WHEN NEW.paused != 0 OR NEW.archived_at IS NOT NULL OR NEW.deleted_at IS NOT NULL BEGIN
      UPDATE bot_tidy_plans SET revision = revision + 1, session_id = NULL, next_at = NULL
        WHERE bot_id = OLD.id AND session_id IS NOT NULL;
    END`;
  yield* sql`CREATE TRIGGER bot_tidy_session_revoked AFTER UPDATE OF revoked_at, scopes ON auth_sessions
    WHEN NEW.revoked_at IS NOT NULL OR NEW.scopes IS NOT OLD.scopes BEGIN
      UPDATE bot_tidy_plans SET revision = revision + 1, session_id = NULL, next_at = NULL
        WHERE session_id = OLD.session_id;
    END`;
  yield* sql`CREATE TRIGGER bot_tidy_consent_revoked AFTER UPDATE OF session_id ON bot_tidy_plans
    WHEN OLD.session_id IS NOT NULL AND NEW.session_id IS NULL BEGIN
      UPDATE bot_tidy_changes SET status = 'stale' WHERE bot_id = OLD.bot_id AND status = 'pending';
    END`;
});
