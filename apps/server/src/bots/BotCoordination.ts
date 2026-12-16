import {
  BotError,
  type BotCoordinateInput,
  type BotCoordination,
  type BotCoordinationLookup,
  type BotId,
  type ProjectId,
  type ThreadId,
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

export const reserveRemoteHandoff = Effect.fn("BotCoordination.reserveRemoteHandoff")(function* (
  sql: SqlClient.SqlClient,
  requestId: string,
  threadId: ThreadId,
  expectedRevision: number,
  expectedProjectId: ProjectId,
) {
  const [eligible] = yield* sql<{ bot_id: BotId }>`
    SELECT c.bot_id FROM bot_thread_coordination c
    JOIN orchestration_v2_projection_threads t ON t.thread_id = c.thread_id
    JOIN bot_profiles p ON p.id = c.bot_id
    JOIN bot_project_grants g ON g.bot_id = p.id AND g.project_id = t.project_id
    JOIN bot_remote_outbox o ON o.request_id = ${requestId} AND o.source_bot_id = c.bot_id
    WHERE c.thread_id = ${threadId} AND c.revision = ${expectedRevision} AND t.project_id = ${expectedProjectId}
      AND o.operation = 'handoff' AND o.state = 'queued'
      AND p.deleted_at IS NULL AND p.archived_at IS NULL AND p.paused = 0
      AND ${liveOrdinaryThread(sql)}
      AND NOT EXISTS (
        SELECT 1 FROM bot_remote_handoff_offers h JOIN bot_remote_outbox other ON other.request_id = h.request_id
        WHERE h.thread_id = c.thread_id AND h.revision = c.revision
          AND other.state IN ('queued', 'uncertain', 'pending', 'transferring', 'running', 'revoked-running', 'consented')
      )
  `;
  if (!eligible)
    return yield* new BotError({
      reason: "conflict",
      detail: "The coordination is no longer eligible for handoff.",
    });
  yield* sql`INSERT INTO bot_remote_handoff_offers (request_id, thread_id, bot_id, revision, project_id)
    VALUES (${requestId}, ${threadId}, ${eligible.bot_id}, ${expectedRevision}, ${expectedProjectId})`;
});

export const canSendRemoteHandoff = Effect.fn("BotCoordination.canSendRemoteHandoff")(function* (
  sql: SqlClient.SqlClient,
  requestId: string,
) {
  const [eligible] = yield* sql`SELECT 1 FROM bot_remote_handoff_offers h
    JOIN bot_remote_outbox o ON o.request_id = h.request_id AND o.source_bot_id = h.bot_id
    JOIN bot_thread_coordination c ON c.thread_id = h.thread_id AND c.bot_id = h.bot_id AND c.revision = h.revision
    JOIN orchestration_v2_projection_threads t ON t.thread_id = h.thread_id AND t.project_id = h.project_id
    JOIN bot_profiles p ON p.id = h.bot_id
    JOIN bot_project_grants g ON g.bot_id = p.id AND g.project_id = h.project_id
    WHERE h.request_id = ${requestId} AND o.operation = 'handoff' AND o.state IN ('queued', 'uncertain', 'pending')
      AND p.deleted_at IS NULL AND p.archived_at IS NULL AND p.paused = 0
      AND ${liveOrdinaryThread(sql)}`;
  return eligible !== undefined;
});

export const finishRemoteHandoff = Effect.fn("BotCoordination.finishRemoteHandoff")(function* (
  sql: SqlClient.SqlClient,
  requestId: string,
) {
  const [offer] = yield* sql<{
    thread_id: string;
    bot_id: BotId;
    revision: number;
    project_id: ProjectId;
    peer_id: string;
    target_bot_id: BotId;
    target_label: string;
    publication_id: string;
  }>`SELECT h.thread_id, h.bot_id, h.revision, h.project_id, o.peer_id, o.target_bot_id, o.target_label, o.publication_id
    FROM bot_remote_handoff_offers h JOIN bot_remote_outbox o ON o.request_id = h.request_id
    WHERE h.request_id = ${requestId} AND o.operation = 'handoff' AND o.state = 'consented'
      AND o.source_bot_id = h.bot_id`;
  if (!offer) return false;
  const [changed] = yield* sql<{
    revision: number;
  }>`UPDATE bot_thread_coordination SET bot_id = NULL, revision = revision + 1
    WHERE thread_id = ${offer.thread_id} AND bot_id = ${offer.bot_id} AND revision = ${offer.revision}
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads t
        JOIN bot_profiles p ON p.id = ${offer.bot_id}
        JOIN bot_project_grants g ON g.bot_id = p.id AND g.project_id = t.project_id
        WHERE t.thread_id = ${offer.thread_id} AND t.project_id = ${offer.project_id} AND p.deleted_at IS NULL AND p.archived_at IS NULL
          AND p.paused = 0 AND ${liveOrdinaryThread(sql)}
      ) RETURNING revision`;
  if (!changed) return false;
  yield* sql`INSERT INTO bot_remote_handoff_coordination
    (thread_id, revision, request_id, peer_id, bot_id, label, publication_id)
    VALUES (${offer.thread_id}, ${changed.revision}, ${requestId}, ${offer.peer_id}, ${offer.target_bot_id}, ${offer.target_label}, ${offer.publication_id})`;
  return true;
});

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
    const [remote] = yield* database(sql<{
      peerId: string;
      botId: BotId;
      label: string;
      publicationId: string;
      requestId: string;
    }>`
      SELECT r.peer_id AS "peerId", r.bot_id AS "botId", r.label, r.publication_id AS "publicationId", r.request_id AS "requestId"
      FROM bot_remote_handoff_coordination r JOIN bot_thread_coordination c ON c.thread_id = r.thread_id AND c.revision = r.revision
      WHERE r.thread_id = ${input.threadId} AND c.bot_id IS NULL
    `);
    return {
      ...(row ?? { threadId: input.threadId, botId: null, revision: 0 }),
      eligibleBotIds: eligible.map((bot) => bot.id),
      ...(remote ? { remote } : {}),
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
