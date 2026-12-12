import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE shared_resource_assets (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('skill', 'instruction')))`;
  yield* sql`CREATE TABLE shared_resource_versions (asset_id TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(asset_id, version))`;
  yield* sql`CREATE TABLE shared_resource_lists (id TEXT PRIMARY KEY, name TEXT NOT NULL, revision INTEGER NOT NULL, pins TEXT NOT NULL)`;
  yield* sql`CREATE TABLE shared_resource_projects (environment_id TEXT NOT NULL, project_id TEXT NOT NULL, revision INTEGER NOT NULL, list_id TEXT, pins TEXT NOT NULL, PRIMARY KEY(environment_id, project_id))`;
  yield* sql`CREATE TABLE shared_resource_project_grants (session_id TEXT NOT NULL, environment_id TEXT NOT NULL, project_id TEXT NOT NULL, PRIMARY KEY(session_id, environment_id, project_id))`;
  yield* sql`CREATE TABLE shared_resource_list_grants (session_id TEXT NOT NULL, list_id TEXT NOT NULL, PRIMARY KEY(session_id, list_id))`;
});
