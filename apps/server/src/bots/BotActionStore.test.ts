// @effect-diagnostics nodeBuiltinImport:off - verify the persisted request digest.
import * as NodeCrypto from "node:crypto";
import { expect, it } from "@effect/vitest";
import { BotId, MessageId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import profilesMigration from "../persistence/Migrations/132_BotProfiles.ts";
import roomsMigration from "../persistence/Migrations/133_BotRooms.ts";
import migration from "../persistence/Migrations/137_BotActionStore.ts";
import stagedRunMigration from "../persistence/Migrations/140_BotActionStagedRun.ts";
import { makeBotActions } from "./BotActions.ts";
import { makeBotActionStore } from "./BotActionStore.ts";
import { decodeBotActionRequest } from "./BotActionRequest.ts";
import type { BotProfiles } from "./BotProfiles.ts";
import type { makeBotRooms } from "./BotRooms.ts";
import type { makeBotThreads } from "./BotThreads.ts";
import type { makeBotWork } from "./BotWork.ts";
import type * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";

const hash = (request: string) =>
  NodeCrypto.createHash("sha256").update(request, "utf8").digest("hex");

it.effect("bounds certified Bot schedule requests to native shapes without signing secrets", () =>
  Effect.gen(function* () {
    const request = {
      type: "create_schedule",
      title: "Report",
      prompt: "Summarize",
      enabled: true,
      target: { type: "current_home" },
      schedule: { type: "webhook" },
    };
    expect((yield* decodeBotActionRequest(JSON.stringify(request)).pipe(Effect.result))._tag).toBe(
      "Success",
    );
    for (const schedule of [
      { type: "interval", everyMs: 1 },
      {
        type: "webhook",
        signature: { header: "x-signature", encoding: "hex", prefix: "", secret: "secret" },
      },
    ])
      expect(
        (yield* decodeBotActionRequest(JSON.stringify({ ...request, schedule })).pipe(
          Effect.result,
        ))._tag,
      ).toBe("Failure");
  }),
);

it.effect(
  "binds claims atomically to the exact thread, session, digest and run across reconstruction",
  () =>
    Effect.gen(function* () {
      yield* migration;
      yield* stagedRunMigration;
      const store = yield* makeBotActionStore;
      const request = '{"text":"hello"}';
      const receipt = yield* store.stage({
        threadId: "thread",
        providerSessionId: "session",
        request,
      });
      expect(receipt).toMatch(
        /^workhub-bot-receipt:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      const entry = { receipt, requestSha256: hash(request) };
      const claim = {
        threadId: "thread",
        providerSessionId: "session",
        runId: "run",
        receipts: [entry],
      };
      for (const invalid of [
        { ...claim, threadId: "other" },
        { ...claim, providerSessionId: "other" },
        { ...claim, receipts: [{ ...entry, requestSha256: hash("other") }] },
      ])
        expect((yield* store.claim(invalid).pipe(Effect.result))._tag).toBe("Failure");
      const second = yield* store.stage({
        threadId: "thread",
        providerSessionId: "session",
        request: "second",
      });
      expect(
        (yield* store
          .claim({
            ...claim,
            runId: "rolled-back",
            receipts: [entry, { receipt: second, requestSha256: hash("wrong") }],
          })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      const result = [{ receipt, threadId: "thread", runId: "run", request }];
      expect(yield* store.claim(claim)).toEqual(result);
      expect(yield* store.claim(claim)).toEqual(result);
      expect((yield* store.claim({ ...claim, runId: "other" }).pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      const reconstructed = yield* makeBotActionStore;
      expect(yield* reconstructed.pending({})).toEqual([{ ...result[0], rowid: 1 }]);
      expect(yield* reconstructed.pending({ threadId: "other" })).toEqual([]);
      yield* reconstructed.defer({ receipt, runId: "run", error: "unconfirmed" });
      expect(yield* reconstructed.pending({ afterRowId: 1 })).toEqual([]);
      expect(yield* reconstructed.pending({})).toEqual([{ ...result[0], rowid: 1 }]);
      expect(
        (yield* reconstructed.finish({ receipt, runId: "other", error: null }).pipe(Effect.result))
          ._tag,
      ).toBe("Failure");
      yield* reconstructed.finish({ receipt, runId: "run", error: "failure" });
      yield* reconstructed.finish({ receipt, runId: "run", error: null });
      expect(yield* reconstructed.pending({})).toEqual([]);
      expect(yield* reconstructed.claim(claim)).toEqual([]);
      expect(
        (yield* reconstructed.claim({ ...claim, runId: "other" }).pipe(Effect.result))._tag,
      ).toBe("Failure");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("bounds and expires only unclaimed reservations", () =>
  Effect.gen(function* () {
    yield* migration;
    yield* stagedRunMigration;
    const store = yield* makeBotActionStore;
    const input = { threadId: "thread", providerSessionId: "session", request: "data" };
    expect(
      (yield* store.stage({ ...input, request: "x".repeat(65_537) }).pipe(Effect.result))._tag,
    ).toBe("Failure");
    const first = yield* store.stage(input);
    let stale = "";
    for (let index = 1; index < 100; index++) stale = yield* store.stage(input);
    expect((yield* store.stage(input).pipe(Effect.result))._tag).toBe("Failure");
    const claimed = yield* store.claim({
      ...input,
      runId: "run",
      receipts: [{ receipt: first, requestSha256: hash(input.request) }],
    });
    yield* TestClock.adjust("24 hours");
    expect(
      (yield* store
        .claim({
          ...input,
          runId: "run",
          receipts: [{ receipt: stale, requestSha256: hash(input.request) }],
        })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    const next = yield* store.stage(input);
    expect(next).not.toBe(first);
    expect(yield* store.pending({})).toEqual([{ ...claimed[0], rowid: 1 }]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("reconciles stagedRunId actions only when their exact non-plan run completes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* profilesMigration;
    yield* roomsMigration;
    yield* migration;
    yield* stagedRunMigration;
    yield* sql`CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, provider TEXT NOT NULL, provider_thread_id TEXT, status TEXT NOT NULL, requested_at TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_run_attempts (attempt_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT NOT NULL, attempt_ordinal INTEGER NOT NULL, root_node_id TEXT NOT NULL, provider TEXT NOT NULL, provider_thread_id TEXT NOT NULL, provider_turn_id TEXT, status TEXT NOT NULL, payload_json TEXT NOT NULL)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_provider_turns (provider_turn_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider_thread_id TEXT NOT NULL, node_id TEXT NOT NULL, run_attempt_id TEXT, ordinal INTEGER NOT NULL, status TEXT NOT NULL, started_at TEXT, completed_at TEXT, payload_json TEXT NOT NULL)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, role TEXT NOT NULL, run_id TEXT, created_at TEXT NOT NULL, payload_json TEXT NOT NULL)`;
    const sent: Array<unknown> = [];
    const threadId = ThreadId.make("thread-staged");
    const homeThreadId = ThreadId.make("bot-home");
    const botId = BotId.make("bot-a");
    const profiles = {
      requireEnabled: Effect.void,
      withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
      ownership: { lookup: () => Effect.succeed(null) },
      list: Effect.succeed([
        {
          id: botId,
          displayName: "Alice",
          handle: "alice",
          avatar: "",
          purpose: "",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          runtimeMode: "full-access",
          paused: false,
          homeThreadId,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ]),
      openChatLocked: () => Effect.succeed({ threadId: homeThreadId }),
    } as unknown as BotProfiles["Service"];
    const actions = yield* makeBotActions({
      profiles,
      rooms: {} as Effect.Success<ReturnType<typeof makeBotRooms>>,
      native: {
        send: (input: unknown) =>
          Effect.sync(() => {
            sent.push(input);
            return RunId.make("delivered-run");
          }),
      } as unknown as Effect.Success<typeof makeBotThreads>,
      work: {} as Effect.Success<ReturnType<typeof makeBotWork>>,
      scheduled: {} as ScheduledTasks.ScheduledTaskService["Service"],
    });
    const seedRun = (runId: string, status: string, interactionMode: string) =>
      Effect.gen(function* () {
        const messageId = `msg-${runId}`;
        const attemptId = `attempt-${runId}`;
        const providerTurnId = `turn-${runId}`;
        const providerThreadId = `pt-${runId}`;
        const nodeId = `node-${runId}`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
          VALUES (${runId}, ${threadId}, ${runId === "run-ok" ? 1 : runId === "run-failed" ? 2 : 3}, 'codex', ${providerThreadId}, ${status}, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', ${JSON.stringify({ id: runId, threadId, activeAttemptId: attemptId, userMessageId: messageId, providerThreadId, status })})`;
        yield* sql`INSERT INTO orchestration_v2_projection_run_attempts (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, provider_turn_id, status, payload_json)
          VALUES (${attemptId}, ${threadId}, ${runId}, 1, ${nodeId}, 'codex', ${providerThreadId}, ${providerTurnId}, ${status}, ${JSON.stringify({ id: attemptId, startedModes: { interactionMode } })})`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_turns (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json)
          VALUES (${providerTurnId}, ${threadId}, ${providerThreadId}, ${nodeId}, ${attemptId}, 1, ${status}, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', ${JSON.stringify({ id: providerTurnId })})`;
        yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, ordinal, role, run_id, created_at, payload_json)
          VALUES (${messageId}, ${threadId}, ${runId === "run-ok" ? 1 : runId === "run-failed" ? 2 : 3}, 'user', ${runId}, '2026-01-01T00:00:00.000Z', ${JSON.stringify({ id: MessageId.make(messageId), threadId, runId, nodeId, role: "user", text: "@alice check this", attachments: [], streaming: false, createdBy: "user", creationSource: "web", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" })})`;
      });
    yield* seedRun("run-ok", "completed", "default");
    yield* seedRun("run-failed", "failed", "default");
    yield* seedRun("run-plan", "completed", "plan");
    yield* actions.stage({
      threadId,
      providerSessionId: "session",
      request: '{"type":"ask_bot","handle":"alice","text":"from ok run"}',
      stagedRunId: RunId.make("run-ok"),
    });
    yield* actions.stage({
      threadId,
      providerSessionId: "session",
      request: '{"type":"ask_bot","handle":"alice","text":"from failed run"}',
      stagedRunId: RunId.make("run-failed"),
    });
    yield* actions.stage({
      threadId,
      providerSessionId: "session",
      request: '{"type":"ask_bot","handle":"alice","text":"from plan run"}',
      stagedRunId: RunId.make("run-plan"),
    });
    // Without stagedRunId and without botActionReceipts, OpenCode direct receipts never auto-commit.
    yield* actions.stage({
      threadId,
      providerSessionId: "session",
      request: '{"type":"ask_bot","handle":"alice","text":"missing direct receipt"}',
    });
    expect(yield* actions.reconcile(threadId)).toBe(true);
    expect(sent).toHaveLength(1);
    expect((sent[0] as { text: string }).text).toBe("from ok run");
    const remaining = yield* sql<{ request: string; run_id: string | null; error: string | null }>`
      SELECT request, run_id, error FROM bot_action_store ORDER BY rowid
    `;
    expect(remaining.map((row) => [row.request, row.run_id, row.error])).toEqual([
      ['{"type":"ask_bot","handle":"alice","text":"from ok run"}', "run-ok", null],
      [
        '{"type":"ask_bot","handle":"alice","text":"from plan run"}',
        "run-plan",
        "The source run does not allow Bot actions.",
      ],
      ['{"type":"ask_bot","handle":"alice","text":"missing direct receipt"}', null, null],
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
