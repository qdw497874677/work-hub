import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { remoteRoomMigration } from "./BotRemoteRoomSchema.ts";
import { remoteHandoffMigration } from "./BotRemoteHandoffSchema.ts";

export const remoteOriginMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bot_remote_outbox ADD COLUMN origin_json TEXT`;
});

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* remoteOriginMigration;
  yield* remoteRoomMigration;
  yield* remoteHandoffMigration;
  yield* sql`CREATE TRIGGER bot_remote_consent_revoked AFTER UPDATE OF active ON bot_remote_publications
    WHEN NEW.active = 0 AND OLD.active = 1 BEGIN
      UPDATE bot_remote_inbox SET state = 'revoked' WHERE publication_id = OLD.id AND state = 'consented';
    END`;
});
