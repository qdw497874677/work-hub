import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { memoryDraftMigration } from "./BotMemoryDraftSchema.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bot_schedule_bindings ADD COLUMN missed_run_policy TEXT`;
  yield* sql`ALTER TABLE bot_schedule_bindings ADD COLUMN action TEXT`;
  yield* sql`DROP TRIGGER bot_work_schedule_task_changed`;
  yield* sql`DROP TRIGGER bot_work_schedule_binding_changed`;
  yield* sql`DROP TRIGGER bot_work_schedule_binding_removed`;
  yield* sql`DROP TRIGGER bot_work_schedule_bot_disabled`;
  yield* sql`DROP TRIGGER bot_work_schedule_grant_removed`;
  yield* sql`DROP TRIGGER bot_work_schedule_grant_changed`;
  yield* sql`DROP TRIGGER bot_work_schedule_work_changed`;
  yield* sql`DROP TRIGGER bot_work_schedule_project_disabled`;
  yield* sql`CREATE TEMP TABLE bot_work_schedule_old_sequence (seq INTEGER NOT NULL)`;
  yield* sql`INSERT INTO bot_work_schedule_old_sequence SELECT seq FROM sqlite_sequence WHERE name = 'bot_work_schedule_events'`;
  yield* sql`CREATE TABLE bot_work_schedule_events_next (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL REFERENCES scheduled_tasks(task_id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL,
    work_id TEXT,
    project_id TEXT NOT NULL,
    proof_run_id TEXT,
    proof_revision TEXT,
    thread_id TEXT NOT NULL,
    result_thread_id TEXT,
    state TEXT NOT NULL CHECK(state IN ('waiting_owner', 'pending', 'running', 'completed', 'failed')),
    invalidated INTEGER NOT NULL DEFAULT 0,
    started_at TEXT,
    slot_at TEXT,
    expires_at INTEGER,
    decision TEXT CHECK(decision IS NULL OR decision IN ('run_missed', 'skip_missed')),
    CHECK((slot_at IS NULL AND work_id IS NOT NULL AND proof_run_id IS NOT NULL AND proof_revision IS NOT NULL AND expires_at IS NULL)
      OR (slot_at IS NOT NULL AND work_id IS NULL AND proof_run_id IS NULL AND proof_revision IS NULL AND expires_at IS NOT NULL)),
    UNIQUE(task_id, work_id, proof_run_id, proof_revision),
    UNIQUE(task_id, slot_at)
  )`;
  yield* sql`INSERT INTO bot_work_schedule_events_next
    (id, task_id, bot_id, work_id, project_id, proof_run_id, proof_revision, thread_id, result_thread_id, state, invalidated, started_at)
    SELECT id, task_id, bot_id, work_id, project_id, proof_run_id, proof_revision, thread_id, result_thread_id, state, invalidated, started_at
    FROM bot_work_schedule_events`;
  yield* sql`DROP TABLE bot_work_schedule_events`;
  yield* sql`ALTER TABLE bot_work_schedule_events_next RENAME TO bot_work_schedule_events`;
  yield* sql`UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE((SELECT seq FROM bot_work_schedule_old_sequence), 0)) WHERE name = 'bot_work_schedule_events'`;
  yield* sql`INSERT INTO sqlite_sequence (name, seq) SELECT 'bot_work_schedule_events', seq FROM bot_work_schedule_old_sequence
    WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'bot_work_schedule_events')`;
  yield* sql`DROP TABLE bot_work_schedule_old_sequence`;
  yield* sql`CREATE INDEX bot_work_schedule_events_queue ON bot_work_schedule_events(state, id)`;
  yield* sql`CREATE INDEX bot_work_schedule_events_bot_queue ON bot_work_schedule_events(bot_id, state)`;
  yield* sql`CREATE INDEX bot_work_schedule_events_work_queue ON bot_work_schedule_events(work_id, state)`;
  yield* sql`CREATE INDEX bot_work_schedule_events_proof ON bot_work_schedule_events(work_id, bot_id, proof_run_id, proof_revision)`;
  yield* sql`CREATE INDEX bot_work_schedule_events_valid ON bot_work_schedule_events(id)
    WHERE invalidated = 0 AND state IN ('waiting_owner', 'pending', 'running', 'completed')`;

  yield* sql`CREATE TRIGGER bot_work_schedule_release_invalidated AFTER UPDATE OF state, invalidated ON bot_work_schedule_events
    WHEN OLD.state = 'running' AND NEW.state = 'failed' AND NEW.invalidated = 1 AND OLD.started_at IS NOT NULL
    BEGIN
      UPDATE scheduled_tasks SET last_run_status = 'failed', last_run_error = 'Work event was invalidated.'
      WHERE task_id = OLD.task_id AND last_run_status = 'running' AND last_run_at = OLD.started_at;
    END`;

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
        state = CASE WHEN state IN ('waiting_owner', 'pending', 'running') THEN 'failed' ELSE state END
      WHERE task_id = OLD.task_id AND invalidated = 0 AND state IN ('waiting_owner', 'pending', 'running', 'completed');
    END`;
  yield* sql`CREATE TRIGGER bot_work_schedule_binding_changed AFTER UPDATE ON bot_schedule_bindings
    WHEN OLD.bot_id IS NOT NEW.bot_id OR OLD.target_type IS NOT NEW.target_type
      OR OLD.target_thread_id IS NOT NEW.target_thread_id OR OLD.result_thread_id IS NOT NEW.result_thread_id
      OR OLD.missed_run_policy IS NOT NEW.missed_run_policy OR OLD.action IS NOT NEW.action
    BEGIN
      UPDATE bot_work_schedule_events SET invalidated = 1,
        state = CASE WHEN state IN ('waiting_owner', 'pending', 'running') THEN 'failed' ELSE state END
      WHERE task_id = OLD.task_id AND invalidated = 0 AND state IN ('waiting_owner', 'pending', 'running', 'completed');
    END`;
  yield* sql`CREATE TRIGGER bot_work_schedule_binding_removed AFTER DELETE ON bot_schedule_bindings
    BEGIN
      UPDATE bot_work_schedule_events SET invalidated = 1,
        state = CASE WHEN state IN ('waiting_owner', 'pending', 'running') THEN 'failed' ELSE state END
      WHERE task_id = OLD.task_id AND invalidated = 0 AND state IN ('waiting_owner', 'pending', 'running', 'completed');
    END`;
  yield* sql`CREATE TRIGGER bot_work_schedule_bot_disabled AFTER UPDATE OF paused, archived_at, deleted_at ON bot_profiles
    WHEN NEW.paused != 0 OR NEW.archived_at IS NOT NULL OR NEW.deleted_at IS NOT NULL
    BEGIN
      UPDATE bot_work_schedule_events SET invalidated = 1,
        state = CASE WHEN state IN ('waiting_owner', 'pending', 'running') THEN 'failed' ELSE state END
      WHERE bot_id = OLD.id AND invalidated = 0 AND state IN ('waiting_owner', 'pending', 'running', 'completed');
    END`;
  yield* sql`CREATE TRIGGER bot_work_schedule_grant_removed AFTER DELETE ON bot_project_grants
    BEGIN
      UPDATE bot_work_schedule_events SET invalidated = 1,
        state = CASE WHEN state IN ('waiting_owner', 'pending', 'running') THEN 'failed' ELSE state END
      WHERE bot_id = OLD.bot_id AND project_id = OLD.project_id AND invalidated = 0
        AND state IN ('waiting_owner', 'pending', 'running', 'completed');
    END`;
  yield* sql`CREATE TRIGGER bot_work_schedule_grant_changed AFTER UPDATE OF mode ON bot_project_grants
    WHEN OLD.mode IS NOT NEW.mode
    BEGIN
      UPDATE bot_work_schedule_events SET invalidated = 1,
        state = CASE WHEN state IN ('waiting_owner', 'pending', 'running') THEN 'failed' ELSE state END
      WHERE bot_id = OLD.bot_id AND project_id = OLD.project_id AND invalidated = 0
        AND state IN ('waiting_owner', 'pending', 'running', 'completed');
    END`;
  yield* sql`CREATE TRIGGER bot_work_schedule_work_changed AFTER UPDATE OF data ON bot_work
    WHEN OLD.data IS NOT NEW.data
    BEGIN
      UPDATE bot_work_schedule_events SET invalidated = 1,
        state = CASE WHEN state IN ('waiting_owner', 'pending', 'running') THEN 'failed' ELSE state END
      WHERE work_id = OLD.id AND invalidated = 0 AND state IN ('waiting_owner', 'pending', 'running', 'completed');
    END`;
  yield* sql`CREATE TRIGGER bot_work_schedule_project_disabled AFTER UPDATE OF archived_at, deleted_at ON projection_projects
    WHEN NEW.archived_at IS NOT NULL OR NEW.deleted_at IS NOT NULL
    BEGIN
      UPDATE bot_work_schedule_events SET invalidated = 1,
        state = CASE WHEN state IN ('waiting_owner', 'pending', 'running') THEN 'failed' ELSE state END
      WHERE project_id = OLD.project_id AND invalidated = 0 AND state IN ('waiting_owner', 'pending', 'running', 'completed');
    END`;
  yield* sql`CREATE TRIGGER bot_work_schedule_home_thread_disabled AFTER UPDATE OF archived_at, deleted_at, project_id ON orchestration_v2_projection_threads
    WHEN NEW.archived_at IS NOT NULL OR NEW.deleted_at IS NOT NULL OR OLD.project_id IS NOT NEW.project_id
    BEGIN
      UPDATE bot_work_schedule_events SET invalidated = 1,
        state = CASE WHEN state IN ('waiting_owner', 'pending', 'running') THEN 'failed' ELSE state END
      WHERE slot_at IS NOT NULL AND thread_id = OLD.thread_id AND invalidated = 0
        AND state IN ('waiting_owner', 'pending', 'running', 'completed');
    END`;
  yield* sql`CREATE TRIGGER bot_work_schedule_home_chat_removed AFTER DELETE ON bot_chats
    BEGIN
      UPDATE bot_work_schedule_events SET invalidated = 1,
        state = CASE WHEN state IN ('waiting_owner', 'pending', 'running') THEN 'failed' ELSE state END
      WHERE slot_at IS NOT NULL AND thread_id = OLD.thread_id AND bot_id = OLD.bot_id AND invalidated = 0
        AND state IN ('waiting_owner', 'pending', 'running', 'completed');
    END`;
  yield* sql`CREATE TRIGGER bot_work_schedule_home_chat_changed AFTER UPDATE OF bot_id, thread_id ON bot_chats
    WHEN OLD.bot_id IS NOT NEW.bot_id OR OLD.thread_id IS NOT NEW.thread_id
    BEGIN
      UPDATE bot_work_schedule_events SET invalidated = 1,
        state = CASE WHEN state IN ('waiting_owner', 'pending', 'running') THEN 'failed' ELSE state END
      WHERE slot_at IS NOT NULL AND thread_id = OLD.thread_id AND bot_id = OLD.bot_id AND invalidated = 0
        AND state IN ('waiting_owner', 'pending', 'running', 'completed');
    END`;
  yield* memoryDraftMigration;
});
