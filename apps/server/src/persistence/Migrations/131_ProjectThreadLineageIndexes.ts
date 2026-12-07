import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_threads_project_lineage_page_idx
    ON orchestration_v2_projection_threads(project_id, thread_id)
    WHERE deleted_at IS NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_threads_project_lineage_parent_idx
    ON orchestration_v2_projection_threads(project_id,
      CASE WHEN json_valid(payload_json) THEN
        CASE WHEN json_extract(payload_json, '$.forkedFrom.type') = 'run'
          THEN json_extract(payload_json, '$.forkedFrom.threadId')
          ELSE json_extract(payload_json, '$.lineage.parentThreadId') END
      END, thread_id)
    WHERE deleted_at IS NULL
  `;
});
