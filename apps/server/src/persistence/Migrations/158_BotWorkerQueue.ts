import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const queuedActionsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bot_action_store ADD COLUMN queued_work_id TEXT`;
  yield* sql`ALTER TABLE bot_action_store ADD COLUMN queued_root_id TEXT`;
  yield* sql`CREATE INDEX bot_action_waiting ON bot_action_store(queued_work_id)
    WHERE queued_work_id IS NOT NULL AND completed_at IS NULL`;
});

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* queuedActionsMigration;

  // A queued action has no Worker. Reservation transfers recovery to the Worker atomically.
  yield* sql`CREATE TRIGGER bot_queue_reserved AFTER INSERT ON bot_work_workers BEGIN
    UPDATE bot_action_store SET completed_at = unixepoch() * 1000
      WHERE queued_work_id = NEW.work_id AND completed_at IS NULL
        AND (receipt = NEW.command_id OR receipt || ':dispatch' = NEW.command_id);
  END`;
  yield* sql`CREATE TRIGGER bot_queue_stale BEFORE INSERT ON bot_work_workers
    WHEN EXISTS (SELECT 1 FROM bot_action_store WHERE queued_work_id IS NOT NULL
      AND receipt IN (NEW.command_id, substr(NEW.command_id, 1, length(NEW.command_id) - 9))
      AND (receipt = NEW.command_id OR receipt || ':dispatch' = NEW.command_id)
      AND (completed_at IS NOT NULL OR queued_work_id <> NEW.work_id))
    BEGIN SELECT RAISE(ABORT, 'Queued action is no longer active.'); END`;
  yield* sql`CREATE TRIGGER bot_queue_closed AFTER UPDATE OF data ON bot_work
    WHEN json_extract(NEW.data, '$.status') IN ('cancelled','done')
    BEGIN
      UPDATE bot_action_store SET completed_at = unixepoch() * 1000
      WHERE queued_work_id = OLD.id AND completed_at IS NULL;
    END`;
  // Revocation is irreversible for a waiting request, even if access returns before the next slot.
  yield* sql`CREATE TRIGGER bot_queue_profile_changed AFTER UPDATE OF
      paused, deleted_at, archived_at, runtime_mode, model_selection_json, policy_json ON bot_profiles
    WHEN NEW.paused = 1 OR NEW.deleted_at IS NOT NULL OR NEW.archived_at IS NOT NULL
      OR OLD.runtime_mode IS NOT NEW.runtime_mode OR OLD.model_selection_json IS NOT NEW.model_selection_json
      OR json_extract(OLD.policy_json, '$.workerModel') IS NOT json_extract(NEW.policy_json, '$.workerModel')
    BEGIN
      UPDATE bot_action_store SET completed_at = unixepoch() * 1000
      WHERE queued_work_id IN (SELECT id FROM bot_work WHERE bot_id = OLD.id) AND completed_at IS NULL;
    END`;
  yield* sql`CREATE TRIGGER bot_queue_grant_removed AFTER DELETE ON bot_project_grants BEGIN
    UPDATE bot_action_store SET completed_at = unixepoch() * 1000 WHERE completed_at IS NULL
      AND queued_work_id IN (SELECT id FROM bot_work WHERE bot_id = OLD.bot_id AND project_id = OLD.project_id);
  END`;
  yield* sql`CREATE TRIGGER bot_queue_grant_changed AFTER UPDATE OF mode ON bot_project_grants
    WHEN OLD.mode = 'direct' AND NEW.mode <> 'direct' BEGIN
      UPDATE bot_action_store SET completed_at = unixepoch() * 1000 WHERE completed_at IS NULL
        AND queued_work_id IN (SELECT id FROM bot_work WHERE bot_id = OLD.bot_id AND project_id = OLD.project_id);
    END`;
  yield* sql`CREATE TRIGGER bot_queue_project_disabled AFTER UPDATE OF archived_at, deleted_at ON projection_projects
    WHEN NEW.archived_at IS NOT NULL OR NEW.deleted_at IS NOT NULL BEGIN
      UPDATE bot_action_store SET completed_at = unixepoch() * 1000 WHERE completed_at IS NULL
        AND queued_work_id IN (SELECT id FROM bot_work WHERE project_id = OLD.project_id);
    END`;
  yield* sql`CREATE TRIGGER bot_queue_room_stopped AFTER UPDATE OF status ON bot_room_roots
    WHEN NEW.status <> 'active' BEGIN
      UPDATE bot_action_store SET completed_at = unixepoch() * 1000
        WHERE queued_root_id = OLD.id AND completed_at IS NULL;
    END`;
  yield* sql`CREATE TRIGGER bot_queue_member_removed AFTER UPDATE OF active ON bot_room_members
    WHEN NEW.active = 0 BEGIN
      UPDATE bot_action_store SET completed_at = unixepoch() * 1000
        WHERE thread_id = OLD.thread_id AND queued_work_id IS NOT NULL AND completed_at IS NULL;
    END`;
});
