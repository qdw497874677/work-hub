import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE bot_schedule_bindings (
      task_id TEXT PRIMARY KEY REFERENCES scheduled_tasks(task_id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL REFERENCES bot_profiles(id),
      target_type TEXT NOT NULL CHECK(target_type IN ('current_home', 'thread')),
      target_thread_id TEXT,
      CHECK((target_type = 'current_home' AND target_thread_id IS NULL) OR
            (target_type = 'thread' AND target_thread_id IS NOT NULL))
    )
  `;
  yield* sql`CREATE INDEX bot_schedule_bindings_by_bot ON bot_schedule_bindings(bot_id)`;
});
