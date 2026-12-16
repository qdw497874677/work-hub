import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE bot_work_schedule_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL REFERENCES scheduled_tasks(task_id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL,
    work_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    proof_run_id TEXT NOT NULL,
    proof_revision TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    result_thread_id TEXT,
    state TEXT NOT NULL CHECK(state IN ('pending', 'running', 'completed', 'failed')),
    invalidated INTEGER NOT NULL DEFAULT 0,
    started_at TEXT,
    UNIQUE(task_id, work_id, proof_run_id, proof_revision)
  )`;
  yield* sql`CREATE INDEX bot_work_schedule_events_queue ON bot_work_schedule_events(state, id)`;
  yield* sql`CREATE INDEX bot_work_schedule_events_bot_queue ON bot_work_schedule_events(bot_id, state)`;
  yield* sql`CREATE INDEX bot_work_schedule_events_work_queue ON bot_work_schedule_events(work_id, state)`;
  yield* sql`CREATE INDEX bot_work_schedule_events_proof ON bot_work_schedule_events(work_id, bot_id, proof_run_id, proof_revision)`;
  yield* sql`CREATE INDEX bot_work_schedule_events_valid ON bot_work_schedule_events(id)
    WHERE invalidated = 0 AND state IN ('pending', 'running', 'completed')`;

  yield* sql`CREATE TRIGGER bot_work_schedule_task_changed AFTER UPDATE OF
    enabled, schedule_json, prompt, project_id, thread_id, thread_mode, workspace_strategy_json,
    model_selection_json, runtime_mode, interaction_mode ON scheduled_tasks
    WHEN OLD.enabled IS NOT NEW.enabled OR OLD.schedule_json IS NOT NEW.schedule_json
      OR OLD.prompt IS NOT NEW.prompt OR OLD.project_id IS NOT NEW.project_id
      OR OLD.thread_id IS NOT NEW.thread_id OR OLD.thread_mode IS NOT NEW.thread_mode OR OLD.workspace_strategy_json IS NOT NEW.workspace_strategy_json
      OR OLD.model_selection_json IS NOT NEW.model_selection_json OR OLD.runtime_mode IS NOT NEW.runtime_mode
      OR OLD.interaction_mode IS NOT NEW.interaction_mode
    BEGIN
      UPDATE bot_work_schedule_events SET invalidated = 1,
        state = CASE WHEN state IN ('pending', 'running') THEN 'failed' ELSE state END
      WHERE task_id = OLD.task_id AND invalidated = 0 AND state IN ('pending', 'running', 'completed');
    END`;
  yield* sql`CREATE TRIGGER bot_work_schedule_binding_changed AFTER UPDATE ON bot_schedule_bindings
    WHEN OLD.bot_id IS NOT NEW.bot_id OR OLD.target_type IS NOT NEW.target_type
      OR OLD.target_thread_id IS NOT NEW.target_thread_id OR OLD.result_thread_id IS NOT NEW.result_thread_id
    BEGIN
      UPDATE bot_work_schedule_events SET invalidated = 1,
        state = CASE WHEN state IN ('pending', 'running') THEN 'failed' ELSE state END
      WHERE task_id = OLD.task_id AND invalidated = 0 AND state IN ('pending', 'running', 'completed');
    END`;
  yield* sql`CREATE TRIGGER bot_work_schedule_binding_removed AFTER DELETE ON bot_schedule_bindings
    BEGIN
      UPDATE bot_work_schedule_events SET invalidated = 1,
        state = CASE WHEN state IN ('pending', 'running') THEN 'failed' ELSE state END
      WHERE task_id = OLD.task_id AND invalidated = 0 AND state IN ('pending', 'running', 'completed');
    END`;
  yield* sql`CREATE TRIGGER bot_work_schedule_bot_disabled AFTER UPDATE OF paused, archived_at, deleted_at ON bot_profiles
    WHEN NEW.paused != 0 OR NEW.archived_at IS NOT NULL OR NEW.deleted_at IS NOT NULL
    BEGIN
      UPDATE bot_work_schedule_events SET invalidated = 1,
        state = CASE WHEN state IN ('pending', 'running') THEN 'failed' ELSE state END
      WHERE bot_id = OLD.id AND invalidated = 0 AND state IN ('pending', 'running', 'completed');
    END`;
  yield* sql`CREATE TRIGGER bot_work_schedule_grant_removed AFTER DELETE ON bot_project_grants
    BEGIN
      UPDATE bot_work_schedule_events SET invalidated = 1,
        state = CASE WHEN state IN ('pending', 'running') THEN 'failed' ELSE state END
      WHERE bot_id = OLD.bot_id AND project_id = OLD.project_id AND invalidated = 0
        AND state IN ('pending', 'running', 'completed');
    END`;
  yield* sql`CREATE TRIGGER bot_work_schedule_grant_changed AFTER UPDATE OF mode ON bot_project_grants
    WHEN OLD.mode IS NOT NEW.mode
    BEGIN
      UPDATE bot_work_schedule_events SET invalidated = 1,
        state = CASE WHEN state IN ('pending', 'running') THEN 'failed' ELSE state END
      WHERE bot_id = OLD.bot_id AND project_id = OLD.project_id AND invalidated = 0
        AND state IN ('pending', 'running', 'completed');
    END`;
  yield* sql`CREATE TRIGGER bot_work_schedule_work_changed AFTER UPDATE OF data ON bot_work
    WHEN OLD.data IS NOT NEW.data
    BEGIN
      UPDATE bot_work_schedule_events SET invalidated = 1,
        state = CASE WHEN state IN ('pending', 'running') THEN 'failed' ELSE state END
      WHERE work_id = OLD.id AND invalidated = 0 AND state IN ('pending', 'running', 'completed');
    END`;
  yield* sql`CREATE TRIGGER bot_work_schedule_project_disabled AFTER UPDATE OF archived_at, deleted_at ON projection_projects
    WHEN NEW.archived_at IS NOT NULL OR NEW.deleted_at IS NOT NULL
    BEGIN
      UPDATE bot_work_schedule_events SET invalidated = 1,
        state = CASE WHEN state IN ('pending', 'running') THEN 'failed' ELSE state END
      WHERE project_id = OLD.project_id AND invalidated = 0 AND state IN ('pending', 'running', 'completed');
    END`;
});
