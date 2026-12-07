import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE INDEX bot_room_posts_room_root_seq ON bot_room_posts(room_id, root_id, seq)`;
  yield* sql`CREATE INDEX bot_room_paused ON bot_room_roots(room_id) WHERE status = 'paused'`;
  yield* sql`CREATE INDEX bot_work_owner_answers_pending ON bot_work_owner_answers(delivered) WHERE delivered = 0`;
  yield* sql`CREATE INDEX bot_action_failures ON bot_action_store(created_at DESC) WHERE run_id IS NOT NULL AND error IS NOT NULL`;
  yield* sql`CREATE INDEX bot_action_pending_thread ON bot_action_store(thread_id) WHERE run_id IS NOT NULL AND completed_at IS NULL`;
  yield* sql`CREATE INDEX bot_work_workers_unsettled ON bot_work_workers(state, work_id) WHERE state = 'pending' OR (state = 'completed' AND delivered = 0)`;
});
