import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE bot_profiles (
      id TEXT PRIMARY KEY,
      command_id TEXT NOT NULL UNIQUE,
      handle TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      avatar TEXT NOT NULL,
      purpose TEXT NOT NULL,
      model_selection_json TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      paused INTEGER NOT NULL DEFAULT 0,
      home_thread_id TEXT,
      created_at TEXT NOT NULL,
      deleted_at TEXT
    )
  `;
  yield* sql`
    CREATE TABLE bot_chats (
      thread_id TEXT PRIMARY KEY,
      command_id TEXT NOT NULL UNIQUE,
      bot_id TEXT NOT NULL REFERENCES bot_profiles(id),
      kind TEXT NOT NULL CHECK(kind IN ('home', 'chat')),
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX bot_chats_by_bot ON bot_chats(bot_id, created_at)`;
  yield* sql`
    CREATE TABLE bot_project_grants (
      bot_id TEXT NOT NULL REFERENCES bot_profiles(id),
      project_id TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('worktree', 'direct')),
      PRIMARY KEY (bot_id, project_id)
    )
  `;
});
