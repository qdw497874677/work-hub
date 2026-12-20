import {
  BotError,
  CommandId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  type BotEmergencyStopInput,
  type BotId,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type * as BotProfiles from "./BotProfiles.ts";
import type { makeBotRooms } from "./BotRooms.ts";

const unavailable = new BotError({
  reason: "unavailable",
  detail: "Bot stop storage is unavailable.",
});
const snapshotSchema = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      runId: Schema.NullOr(RunId),
      messageId: Schema.optionalKey(Schema.NullOr(MessageId)),
    }),
  ),
);
const commandKeySchema = Schema.fromJsonString(Schema.Tuple([CommandId, ThreadId, RunId]));
const isBotError = Schema.is(BotError);

export const makeBotEmergencyStop = Effect.fn("BotEmergencyStop.make")(function* ({
  profiles,
  expireWaitingLocked,
  stopRemoteLocked,
}: {
  readonly stopRemoteLocked: (botId: BotId) => Effect.Effect<void, BotError>;
  readonly profiles: Pick<
    BotProfiles.BotProfiles["Service"],
    "withAdmission" | "updateLocked" | "requireEnabled" | "getBot"
  >;
  readonly expireWaitingLocked: Effect.Success<
    ReturnType<typeof makeBotRooms>
  >["expireWaitingLocked"];
}) {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const digest = yield* Digest.Digest;
  const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError(() => unavailable));

  const stop = Effect.fn("BotEmergencyStop.stop")(function* (input: BotEmergencyStopInput) {
    const targets = yield* profiles.withAdmission(
      Effect.gen(function* () {
        yield* profiles.requireEnabled;
        if ((yield* profiles.getBot(input.botId)) === null) {
          return yield* new BotError({ reason: "not-found", detail: "Bot was not found." });
        }
        const [prior] = yield* database(sql<{ bot_id: BotId; targets: string }>`
          SELECT bot_id, targets FROM bot_stop_snapshots WHERE command_id = ${input.commandId}
        `);
        if (prior !== undefined) {
          if (prior.bot_id !== input.botId)
            return yield* new BotError({
              reason: "conflict",
              detail: "Stop command is already bound to another Bot.",
            });
          if (prior.targets === "null") {
            return yield* new BotError({
              reason: "unavailable",
              detail:
                "The previous stop request did not complete its snapshot. Send a new stop request to retry.",
            });
          }
          const snapshot = yield* database(Schema.decodeEffect(snapshotSchema)(prior.targets));
          const matches = yield* database(sql<{
            threadId: ThreadId;
            messageId: MessageId;
            runId: RunId;
            count: number;
          }>`
            SELECT json_extract(target.value, '$.threadId') AS "threadId",
              json_extract(target.value, '$.messageId') AS "messageId",
              MIN(r.run_id) AS "runId", COUNT(DISTINCT r.run_id) AS count
            FROM json_each(${prior.targets}) target
            JOIN orchestration_v2_projection_runs r
              ON r.thread_id = json_extract(target.value, '$.threadId')
              AND json_extract(r.payload_json, '$.userMessageId') = json_extract(target.value, '$.messageId')
            WHERE json_extract(target.value, '$.runId') IS NULL
              AND json_extract(target.value, '$.messageId') IS NOT NULL
            GROUP BY 1, 2
          `);
          const resolved = snapshot.map((target) => {
            if (target.runId !== null || target.messageId == null) return target;
            const match = matches.find(
              (row) => row.threadId === target.threadId && row.messageId === target.messageId,
            );
            return match?.count === 1 ? { ...target, runId: match.runId } : target;
          });
          if (resolved.some((target, index) => target.runId !== snapshot[index]?.runId)) {
            const encoded = yield* database(Schema.encodeEffect(snapshotSchema)(resolved));
            yield* database(
              sql`UPDATE bot_stop_snapshots SET targets = ${encoded} WHERE command_id = ${input.commandId}`,
            );
          }
          return resolved;
        }

        // Reserve the command atomically with the pause to prevent a failed inspection from
        // pausing a later resume on retry. An incomplete snapshot fails closed.
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* profiles.updateLocked({ botId: input.botId, paused: true });
              yield* stopRemoteLocked(input.botId);
              yield* sql`INSERT INTO bot_stop_snapshots (command_id, bot_id, targets) VALUES (${input.commandId}, ${input.botId}, 'null')`;
            }),
          )
          .pipe(Effect.mapError((error) => (isBotError(error) ? error : unavailable)));
        // Capture reservations before expiring waiting deliveries, but expire them even if inspection fails.
        const inspected = yield* database(sql<{
          threadId: ThreadId;
          runId: RunId | null;
          messageId: MessageId | null;
        }>`
          WITH RECURSIVE owned(thread_id) AS (
            SELECT thread_id FROM bot_chats WHERE bot_id = ${input.botId}
            UNION SELECT i.thread_id FROM bot_im_inbox i JOIN bot_im_channels c ON c.id = i.channel_id
              WHERE c.bot_id = ${input.botId} AND i.state = 'running'
            UNION SELECT l.thread_id FROM bot_im_local_turns l JOIN bot_im_channels c ON c.id = l.channel_id
              WHERE c.bot_id = ${input.botId}
            UNION SELECT thread_id FROM bot_room_members WHERE bot_id = ${input.botId}
            UNION SELECT w.thread_id FROM bot_work_workers w JOIN bot_work b ON b.id = w.work_id WHERE b.bot_id = ${input.botId}
            UNION SELECT t.thread_id FROM orchestration_v2_projection_threads t JOIN owned p
              ON json_extract(t.payload_json, '$.lineage.parentThreadId') = p.thread_id
              WHERE (json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                OR json_extract(t.payload_json, '$.lineage.sideChat') = 1)
                AND json_extract(t.payload_json, '$.linkOrigin') IS NULL
          ), reservations(thread_id, message_id) AS (
            SELECT w.thread_id, w.message_id FROM bot_work_workers w JOIN bot_work b ON b.id = w.work_id
              WHERE b.bot_id = ${input.botId} AND NOT (w.state = 'failed' AND w.run_id IS NULL)
            UNION SELECT i.thread_id, i.message_id FROM bot_worker_instructions i
              JOIN bot_work b ON b.id = i.work_id WHERE b.bot_id = ${input.botId}
            UNION SELECT thread_id, message_id FROM bot_room_deliveries
              WHERE bot_id = ${input.botId} AND state IN ('waiting', 'sent')
            UNION SELECT i.thread_id,i.message_id FROM bot_im_inbox i JOIN bot_im_channels c ON c.id = i.channel_id
              WHERE c.bot_id = ${input.botId} AND i.state = 'running'
          )
          SELECT r.thread_id AS "threadId", r.run_id AS "runId", NULL AS "messageId"
            FROM orchestration_v2_projection_runs r JOIN owned o ON o.thread_id = r.thread_id
            WHERE r.status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
          UNION
          SELECT p.thread_id, NULL, p.message_id FROM reservations p WHERE NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = p.thread_id
              AND json_extract(r.payload_json, '$.userMessageId') = p.message_id
          )
          ORDER BY 1, 2, 3
        `).pipe(Effect.result);
        yield* expireWaitingLocked(input.botId);
        if (inspected._tag === "Failure") return yield* inspected.failure;
        const snapshot = inspected.success;
        const encoded = yield* database(Schema.encodeEffect(snapshotSchema)(snapshot));
        yield* database(
          sql`UPDATE bot_stop_snapshots SET targets = ${encoded} WHERE command_id = ${input.commandId}`,
        );
        return snapshot;
      }).pipe(Effect.uninterruptible),
    );

    const runs = yield* Effect.forEach(targets, (target) =>
      Effect.gen(function* () {
        const { threadId, runId } = target;
        if (runId === null) return { threadId, runId, status: "unresolved" as const };
        const [row] = yield* database(sql<{ project_id: string; status: string }>`
        SELECT t.project_id, r.status FROM orchestration_v2_projection_runs r
        JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
        WHERE r.run_id = ${runId} AND r.thread_id = ${threadId}
      `).pipe(Effect.orElseSucceed(() => []));
        if (row === undefined) return { threadId, runId, status: "failed" as const };
        if (!["preparing", "queued", "starting", "running", "waiting"].includes(row.status))
          return { threadId, runId, status: "terminal" as const };
        const key = yield* Schema.encodeEffect(commandKeySchema)([
          input.commandId,
          threadId,
          runId,
        ]).pipe(
          Effect.flatMap((encoded) =>
            digest.digest(Digest.sha256, new TextEncoder().encode(encoded)),
          ),
          Effect.result,
        );
        if (key._tag === "Failure") return { threadId, runId, status: "failed" as const };
        const result = yield* threads
          .interruptThread({
            projectId: ProjectId.make(row.project_id),
            threadId,
            runId,
            commandId: CommandId.make(`bot-stop:${Hex.encode(key.success)}`),
          })
          .pipe(Effect.result);
        return {
          threadId,
          runId,
          status:
            result._tag === "Failure"
              ? ("failed" as const)
              : result.success.type === "already_terminal"
                ? ("terminal" as const)
                : ("requested" as const),
        };
      }),
    );
    return { botId: input.botId, runs };
  });
  return stop;
});
