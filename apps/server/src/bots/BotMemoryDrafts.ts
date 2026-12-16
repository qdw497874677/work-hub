// @effect-diagnostics nodeBuiltinImport:off - receipts must be unguessable and unique.
import * as NodeCrypto from "node:crypto";
import {
  BotError,
  BotId,
  CommandId,
  ScheduledTaskId,
  ThreadId,
  type BotOfferDecision,
  type BotOfferResult,
  type BotScheduleReview,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { readBotInspections } from "./BotInspections.ts";
import type { BotProfiles } from "./BotProfiles.ts";

const unavailable = new BotError({
  reason: "unavailable",
  detail: "Memory draft storage is unavailable.",
});
const stale = new BotError({
  reason: "conflict",
  detail: "This memory draft is no longer current.",
});
const isBotError = Schema.is(BotError);
const lifetime = 24 * 60 * 60 * 1_000;

// Called under the same admission lock as the global Bot disable operation.
export const invalidateMemoryDrafts = Effect.fn("BotMemoryDrafts.invalidate")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE bot_memory_drafts SET invalidated = 1 WHERE state IN ('pending', 'saving')`;
});

type Draft = {
  readonly receipt: string;
  readonly task_id: string;
  readonly bot_id: string;
  readonly thread_id: string;
  readonly evidence: string;
  readonly text: string;
  readonly revision: string;
  readonly expires_at: number;
  readonly state: "pending" | "saving" | "saved" | "discarded";
  readonly invalidated: number;
};

export const makeBotMemoryDrafts = Effect.fn("BotMemoryDrafts.make")(function* (
  profiles: Pick<
    BotProfiles["Service"],
    | "requireEnabled"
    | "requireActive"
    | "getLiveChat"
    | "readHome"
    | "rememberLocked"
    | "hasRemembered"
  >,
) {
  const sql = yield* SqlClient.SqlClient;
  const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError((error) => (isBotError(error) ? error : unavailable)));

  const binding = Effect.fn("BotMemoryDrafts.binding")(function* (
    taskId: ScheduledTaskId,
    botId: BotId,
    threadId: ThreadId,
  ) {
    yield* profiles.requireActive(botId);
    yield* profiles.getLiveChat(botId, threadId);
    const [row] = yield* sql<{ title: string }>`
      SELECT t.title FROM scheduled_tasks t JOIN bot_schedule_bindings b ON b.task_id = t.task_id
      WHERE t.task_id = ${taskId} AND t.enabled = 1 AND json_extract(t.schedule_json, '$.type') = 'fixed_time'
        AND b.bot_id = ${botId} AND b.target_type = 'thread' AND b.target_thread_id = ${threadId}
        AND b.result_thread_id IS NULL AND b.action = 'propose_memory'
    `;
    if (row === undefined) return yield* stale;
    return row.title;
  });

  const suggestion = (reason: string) =>
    reason === "failure"
      ? "When delegated work fails, inspect the failure and ask the owner before retrying or changing direction."
      : "When delegated work is idle, review its next step and ask the owner if direction is unclear.";

  const current = Effect.fn("BotMemoryDrafts.current")(function* (row: Draft) {
    const botId = BotId.make(row.bot_id);
    const title = yield* binding(
      ScheduledTaskId.make(row.task_id),
      botId,
      ThreadId.make(row.thread_id),
    );
    const now = yield* Clock.currentTimeMillis;
    if (row.invalidated !== 0 || now >= row.expires_at) return yield* stale;
    const { inspections } = yield* readBotInspections().pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    const evidence = inspections.find(
      (item) => item.botId === botId && item.evidence === row.evidence,
    );
    if (evidence === undefined || suggestion(evidence.reason) !== row.text) return yield* stale;
    const memory = yield* profiles.readHome({ botId, file: "MEMORY.md" });
    if (memory.revision !== row.revision || memory.content.includes(row.text)) return yield* stale;
    return title;
  });

  const propose = Effect.fn("BotMemoryDrafts.propose")(function* (input: {
    readonly taskId: ScheduledTaskId;
    readonly botId: BotId;
    readonly threadId: ThreadId;
    readonly occurrenceId: string;
  }) {
    yield* database(
      sql.withTransaction(
        Effect.gen(function* () {
          const [prior] =
            yield* sql`SELECT 1 FROM bot_memory_draft_occurrences WHERE task_id = ${input.taskId} AND occurrence_id = ${input.occurrenceId}`;
          if (prior !== undefined) return;
          yield* binding(input.taskId, input.botId, input.threadId);
          const { inspections } = yield* readBotInspections().pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
          const memory = yield* profiles.readHome({ botId: input.botId, file: "MEMORY.md" });
          const evidence = inspections.find(
            (item) =>
              item.botId === input.botId && !memory.content.includes(suggestion(item.reason)),
          );
          const now = yield* Clock.currentTimeMillis;
          yield* sql`INSERT INTO bot_memory_draft_occurrences (task_id, occurrence_id) VALUES (${input.taskId}, ${input.occurrenceId})`;
          if (evidence === undefined) return;
          const candidates =
            yield* sql<Draft>`SELECT * FROM bot_memory_drafts WHERE bot_id = ${input.botId} AND evidence = ${evidence.evidence} AND state IN ('pending', 'saving') AND invalidated = 0`;
          for (const candidate of candidates) {
            const checked = yield* Effect.result(current(candidate));
            if (checked._tag === "Success") return;
            if (!isBotError(checked.failure) || checked.failure.reason === "unavailable")
              return yield* checked.failure;
            yield* sql`UPDATE bot_memory_drafts SET invalidated = 1 WHERE receipt = ${candidate.receipt}`;
          }
          const receipt = `bot-memory-draft:${NodeCrypto.randomUUID()}`;
          yield* sql`INSERT INTO bot_memory_drafts (receipt, task_id, bot_id, thread_id, evidence, text, revision, expires_at, state)
        VALUES (${receipt}, ${input.taskId}, ${input.botId}, ${input.threadId}, ${evidence.evidence}, ${suggestion(evidence.reason)}, ${memory.revision}, ${now + lifetime}, 'pending')
        ON CONFLICT DO NOTHING`;
        }),
      ),
    );
  });

  const read = Effect.fn("BotMemoryDrafts.read")(function* (): Effect.fn.Return<
    readonly BotScheduleReview[],
    BotError
  > {
    return yield* database(
      Effect.gen(function* () {
        yield* profiles.requireEnabled;
        const now = yield* Clock.currentTimeMillis;
        const rows =
          yield* sql<Draft>`SELECT * FROM bot_memory_drafts WHERE state IN ('pending', 'saving') AND invalidated = 0 AND expires_at > ${now} ORDER BY rowid`;
        const reviews: BotScheduleReview[] = [];
        for (const row of rows) {
          if (
            row.state === "saving" &&
            (yield* profiles.hasRemembered(
              BotId.make(row.bot_id),
              row.text,
              row.revision,
              CommandId.make(row.receipt),
            ))
          ) {
            yield* sql`UPDATE bot_memory_drafts SET state = 'saved' WHERE receipt = ${row.receipt} AND state = 'saving'`;
            continue;
          }
          const checked = yield* Effect.result(current(row));
          if (checked._tag === "Failure") {
            if (!isBotError(checked.failure) || checked.failure.reason === "unavailable")
              return yield* checked.failure;
            continue;
          }
          reviews.push({
            type: "memory_draft",
            receipt: row.receipt,
            taskId: ScheduledTaskId.make(row.task_id),
            botId: BotId.make(row.bot_id),
            sourceThreadId: ThreadId.make(row.thread_id),
            title: checked.success,
            expiresAt: row.expires_at,
            text: row.text,
          });
        }
        return reviews;
      }),
    );
  });

  // The caller holds admission: the filesystem receipt reconciles a crash after append.
  const decide = Effect.fn("BotMemoryDrafts.decide")(function* (
    input: BotOfferDecision,
  ): Effect.fn.Return<BotOfferResult, BotError> {
    return yield* database(
      Effect.gen(function* () {
        if (input.decision !== "save_draft" && input.decision !== "discard_draft")
          return yield* stale;
        const [row] =
          yield* sql<Draft>`SELECT * FROM bot_memory_drafts WHERE receipt = ${input.receipt} AND thread_id = ${input.sourceThreadId} AND bot_id = ${input.botId}`;
        if (row === undefined) return yield* stale;
        const botId = BotId.make(row.bot_id);
        const commandId = CommandId.make(row.receipt);
        if (row.state === "saved" && input.decision === "save_draft")
          return { status: "remembered" as const, botId };
        if (row.state === "discarded" && input.decision === "discard_draft")
          return { status: "rejected" as const };
        if (
          row.state === "saving" &&
          input.decision === "save_draft" &&
          (yield* profiles.hasRemembered(botId, row.text, row.revision, commandId))
        ) {
          yield* sql`UPDATE bot_memory_drafts SET state = 'saved' WHERE receipt = ${row.receipt} AND state = 'saving'`;
          return { status: "remembered" as const, botId };
        }
        if (row.state !== "pending" && row.state !== "saving") return yield* stale;
        if (input.decision === "discard_draft") {
          if (row.state !== "pending") return yield* stale;
          yield* sql`UPDATE bot_memory_drafts SET state = 'discarded' WHERE receipt = ${row.receipt} AND state = 'pending'`;
          return { status: "rejected" as const };
        }
        yield* current(row);
        yield* sql`UPDATE bot_memory_drafts SET state = 'saving' WHERE receipt = ${row.receipt} AND state = 'pending'`;
        yield* profiles.rememberLocked(botId, row.text, row.revision, commandId).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              if (
                error.reason === "conflict" &&
                !(yield* profiles.hasRemembered(botId, row.text, row.revision, commandId))
              ) {
                yield* sql`UPDATE bot_memory_drafts SET state = 'pending' WHERE receipt = ${row.receipt} AND state = 'saving'`;
              }
              return yield* error;
            }),
          ),
        );
        yield* sql`UPDATE bot_memory_drafts SET state = 'saved' WHERE receipt = ${row.receipt} AND state = 'saving'`;
        return { status: "remembered" as const, botId };
      }).pipe(Effect.uninterruptible),
    );
  });
  return { propose, read, decide };
});
