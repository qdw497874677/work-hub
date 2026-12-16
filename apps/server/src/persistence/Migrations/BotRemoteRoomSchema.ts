import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const remoteRoomMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE bot_remote_room_links (
    request_id TEXT PRIMARY KEY REFERENCES bot_remote_outbox(request_id),
    room_id TEXT NOT NULL REFERENCES bot_rooms(id),
    root_id TEXT NOT NULL UNIQUE REFERENCES bot_room_roots(id),
    bot_id TEXT NOT NULL, generation TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX bot_remote_room_member ON bot_remote_room_links(room_id, bot_id, generation)`;
  yield* sql`CREATE TRIGGER bot_remote_room_root_closed AFTER UPDATE OF status ON bot_room_roots
    WHEN NEW.status IN ('ended', 'stopped') AND OLD.status IN ('active', 'paused')
    BEGIN
      UPDATE bot_remote_outbox SET state = CASE WHEN attempted = 0 THEN 'stopped' ELSE 'stopping' END
      WHERE request_id IN (SELECT request_id FROM bot_remote_room_links WHERE root_id = NEW.id)
        AND state IN ('queued', 'uncertain', 'pending', 'transferring', 'running', 'revoked-running');
    END`;
  yield* sql`CREATE TRIGGER bot_remote_room_member_removed AFTER UPDATE OF active ON bot_room_members
    WHEN OLD.active = 1 AND NEW.active = 0
    BEGIN
      UPDATE bot_remote_outbox SET state = CASE WHEN attempted = 0 THEN 'stopped' ELSE 'stopping' END
      WHERE request_id IN (SELECT request_id FROM bot_remote_room_links WHERE room_id = OLD.room_id AND bot_id = OLD.bot_id AND generation = OLD.generation)
        AND state IN ('queued', 'uncertain', 'pending', 'transferring', 'running', 'revoked-running');
    END`;
});
