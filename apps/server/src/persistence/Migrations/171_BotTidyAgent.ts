import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A quick switch away and back cannot silently restore consent to send private messages.
  yield* sql`CREATE TRIGGER bot_tidy_follow_provider AFTER UPDATE OF model_selection_json ON bot_profiles
    WHEN OLD.model_selection_json IS NOT NEW.model_selection_json BEGIN
      UPDATE bot_tidy_plans SET revision = revision + 1, session_id = NULL, next_at = NULL
      WHERE bot_id = NEW.id AND session_id IS NOT NULL AND json_extract(plan_json, '$.kind') = 'bot'
        AND json_extract(plan_json, '$.selection.instanceId') IS NOT json_extract(NEW.model_selection_json, '$.instanceId');
    END`;
});
