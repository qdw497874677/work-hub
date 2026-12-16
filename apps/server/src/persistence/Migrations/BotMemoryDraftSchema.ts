import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const memoryDraftMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE bot_memory_drafts (
    receipt TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES scheduled_tasks(task_id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    evidence TEXT NOT NULL,
    text TEXT NOT NULL,
    revision TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending', 'saving', 'saved', 'discarded')),
    invalidated INTEGER NOT NULL DEFAULT 0
  )`;
  yield* sql`CREATE INDEX bot_memory_drafts_pending ON bot_memory_drafts(state, expires_at)`;
  yield* sql`CREATE UNIQUE INDEX bot_memory_drafts_active_evidence ON bot_memory_drafts(bot_id, evidence)
    WHERE state IN ('pending', 'saving') AND invalidated = 0`;
  yield* sql`CREATE TABLE bot_memory_draft_occurrences (
    task_id TEXT NOT NULL,
    occurrence_id TEXT NOT NULL,
    PRIMARY KEY (task_id, occurrence_id)
  )`;
  yield* sql`CREATE TRIGGER bot_memory_draft_task_changed AFTER UPDATE ON scheduled_tasks
    WHEN OLD.enabled IS NOT NEW.enabled OR OLD.schedule_json IS NOT NEW.schedule_json
      OR OLD.title IS NOT NEW.title OR OLD.prompt IS NOT NEW.prompt
      OR OLD.project_id IS NOT NEW.project_id OR OLD.thread_id IS NOT NEW.thread_id
      OR OLD.thread_mode IS NOT NEW.thread_mode OR OLD.workspace_strategy_json IS NOT NEW.workspace_strategy_json
      OR OLD.model_selection_json IS NOT NEW.model_selection_json OR OLD.runtime_mode IS NOT NEW.runtime_mode
      OR OLD.interaction_mode IS NOT NEW.interaction_mode
    BEGIN UPDATE bot_memory_drafts SET invalidated = 1 WHERE task_id = OLD.task_id AND state IN ('pending', 'saving'); END`;
  yield* sql`CREATE TRIGGER bot_memory_draft_binding_changed AFTER UPDATE ON bot_schedule_bindings
    WHEN OLD.bot_id IS NOT NEW.bot_id OR OLD.target_type IS NOT NEW.target_type
      OR OLD.target_thread_id IS NOT NEW.target_thread_id OR OLD.result_thread_id IS NOT NEW.result_thread_id
      OR OLD.missed_run_policy IS NOT NEW.missed_run_policy OR OLD.action IS NOT NEW.action
    BEGIN UPDATE bot_memory_drafts SET invalidated = 1 WHERE task_id = OLD.task_id AND state IN ('pending', 'saving'); END`;
  yield* sql`CREATE TRIGGER bot_memory_draft_binding_removed AFTER DELETE ON bot_schedule_bindings
    BEGIN UPDATE bot_memory_drafts SET invalidated = 1 WHERE task_id = OLD.task_id AND state IN ('pending', 'saving'); END`;
  yield* sql`CREATE TRIGGER bot_memory_draft_bot_disabled AFTER UPDATE OF paused, archived_at, deleted_at ON bot_profiles
    WHEN NEW.paused != 0 OR NEW.archived_at IS NOT NULL OR NEW.deleted_at IS NOT NULL
    BEGIN UPDATE bot_memory_drafts SET invalidated = 1 WHERE bot_id = OLD.id AND state IN ('pending', 'saving'); END`;
  yield* sql`CREATE TRIGGER bot_memory_draft_grant_removed AFTER DELETE ON bot_project_grants
    BEGIN UPDATE bot_memory_drafts SET invalidated = 1 WHERE bot_id = OLD.bot_id AND state IN ('pending', 'saving'); END`;
  yield* sql`CREATE TRIGGER bot_memory_draft_grant_changed AFTER UPDATE OF mode ON bot_project_grants
    WHEN OLD.mode IS NOT NEW.mode
    BEGIN UPDATE bot_memory_drafts SET invalidated = 1 WHERE bot_id = OLD.bot_id AND state IN ('pending', 'saving'); END`;
});
