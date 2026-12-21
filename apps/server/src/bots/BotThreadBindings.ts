import { BotError, type BotThreadBinding, type BotThreadBindingsInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { liveOrdinaryThread } from "./BotCoordination.ts";

export const readBotThreadBindings = Effect.fn("BotThreadBindings.read")(function* ({
  threadIds,
}: BotThreadBindingsInput) {
  if (threadIds.length === 0) return [];
  const sql = yield* SqlClient.SqlClient;

  // Only follow native nested chats; a linked or forked ordinary Thread is not owned by a Bot.
  return yield* sql<{
    readonly botId: BotThreadBinding["botId"];
    readonly threadId: BotThreadBinding["threadId"];
    readonly role: "coordinator" | "worker" | null;
  }>`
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
    SELECT c.bot_id AS "botId", a.requested_thread_id AS "threadId", NULL AS role
    FROM ancestors a JOIN bot_chats c ON c.thread_id = a.thread_id
    UNION
    SELECT r.bot_id, a.requested_thread_id, NULL
    FROM ancestors a JOIN bot_room_members r ON r.thread_id = a.thread_id
    UNION
    SELECT w.bot_id, a.requested_thread_id, 'worker'
    FROM ancestors a JOIN bot_work_workers worker ON worker.thread_id = a.thread_id
    JOIN bot_work w ON w.id = worker.work_id
    UNION
    SELECT c.bot_id, t.thread_id, 'coordinator'
    FROM bot_thread_coordination c
    JOIN orchestration_v2_projection_threads t ON t.thread_id = c.thread_id
    JOIN bot_profiles p ON p.id = c.bot_id AND p.deleted_at IS NULL AND p.archived_at IS NULL AND p.paused = 0
    JOIN bot_project_grants g ON g.bot_id = c.bot_id AND g.project_id = t.project_id
    WHERE t.thread_id IN ${sql.in(threadIds)} AND ${liveOrdinaryThread(sql)}
  `.pipe(
    Effect.map((rows) =>
      rows.map(({ botId, threadId, role }) =>
        role === null ? { botId, threadId } : { botId, threadId, role },
      ),
    ),
    Effect.tapError((error) => Effect.logDebug("Bot ownership lookup failed", error._tag)),
    Effect.mapError(
      () => new BotError({ reason: "unavailable", detail: "Bot ownership is unavailable." }),
    ),
  );
});
