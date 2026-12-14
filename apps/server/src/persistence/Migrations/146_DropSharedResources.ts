import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE IF EXISTS shared_resource_project_grants`;
  yield* sql`DROP TABLE IF EXISTS shared_resource_list_grants`;
  yield* sql`DROP TABLE IF EXISTS shared_resource_projects`;
  yield* sql`DROP TABLE IF EXISTS shared_resource_lists`;
  yield* sql`DROP TABLE IF EXISTS shared_resource_versions`;
  yield* sql`DROP TABLE IF EXISTS shared_resource_assets`;
  yield* sql`DROP TABLE IF EXISTS shared_resource_authority_revision`;
});
