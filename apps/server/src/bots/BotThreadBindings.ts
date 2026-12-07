import { BotError, type BotThreadBinding, type BotThreadBindingsInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const readBotThreadBindings = Effect.fn("BotThreadBindings.read")(function* ({
  threadIds,
}: BotThreadBindingsInput) {
  if (threadIds.length === 0) return [];
  const sql = yield* SqlClient.SqlClient;

  // Only follow native nested chats; a linked or forked ordinary Thread is not owned by a Bot.
  return yield* sql<BotThreadBinding>`
    WITH RECURSIVE ancestors(requested_thread_id, thread_id) AS (
      SELECT thread_id, thread_id
      FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL AND thread_id IN ${sql.in(threadIds)}
      UNION
      SELECT a.requested_thread_id, json_extract(t.payload_json, '$.lineage.parentThreadId')
      FROM ancestors a
      JOIN orchestration_v2_projection_threads t ON t.thread_id = a.thread_id
      WHERE json_extract(t.payload_json, '$.lineage.parentThreadId') IS NOT NULL
        AND (json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
          OR json_extract(t.payload_json, '$.lineage.sideChat') = 1)
    )
    SELECT c.bot_id AS "botId", a.requested_thread_id AS "threadId"
    FROM ancestors a JOIN bot_chats c ON c.thread_id = a.thread_id
    UNION
    SELECT r.bot_id, a.requested_thread_id
    FROM ancestors a JOIN bot_room_members r ON r.thread_id = a.thread_id
    UNION
    SELECT w.bot_id, a.requested_thread_id
    FROM ancestors a JOIN bot_work_workers worker ON worker.thread_id = a.thread_id
    JOIN bot_work w ON w.id = worker.work_id
  `.pipe(
    Effect.mapError(
      () => new BotError({ reason: "unavailable", detail: "Bot ownership is unavailable." }),
    ),
  );
});
