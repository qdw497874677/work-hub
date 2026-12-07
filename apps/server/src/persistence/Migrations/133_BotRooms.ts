import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE bot_groups (id TEXT PRIMARY KEY, command_id TEXT NOT NULL UNIQUE, data TEXT NOT NULL)`;
  yield* sql`CREATE TABLE bot_rooms (id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES bot_groups(id), command_id TEXT NOT NULL UNIQUE, data TEXT NOT NULL)`;
  yield* sql`CREATE TABLE bot_room_members (room_id TEXT NOT NULL REFERENCES bot_rooms(id), bot_id TEXT NOT NULL, generation TEXT NOT NULL, thread_id TEXT NOT NULL UNIQUE, active INTEGER NOT NULL, PRIMARY KEY(room_id, bot_id, generation))`;
  yield* sql`CREATE UNIQUE INDEX bot_room_active_member ON bot_room_members(room_id, bot_id) WHERE active = 1`;
  yield* sql`CREATE TABLE bot_room_roots (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES bot_rooms(id), status TEXT NOT NULL, reason TEXT, max_rounds INTEGER NOT NULL, max_replies INTEGER NOT NULL, replies INTEGER NOT NULL DEFAULT 0)`;
  yield* sql`CREATE TABLE bot_room_posts (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES bot_rooms(id), root_id TEXT NOT NULL REFERENCES bot_room_roots(id), command_id TEXT UNIQUE, data TEXT NOT NULL, seq INTEGER NOT NULL)`;
  yield* sql`CREATE INDEX bot_room_posts_room ON bot_room_posts(room_id, seq)`;
  yield* sql`CREATE TABLE bot_room_deliveries (id TEXT PRIMARY KEY, root_id TEXT NOT NULL REFERENCES bot_room_roots(id), post_id TEXT NOT NULL REFERENCES bot_room_posts(id), bot_id TEXT NOT NULL, generation TEXT NOT NULL, thread_id TEXT NOT NULL, message_id TEXT NOT NULL, command_id TEXT NOT NULL UNIQUE, run_id TEXT, state TEXT NOT NULL, depth INTEGER NOT NULL, sender_bot_id TEXT, UNIQUE(root_id, sender_bot_id, bot_id))`;
  yield* sql`CREATE INDEX bot_room_deliveries_thread ON bot_room_deliveries(thread_id, state)`;
});
