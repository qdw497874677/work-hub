// oxlint-disable effecttsgo/node-builtin-import -- receipts must be unguessable and unique.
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
const evidenceId = /^[a-f0-9]{64}$/;

const evidenceIds = (value: string): readonly string[] => {
  if (evidenceId.test(value)) return [value];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every((id) => typeof id === "string" && evidenceId.test(id))
      ? parsed
      : [];
  } catch {
    return [];
  }
};
const encodeEvidence = (ids: Iterable<string>) => JSON.stringify([...new Set(ids)].sort());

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
    automatic: boolean,
  ) {
    yield* profiles.requireActive(botId);
    const chat = yield* profiles.getLiveChat(botId, threadId);
    if (automatic && chat.projectId !== `bot-home:${botId}`) return yield* stale;
    const action = automatic ? "auto_save_memory" : "propose_memory";
    const [row] = yield* sql<{ title: string }>`
      SELECT t.title FROM scheduled_tasks t JOIN bot_schedule_bindings b ON b.task_id = t.task_id
      WHERE t.task_id = ${taskId} AND t.enabled = 1 AND json_extract(t.schedule_json, '$.type') = 'fixed_time'
        AND b.bot_id = ${botId} AND b.target_type = 'thread' AND b.target_thread_id = ${threadId}
        AND b.result_thread_id IS NULL AND b.action = ${action}
        AND (${automatic ? 0 : 1} OR (b.missed_run_policy = 'skip' AND t.project_id = ${chat.projectId}
          AND t.created_by = 'user' AND t.creation_source = 'web'
          AND EXISTS (SELECT 1 FROM projection_projects p WHERE p.project_id = t.project_id
            AND p.deleted_at IS NULL AND p.archived_at IS NULL)))
    `;
    if (row === undefined) return yield* stale;
    return row.title;
  });

  const suggestion = (reason: string) =>
    reason === "failure"
      ? "When delegated work fails, inspect the failure and ask the owner before retrying or changing direction."
      : "When delegated work is idle, review its next step and ask the owner if direction is unclear.";

  const current = Effect.fn("BotMemoryDrafts.current")(function* (row: Draft, automatic = false) {
    const botId = BotId.make(row.bot_id);
    const title = yield* binding(
      ScheduledTaskId.make(row.task_id),
      botId,
      ThreadId.make(row.thread_id),
      automatic,
    );
    const now = yield* Clock.currentTimeMillis;
    if (row.invalidated !== 0 || now >= row.expires_at) return yield* stale;
    const { inspections } = yield* readBotInspections().pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    const supporting = inspections
      .filter((item) => item.botId === botId && suggestion(item.reason) === row.text)
      .map((item) => item.evidence);
    const stored = evidenceIds(row.evidence);
    if (!stored.some((id) => supporting.includes(id))) return yield* stale;
    const memory = yield* profiles.readHome({ botId, file: "MEMORY.md" });
    if (memory.revision !== row.revision || memory.content.includes(row.text)) return yield* stale;
    return { title, evidence: encodeEvidence([...stored, ...supporting]) };
  });

  const propose = Effect.fn("BotMemoryDrafts.propose")(function* (input: {
    readonly taskId: ScheduledTaskId;
    readonly botId: BotId;
    readonly threadId: ThreadId;
    readonly occurrenceId: string;
    readonly automatic?: boolean;
  }) {
    const automatic = input.automatic === true;
    const receipt = yield* database(
      sql.withTransaction(
        Effect.gen(function* () {
          const [prior] =
            yield* sql`SELECT 1 FROM bot_memory_draft_occurrences WHERE task_id = ${input.taskId} AND occurrence_id = ${input.occurrenceId}`;
          if (prior !== undefined) return;
          yield* binding(input.taskId, input.botId, input.threadId, automatic);
          const { inspections } = yield* readBotInspections().pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
          const memory = yield* profiles.readHome({ botId: input.botId, file: "MEMORY.md" });
          const now = yield* Clock.currentTimeMillis;
          yield* sql`INSERT INTO bot_memory_draft_occurrences (task_id, occurrence_id) VALUES (${input.taskId}, ${input.occurrenceId})`;
          const candidates = yield* sql<Draft>`SELECT * FROM bot_memory_drafts
              WHERE bot_id = ${input.botId}
                AND (state IN ('saved', 'discarded', 'saving') OR (state = 'pending' AND invalidated = 0))`;
          const groups = new Map<string, Set<string>>();
          for (const item of inspections) {
            if (item.botId !== input.botId) continue;
            const text = suggestion(item.reason);
            const ids = groups.get(text) ?? new Set<string>();
            ids.add(item.evidence);
            groups.set(text, ids);
          }
          for (const [text, ids] of groups) {
            if (memory.content.includes(text)) continue;
            let blocked = false;
            const represented = new Set<string>();
            const staleReceipts: string[] = [];
            for (const candidate of candidates.filter((row) => row.text === text)) {
              const stored = evidenceIds(candidate.evidence);
              if (stored.length === 0 || candidate.state === "saving") {
                blocked = true;
                break;
              }
              if (candidate.state === "saved" || candidate.state === "discarded") {
                for (const id of stored) represented.add(id);
                continue;
              }
              if (
                automatic ||
                candidate.task_id !== input.taskId ||
                candidate.thread_id !== input.threadId
              ) {
                blocked = true;
                break;
              }
              if (
                candidate.expires_at > now &&
                candidate.revision === memory.revision &&
                stored.some((id) => ids.has(id))
              ) {
                blocked = true;
                break;
              }
              staleReceipts.push(candidate.receipt);
            }
            if (blocked || [...ids].every((id) => represented.has(id))) continue;
            if (staleReceipts.length > 0) {
              yield* sql`UPDATE bot_memory_drafts SET invalidated = 1 WHERE receipt IN ${sql.in(staleReceipts)}`;
            }
            const receipt = `bot-memory-draft:${NodeCrypto.randomUUID()}`;
            const inserted = yield* sql<{
              receipt: string;
            }>`INSERT INTO bot_memory_drafts (receipt, task_id, bot_id, thread_id, evidence, text, revision, expires_at, state)
              VALUES (${receipt}, ${input.taskId}, ${input.botId}, ${input.threadId}, ${encodeEvidence(ids)}, ${text}, ${memory.revision}, ${now + lifetime}, 'pending')
              ON CONFLICT DO NOTHING RETURNING receipt`;
            return inserted[0]?.receipt;
          }
        }),
      ),
    );
    if (automatic && receipt !== undefined) {
      yield* decideDraft(
        {
          receipt,
          sourceThreadId: input.threadId,
          botId: input.botId,
          decision: "save_draft",
        },
        true,
      );
    }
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
          yield* sql<Draft>`SELECT * FROM bot_memory_drafts WHERE state = 'saving' OR (state = 'pending' AND invalidated = 0 AND expires_at > ${now}) ORDER BY rowid`;
        const reviews: BotScheduleReview[] = [];
        for (const row of rows) {
          if (row.state === "saving") {
            const receipt = yield* Effect.result(
              profiles.hasRemembered(
                BotId.make(row.bot_id),
                row.text,
                row.revision,
                CommandId.make(row.receipt),
              ),
            );
            if (receipt._tag === "Failure") continue;
            if (receipt.success) {
              yield* sql`UPDATE bot_memory_drafts SET state = 'saved' WHERE receipt = ${row.receipt} AND state = 'saving'`;
              continue;
            }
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
            title: checked.success.title,
            expiresAt: row.expires_at,
            text: row.text,
          });
        }
        return reviews;
      }),
    );
  });

  // The caller holds admission: the filesystem receipt reconciles a crash after append.
  const decideDraft = Effect.fn("BotMemoryDrafts.decide")(function* (
    input: BotOfferDecision,
    automatic = false,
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
          const checked = yield* Effect.result(current(row));
          const evidence = checked._tag === "Success" ? checked.success.evidence : row.evidence;
          yield* sql`UPDATE bot_memory_drafts SET state = 'discarded', evidence = ${evidence} WHERE receipt = ${row.receipt} AND state = 'pending'`;
          return { status: "rejected" as const };
        }
        const checked = yield* current(row, automatic);
        yield* sql`UPDATE bot_memory_drafts SET state = 'saving', evidence = ${checked.evidence} WHERE receipt = ${row.receipt} AND state = 'pending'`;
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
  const decide = (input: BotOfferDecision) => decideDraft(input);
  return { propose, read, decide };
});
