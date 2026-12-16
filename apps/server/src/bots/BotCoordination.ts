import {
  BotError,
  type BotCoordinateInput,
  type BotCoordination,
  type BotCoordinationLookup,
  type BotId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { BotProfiles } from "./BotProfiles.ts";

// The surrounding query supplies the thread as `t`.
export const liveOrdinaryThread = (sql: SqlClient.SqlClient) => sql`
  t.deleted_at IS NULL AND t.archived_at IS NULL
  AND json_extract(t.payload_json, '$.linkOrigin') IS NULL
  AND COALESCE(json_extract(t.payload_json, '$.handoff.state'), '') NOT IN ('departing', 'departed')
  AND t.project_id NOT LIKE 'bot-home:%'
  AND EXISTS (SELECT 1 FROM projection_projects project WHERE project.project_id = t.project_id AND project.deleted_at IS NULL)
  AND NOT EXISTS (
    WITH RECURSIVE ancestors(thread_id) AS (
      SELECT t.thread_id
      UNION
      SELECT json_extract(parent.payload_json, '$.lineage.parentThreadId')
      FROM ancestors a JOIN orchestration_v2_projection_threads parent ON parent.thread_id = a.thread_id
      WHERE json_extract(parent.payload_json, '$.lineage.parentThreadId') IS NOT NULL
        AND (json_extract(parent.payload_json, '$.lineage.relationshipToParent') = 'subagent'
          OR json_extract(parent.payload_json, '$.lineage.sideChat') = 1)
    )
    SELECT 1 FROM ancestors a
    WHERE EXISTS (SELECT 1 FROM bot_chats c WHERE c.thread_id = a.thread_id)
       OR EXISTS (SELECT 1 FROM bot_room_members m WHERE m.thread_id = a.thread_id)
       OR EXISTS (SELECT 1 FROM bot_work_workers w WHERE w.thread_id = a.thread_id)
  )
`;

export const makeBotCoordination = Effect.fn("BotCoordination.make")(function* (
  profiles: BotProfiles["Service"],
) {
  const sql = yield* SqlClient.SqlClient;
  const unavailable = new BotError({
    reason: "unavailable",
    detail: "Bot coordination is unavailable.",
  });
  const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError(() => unavailable));
  const requireThread = Effect.fn("BotCoordination.requireThread")(function* (
    threadId: BotCoordinationLookup["threadId"],
  ) {
    const [thread] = yield* database(sql<{ readonly projectId: string }>`
        SELECT t.project_id AS "projectId" FROM orchestration_v2_projection_threads t
        WHERE t.thread_id = ${threadId} AND ${liveOrdinaryThread(sql)}
      `);
    if (thread === undefined)
      return yield* new BotError({
        reason: "not-found",
        detail: "No live ordinary thread was found.",
      });
    return thread;
  });
  const read = Effect.fn("BotCoordination.read")(function* (input: BotCoordinationLookup) {
    yield* profiles.requireEnabled;
    const thread = yield* requireThread(input.threadId);
    const [row] = yield* database(sql<BotCoordination>`
        SELECT thread_id AS "threadId", bot_id AS "botId", revision
        FROM bot_thread_coordination WHERE thread_id = ${input.threadId}
      `);
    const eligible = yield* database(sql<{ readonly id: BotId }>`
      SELECT p.id FROM bot_profiles p
      JOIN bot_project_grants g ON g.bot_id = p.id AND g.project_id = ${thread.projectId}
      WHERE p.deleted_at IS NULL AND p.archived_at IS NULL AND p.paused = 0
      ORDER BY p.created_at, p.id
    `);
    return {
      ...(row ?? { threadId: input.threadId, botId: null, revision: 0 }),
      eligibleBotIds: eligible.map((bot) => bot.id),
    };
  });
  const assign = Effect.fn("BotCoordination.assign")(function* (input: BotCoordinateInput) {
    return yield* profiles.withAdmission(
      Effect.gen(function* () {
        yield* profiles.requireEnabled;
        const thread = yield* requireThread(input.threadId);
        if (input.botId !== null) {
          yield* profiles.requireActive(input.botId);
          const [grant] = yield* database(
            sql`SELECT 1 FROM bot_project_grants WHERE bot_id = ${input.botId} AND project_id = ${thread.projectId}`,
          );
          if (grant === undefined)
            return yield* new BotError({
              reason: "forbidden",
              detail: "The Bot has no grant for this project.",
            });
        }
        const [row] =
          input.expectedRevision === 0
            ? yield* database(sql<BotCoordination>`
            INSERT INTO bot_thread_coordination (thread_id, bot_id, revision)
            VALUES (${input.threadId}, ${input.botId}, 1)
            ON CONFLICT(thread_id) DO NOTHING
            RETURNING thread_id AS "threadId", bot_id AS "botId", revision
          `)
            : yield* database(sql<BotCoordination>`
            UPDATE bot_thread_coordination SET bot_id = ${input.botId}, revision = revision + 1
            WHERE thread_id = ${input.threadId} AND revision = ${input.expectedRevision}
            RETURNING thread_id AS "threadId", bot_id AS "botId", revision
          `);
        if (row !== undefined) return row;
        return yield* new BotError({
          reason: "conflict",
          detail: "The coordination changed. Read the latest version before saving.",
        });
      }),
    );
  });
  return { read, assign };
});
