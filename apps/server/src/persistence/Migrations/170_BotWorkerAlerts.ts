import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TRIGGER bot_im_alert_worker`;
  for (const [name, table] of [
    ["bot_im_alert_worker", "bot_work_workers"],
    ["bot_im_alert_instruction", "bot_worker_instructions"],
  ] as const) {
    yield* sql`CREATE TRIGGER ${sql(name)} AFTER UPDATE OF state ON ${sql(table)}
      WHEN OLD.state != NEW.state AND NEW.state='failed' AND EXISTS (
        SELECT 1 FROM bot_worker_current WHERE thread_id=NEW.thread_id
          AND message_id=NEW.message_id AND invalidated=0
      ) BEGIN
        UPDATE bot_im_alerts SET failure_pending=failure_pending+1,
          pending_at=CAST(unixepoch('subsec') * 1000 AS INTEGER)
        WHERE failure=1 AND channel_id IN (
          SELECT c.id FROM bot_im_channels c JOIN bot_im_alertable a ON a.channel_id=c.id
          JOIN bot_work w ON w.bot_id=c.bot_id WHERE w.id=NEW.work_id
        );
      END`;
  }
});
