import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const remoteOutboxMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE bot_remote_directory (
    peer_id TEXT NOT NULL, authority TEXT NOT NULL, publication_id TEXT NOT NULL,
    bot_id TEXT NOT NULL, label TEXT NOT NULL,
    PRIMARY KEY (peer_id, authority, publication_id)
  )`;
  yield* sql`CREATE TABLE bot_remote_outbox (
    command_id TEXT NOT NULL UNIQUE, request_id TEXT NOT NULL UNIQUE, digest TEXT NOT NULL,
    peer_id TEXT NOT NULL, authority TEXT NOT NULL, source_bot_id TEXT NOT NULL,
    source_label TEXT NOT NULL, publication_id TEXT NOT NULL, target_bot_id TEXT NOT NULL,
    target_label TEXT NOT NULL, operation TEXT NOT NULL, text TEXT NOT NULL, acceptance TEXT,
    queue_if_offline INTEGER NOT NULL, attempted INTEGER NOT NULL DEFAULT 0, missing INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, state TEXT NOT NULL,
    thread_id TEXT, reply TEXT
  )`;
  yield* sql`CREATE INDEX bot_remote_outbox_pending ON bot_remote_outbox(state)`;
});
