// oxlint-disable effecttsgo/node-builtin-import -- receipts and hashes require cryptographic primitives.
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_UNCLAIMED_PER_THREAD = 100;
const MAX_UNCLAIMED = 10_000;
const RESERVATION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_BATCH = 100;
const MAX_PENDING = 100;

export const cancelQueuedBotActions = (sql: SqlClient.SqlClient) =>
  sql`UPDATE bot_action_store SET completed_at = unixepoch() * 1000
    WHERE queued_work_id IS NOT NULL AND completed_at IS NULL`;

export class BotActionStoreError extends Schema.TaggedError<BotActionStoreError>()(
  "BotActionStoreError",
  { reason: Schema.Literals(["invalid", "capacity", "mismatch"]) },
) {
  override get message(): string {
    return `Bot action store: ${this.reason}.`;
  }
}

type ActionRow = {
  rowid: number;
  receipt: string;
  thread_id: string;
  run_id: string;
  request: string;
  completed_at: number | null;
  created_at: number;
};

const action = (row: ActionRow) => ({
  receipt: row.receipt,
  threadId: row.thread_id,
  runId: row.run_id,
  request: row.request,
  createdAt: row.created_at,
});

export const makeBotActionStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const stage = Effect.fn("BotActionStore.stage")(function* (input: {
    readonly threadId: string;
    readonly providerSessionId: string;
    readonly request: string;
    readonly stagedRunId?: string | undefined;
  }) {
    const size = Buffer.byteLength(input.request, "utf8");
    if (!input.threadId || !input.providerSessionId || size === 0 || size > MAX_REQUEST_BYTES)
      return yield* new BotActionStoreError({ reason: "invalid" });
    const now = yield* Clock.currentTimeMillis;
    const receipt = `workhub-bot-receipt:${NodeCrypto.randomUUID()}`;
    const hash = NodeCrypto.createHash("sha256").update(input.request, "utf8").digest("hex");
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`DELETE FROM bot_action_store WHERE run_id IS NULL AND created_at <= ${now - RESERVATION_TTL_MS}`;
        const counts = yield* sql<{ total: number; thread_count: number }>`
          SELECT COUNT(*) AS total, COUNT(CASE WHEN thread_id = ${input.threadId} THEN 1 END) AS thread_count
          FROM bot_action_store WHERE run_id IS NULL
        `;
        if (
          (counts[0]?.total ?? 0) >= MAX_UNCLAIMED ||
          (counts[0]?.thread_count ?? 0) >= MAX_UNCLAIMED_PER_THREAD
        )
          return yield* new BotActionStoreError({ reason: "capacity" });
        yield* sql`INSERT INTO bot_action_store (receipt, thread_id, provider_session_id, request_sha256, request, created_at, staged_run_id)
          VALUES (${receipt}, ${input.threadId}, ${input.providerSessionId}, ${hash}, ${input.request}, ${now}, ${input.stagedRunId ?? null})`;
        return receipt;
      }),
    );
  });

  const claim = Effect.fn("BotActionStore.claim")(function* (input: {
    readonly threadId: string;
    readonly providerSessionId: string;
    readonly runId: string;
    readonly receipts: readonly { readonly receipt: string; readonly requestSha256: string }[];
  }) {
    if (
      !input.threadId ||
      !input.providerSessionId ||
      !input.runId ||
      input.receipts.length > MAX_BATCH ||
      new Set(input.receipts.map((entry) => entry.receipt)).size !== input.receipts.length
    )
      return yield* new BotActionStoreError({ reason: "invalid" });
    const now = yield* Clock.currentTimeMillis;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const assigned: ReturnType<typeof action>[] = [];
        for (const entry of input.receipts) {
          yield* sql`UPDATE bot_action_store SET run_id = ${input.runId}
            WHERE receipt = ${entry.receipt} AND thread_id = ${input.threadId}
              AND provider_session_id = ${input.providerSessionId} AND request_sha256 = ${entry.requestSha256}
              AND run_id IS NULL AND created_at > ${now - RESERVATION_TTL_MS}`;
          const rows =
            yield* sql<ActionRow>`SELECT rowid, receipt, thread_id, run_id, request, completed_at, created_at FROM bot_action_store
            WHERE receipt = ${entry.receipt} AND thread_id = ${input.threadId}
              AND provider_session_id = ${input.providerSessionId} AND request_sha256 = ${entry.requestSha256}
              AND run_id = ${input.runId}`;
          const row = rows[0];
          if (!row) return yield* new BotActionStoreError({ reason: "mismatch" });
          if (row.completed_at === null) assigned.push(action(row));
        }
        return assigned;
      }),
    );
  });

  const pending = Effect.fn("BotActionStore.pending")(function* (input: {
    readonly threadId?: string;
    readonly afterRowId?: number;
    readonly includeQueued?: boolean;
  }) {
    const source =
      input.threadId === undefined
        ? sql``
        : input.includeQueued
          ? sql`AND (thread_id = ${input.threadId} OR queued_work_id IS NOT NULL)`
          : sql`AND thread_id = ${input.threadId} AND queued_work_id IS NULL`;
    const rows =
      yield* sql<ActionRow>`SELECT rowid, receipt, thread_id, run_id, request, completed_at, created_at FROM bot_action_store
      WHERE run_id IS NOT NULL AND completed_at IS NULL ${source}
        AND rowid > ${input.afterRowId ?? 0}
      ORDER BY rowid LIMIT ${MAX_PENDING}`;
    return rows.map((row) => ({ ...action(row), rowid: row.rowid }));
  });

  const queue = Effect.fn("BotActionStore.queue")(function* (input: {
    readonly receipt: string;
    readonly runId: string;
    readonly workId: string;
    readonly rootId: string | null;
  }) {
    yield* sql`UPDATE bot_action_store
      SET queued_work_id = ${input.workId}, queued_root_id = ${input.rootId}, error = NULL
      WHERE receipt = ${input.receipt} AND run_id = ${input.runId}
        AND completed_at IS NULL AND queued_work_id IS NULL`;
  });

  const defer = Effect.fn("BotActionStore.defer")(function* (input: {
    readonly receipt: string;
    readonly runId: string;
    readonly error: string;
  }) {
    yield* sql`UPDATE bot_action_store SET error = ${input.error.slice(0, 4096)}
      WHERE receipt = ${input.receipt} AND run_id = ${input.runId} AND completed_at IS NULL`;
  });

  const finish = Effect.fn("BotActionStore.finish")(function* (input: {
    readonly receipt: string;
    readonly runId: string;
    readonly error: string | null;
  }) {
    if (
      !input.receipt ||
      !input.runId ||
      (input.error !== null && Buffer.byteLength(input.error, "utf8") > 4096)
    )
      return yield* new BotActionStoreError({ reason: "invalid" });
    const now = yield* Clock.currentTimeMillis;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{
          completed_at: number | null;
        }>`SELECT completed_at FROM bot_action_store WHERE receipt = ${input.receipt} AND run_id = ${input.runId}`;
        if (!rows[0]) return yield* new BotActionStoreError({ reason: "mismatch" });
        if (rows[0].completed_at === null)
          yield* sql`UPDATE bot_action_store SET completed_at = ${now}, error = ${input.error} WHERE receipt = ${input.receipt} AND run_id = ${input.runId} AND completed_at IS NULL`;
      }),
    );
  });

  return { stage, claim, pending, queue, finish, defer };
});
