import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { remoteInboxMigration } from "./BotRemoteInboxSchema.ts";
import { remoteOutboxMigration } from "./BotRemoteOutboxSchema.ts";

export default Effect.gen(function* () {
  yield* remoteInboxMigration;
  yield* remoteOutboxMigration;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TRIGGER bot_remote_source_paused AFTER UPDATE OF paused, archived_at, deleted_at ON bot_profiles
    WHEN NEW.paused != 0 OR NEW.archived_at IS NOT NULL OR NEW.deleted_at IS NOT NULL BEGIN
    UPDATE bot_remote_outbox SET state = CASE WHEN attempted = 0 THEN 'stopped' ELSE 'uncertain' END
      WHERE source_bot_id = OLD.id AND state = 'queued';
  END`;
});
