// oxlint-disable effecttsgo/node-builtin-import -- verify the persisted request digest.
import * as NodeCrypto from "node:crypto";
import { expect, it } from "@effect/vitest";
import {
  BotError,
  BotId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import receiptsMigration from "../persistence/Migrations/002_OrchestrationCommandReceipts.ts";
import profilesMigration from "../persistence/Migrations/132_BotProfiles.ts";
import roomsMigration from "../persistence/Migrations/133_BotRooms.ts";
import workMigration from "../persistence/Migrations/134_BotWork.ts";
import migration from "../persistence/Migrations/137_BotActionStore.ts";
import stagedRunMigration from "../persistence/Migrations/140_BotActionStagedRun.ts";
import offersMigration from "../persistence/Migrations/147_BotOffers.ts";
import archiveMigration from "../persistence/Migrations/149_BotArchive.ts";
import coordinationMigration from "../persistence/Migrations/150_BotCoordination.ts";
import memoryMigration from "../persistence/Migrations/151_BotMemory.ts";
import operationsMigration from "../persistence/Migrations/152_BotOperations.ts";
import queueMigration, {
  queuedActionsMigration,
} from "../persistence/Migrations/158_BotWorkerQueue.ts";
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
    expect(
      (yield* decodeBotActionRequest(
        JSON.stringify({
          type: "propose_bot",
          handle: "helper",
          displayName: "Helper",
          purpose: "Help",
        }),
      ).pipe(Effect.result))._tag,
    ).toBe("Success");
    expect(
      (yield* decodeBotActionRequest(
        JSON.stringify({
          type: "propose_bot",
          handle: "helper",
          displayName: "Helper",
          purpose: "Help",
          runtimeMode: "full-access",
        }),
      ).pipe(Effect.result))._tag,
    ).toBe("Failure");
  }),
);

it.effect(
  "binds claims atomically to the exact thread, session, digest and run across reconstruction",
  () =>
    Effect.gen(function* () {
      yield* migration;
      yield* stagedRunMigration;
      yield* queuedActionsMigration;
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
      const result = [{ receipt, threadId: "thread", runId: "run", request, createdAt: 0 }];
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

it.effect("transfers waiting actions once and never revives them on regrant or reopen", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* profilesMigration;
    yield* roomsMigration;
    yield* workMigration;
    yield* migration;
    yield* stagedRunMigration;
    yield* archiveMigration;
    yield* operationsMigration;
    yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, archived_at TEXT, deleted_at TEXT)`;
    yield* queueMigration;
    yield* sql`INSERT INTO bot_profiles (id,command_id,handle,display_name,avatar,purpose,model_selection_json,runtime_mode,created_at)
      VALUES ('bot','create','helper','Helper','','','{}','full-access','now')`;
    yield* sql`INSERT INTO bot_project_grants VALUES ('bot','project','worktree')`;
    yield* sql`INSERT INTO bot_work VALUES ('work','create','bot','project','{"status":"open"}')`;

    const store = yield* makeBotActionStore;
    const enqueue = Effect.gen(function* () {
      const source = { threadId: "chat", providerSessionId: "session", request: "dispatch" };
      const receipt = yield* store.stage(source);
      yield* store.claim({
        ...source,
        runId: "run",
        receipts: [{ receipt, requestSha256: hash(source.request) }],
      });
      yield* store.queue({ receipt, runId: "run", workId: "work", rootId: null });
      return receipt;
    });
    const reserve = (receipt: string) =>
      sql`INSERT INTO bot_work_workers (command_id, work_id, thread_id, message_id, state, request)
        VALUES (${receipt}, 'work', ${receipt}, ${receipt}, 'pending', '{}')`;
    const revoked = yield* enqueue;
    yield* sql`DELETE FROM bot_project_grants`;
    yield* sql`INSERT INTO bot_project_grants VALUES ('bot','project','worktree')`;
    const cancelled = yield* enqueue;
    yield* sql`UPDATE bot_work SET data = '{"status":"cancelled"}'`;
    yield* sql`UPDATE bot_work SET data = '{"status":"open"}'`;
    const paused = yield* enqueue;
    yield* sql`UPDATE bot_profiles SET paused = 1`;
    yield* sql`UPDATE bot_profiles SET paused = 0`;
    yield* sql`UPDATE bot_project_grants SET mode = 'direct'`;
    const downgraded = yield* enqueue;
    yield* sql`UPDATE bot_project_grants SET mode = 'worktree'`;
    const next = yield* enqueue;
    yield* sql`UPDATE bot_project_grants SET mode = 'direct'`;
    yield* sql`UPDATE bot_profiles SET policy_json = '{"workerLimit":3}'`;
    const restored = yield* makeBotActionStore;
    expect(yield* restored.pending({ threadId: "chat" })).toEqual([]);
    const eligible = yield* restored.pending({ threadId: "other-worker", includeQueued: true });
    expect(eligible.map(({ receipt }) => receipt)).toEqual([next]);
    expect((yield* reserve(revoked).pipe(Effect.result))._tag).toBe("Failure");
    expect((yield* reserve(`${cancelled}:dispatch`).pipe(Effect.result))._tag).toBe("Failure");
    expect((yield* reserve(paused).pipe(Effect.result))._tag).toBe("Failure");
    expect((yield* reserve(downgraded).pipe(Effect.result))._tag).toBe("Failure");
    yield* reserve(`${next}:dispatch`);
    expect(yield* restored.pending({})).toEqual([]);
    expect(yield* sql`SELECT command_id FROM bot_work_workers`).toEqual([
      { command_id: `${next}:dispatch` },
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("bounds and expires only unclaimed reservations", () =>
  Effect.gen(function* () {
    yield* migration;
    yield* stagedRunMigration;
    yield* queuedActionsMigration;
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
    yield* workMigration;
    yield* migration;
    yield* stagedRunMigration;
    yield* queuedActionsMigration;
    yield* offersMigration;
    yield* coordinationMigration;
    yield* memoryMigration;
    yield* receiptsMigration;
    yield* sql`ALTER TABLE orchestration_command_receipts ADD COLUMN command_type TEXT NOT NULL DEFAULT 'legacy'`;
    yield* sql`CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, provider TEXT NOT NULL, provider_thread_id TEXT, status TEXT NOT NULL, requested_at TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL, project_id TEXT)`;
    yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_run_attempts (attempt_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT NOT NULL, attempt_ordinal INTEGER NOT NULL, root_node_id TEXT NOT NULL, provider TEXT NOT NULL, provider_thread_id TEXT NOT NULL, provider_turn_id TEXT, status TEXT NOT NULL, payload_json TEXT NOT NULL)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_provider_turns (provider_turn_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider_thread_id TEXT NOT NULL, node_id TEXT NOT NULL, run_attempt_id TEXT, ordinal INTEGER NOT NULL, status TEXT NOT NULL, started_at TEXT, completed_at TEXT, payload_json TEXT NOT NULL)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, role TEXT NOT NULL, run_id TEXT, created_at TEXT NOT NULL, payload_json TEXT NOT NULL)`;
    const sent: Array<unknown> = [];
    const threadId = ThreadId.make("thread-staged");
    const homeThreadId = ThreadId.make("bot-home");
    const botId = BotId.make("bot-a");
    yield* sql`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at) VALUES (${botId}, 'bot-command', 'alice', 'Alice', '', '', '{}', 'full-access', '2026-01-01')`;
    yield* sql`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at) VALUES ('bot-b', 'bot-b-command', 'bob', 'Bob', '', '', '{}', 'full-access', '2026-01-02')`;
    yield* sql`INSERT INTO bot_chats (thread_id, command_id, bot_id, kind, created_at) VALUES (${homeThreadId}, 'chat-command', ${botId}, 'home', '2026-01-01')`;
    let ownerBinding = false;
    let memoryRevision = "r1";
    let conflictOnRemember = false;
    const profiles = {
      requireEnabled: Effect.void,
      withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
      ownership: { lookup: () => Effect.succeed(ownerBinding ? { kind: "chat", botId } : null) },
      createLocked: (input: unknown) => Effect.succeed({ id: BotId.make("created"), input }),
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
        {
          id: BotId.make("bot-b"),
          displayName: "Bob",
          handle: "bob",
          avatar: "",
          purpose: "",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          runtimeMode: "full-access",
          paused: false,
          homeThreadId,
          createdAt: "2026-01-02T00:00:00.000Z",
        },
      ]),
      requireActive: (id: BotId) =>
        Effect.succeed({
          id,
          handle: id === botId ? "alice" : "bob",
          paused: false,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          runtimeMode: "full-access",
        }),
      readHome: () => Effect.sync(() => ({ content: "", revision: memoryRevision })),
      rememberLocked: (_id: unknown, text: string) =>
        Effect.gen(function* () {
          if (conflictOnRemember) {
            memoryRevision = "r2";
            return yield* new BotError({ reason: "conflict", detail: "Changed" });
          }
          sent.push(text);
        }),
      hasRemembered: (_id: unknown, text: string) => Effect.succeed(sent.includes(text)),
      openChatLocked: () => Effect.succeed({ threadId: homeThreadId }),
    } as unknown as BotProfiles["Service"];
    const actions = yield* makeBotActions({
      profiles,
      rooms: {} as Effect.Success<ReturnType<typeof makeBotRooms>>,
      native: {
        homeProjectId: () => Effect.succeed("home-project"),
        hasReceipt: () => Effect.succeed(sent.length > 0),
        send: (input: unknown) =>
          Effect.sync(() => {
            sent.push(input);
            return RunId.make("delivered-run");
          }),
      } as unknown as Effect.Success<typeof makeBotThreads>,
      work: {} as Effect.Success<ReturnType<typeof makeBotWork>>,
      scheduled: {
        createBotActionLocked: () =>
          Effect.sync(() => {
            sent.push("schedule");
          }),
      } as unknown as ScheduledTasks.ScheduledTaskService["Service"],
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
          VALUES (${messageId}, ${threadId}, ${runId === "run-ok" ? 1 : runId === "run-failed" ? 2 : 3}, 'user', ${runId}, '2026-01-01T00:00:00.000Z', ${JSON.stringify({ id: MessageId.make(messageId), threadId, runId, nodeId, role: "user", text: runId === "run-independent" ? "@bob check this" : "@alice check this", attachments: [], streaming: false, createdBy: "user", creationSource: "web", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" })})`;
      });
    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${threadId}, NULL, NULL, '{}', 'project')`;
    yield* sql`INSERT INTO projection_projects VALUES ('project', NULL)`;
    yield* seedRun("run-ok", "completed", "default");
    yield* seedRun("run-failed", "failed", "default");
    yield* seedRun("run-plan", "completed", "plan");
    yield* seedRun("run-stale", "completed", "default");
    yield* seedRun("run-takeback", "completed", "default");
    yield* seedRun("run-independent", "completed", "default");
    yield* seedRun("run-before-proof", "completed", "default");
    yield* seedRun("run-independent-before-proof", "completed", "default");
    yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_set(payload_json, '$.text', '@bob check this') WHERE message_id = 'msg-run-independent-before-proof'`;
    yield* seedRun("run-propose", "completed", "default");
    yield* seedRun("run-propose-reject", "completed", "default");
    yield* seedRun("run-expire", "completed", "default");
    yield* seedRun("run-legacy", "completed", "default");
    yield* seedRun("run-legacy-rejected", "completed", "default");
    yield* seedRun("run-schedule-offer", "completed", "default");
    yield* seedRun("run-memory-offer", "completed", "default");
    yield* seedRun("run-memory-stale", "completed", "default");
    yield* seedRun("run-memory-race", "completed", "default");
    const legacy = yield* actions.stage({
      threadId,
      providerSessionId: "session",
      request: '{"type":"ask_bot","handle":"alice","text":"legacy"}',
      stagedRunId: RunId.make("run-legacy"),
    });
    yield* sql`INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type) VALUES (${legacy}, 'thread', ${homeThreadId}, '2026-01-01', 1, 'accepted', 'message.dispatch')`;
    const legacyRejected = yield* actions.stage({
      threadId,
      providerSessionId: "session",
      request: '{"type":"ask_bot","handle":"alice","text":"legacy rejected"}',
      stagedRunId: RunId.make("run-legacy-rejected"),
    });
    yield* sql`INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type) VALUES (${legacyRejected}, 'thread', ${homeThreadId}, '2026-01-01', 1, 'rejected', 'message.dispatch')`;
    const receipt = yield* actions.stage({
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
    const staleReceipt = yield* actions.stage({
      threadId,
      providerSessionId: "session",
      request: '{"type":"ask_bot","handle":"alice","text":"stale"}',
      stagedRunId: RunId.make("run-stale"),
    });
    // Without stagedRunId and without botActionReceipts, OpenCode direct receipts never auto-commit.
    yield* actions.stage({
      threadId,
      providerSessionId: "session",
      request: '{"type":"ask_bot","handle":"alice","text":"missing direct receipt"}',
    });
    expect(yield* actions.reconcile(threadId)).toBe(true);
    expect(sent).toHaveLength(0);
    expect((yield* actions.offers).map((offer) => offer.receipt)).toEqual([receipt, staleReceipt]);
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{"guestShare":{"id":"share"}}' WHERE thread_id = ${threadId}`;
    expect((yield* actions.offers).some((offer) => offer.receipt === receipt)).toBe(false);
    expect(
      (yield* actions
        .decideOffer({ receipt, sourceThreadId: threadId, decision: "send", botId })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{}' WHERE thread_id = ${threadId}`;
    yield* sql`INSERT INTO bot_thread_coordination VALUES (${threadId}, ${botId}, 1)`;
    expect(yield* actions.offers).toEqual([]);
    expect(
      (yield* actions
        .stage({
          threadId,
          providerSessionId: "session",
          request: '{"type":"ask_bot","handle":"alice","text":"revoked"}',
        })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    expect(
      (yield* actions
        .decideOffer({
          receipt,
          sourceThreadId: threadId,
          decision: "send",
          botId,
        })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    expect(sent).toHaveLength(0);
    yield* sql`INSERT INTO bot_project_grants VALUES (${botId}, 'project', 'direct')`;
    const beforeProof = yield* actions.stage({
      threadId,
      providerSessionId: "session",
      request: '{"type":"ask_bot","handle":"alice","text":"before proof"}',
      stagedRunId: RunId.make("run-before-proof"),
    });
    const independentBeforeProof = yield* actions.stage({
      threadId,
      providerSessionId: "session",
      request: '{"type":"ask_bot","handle":"bob","text":"independent before proof"}',
      stagedRunId: RunId.make("run-independent-before-proof"),
    });
    const [beforeProofRow] = yield* sql<{
      request: string;
      request_sha256: string;
      coordination_marker: string | null;
    }>`
      SELECT request, request_sha256, coordination_marker FROM bot_action_store WHERE receipt = ${beforeProof}
    `;
    expect(beforeProofRow?.coordination_marker).toBe(`coordinator:1:${botId}`);
    expect(beforeProofRow?.request_sha256).toBe(hash(beforeProofRow!.request));
    yield* sql`UPDATE bot_thread_coordination SET bot_id = NULL, revision = 2 WHERE thread_id = ${threadId}`;
    yield* actions.reconcile(threadId);
    expect((yield* actions.offers).some((offer) => offer.receipt === beforeProof)).toBe(false);
    expect((yield* actions.offers).some((offer) => offer.receipt === independentBeforeProof)).toBe(
      true,
    );
    expect(
      yield* actions.decideOffer({
        receipt: independentBeforeProof,
        sourceThreadId: threadId,
        decision: "send",
        botId: BotId.make("bot-b"),
      }),
    ).toEqual({ status: "sent", threadId: homeThreadId });
    sent.pop();
    expect(
      (yield* actions
        .decideOffer({ receipt: beforeProof, sourceThreadId: threadId, decision: "send", botId })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    yield* sql`UPDATE bot_thread_coordination SET bot_id = ${botId}, revision = 3 WHERE thread_id = ${threadId}`;
    const takeback = yield* actions.stage({
      threadId,
      providerSessionId: "session",
      request: '{"type":"ask_bot","handle":"alice","text":"coordinator offer"}',
      stagedRunId: RunId.make("run-takeback"),
    });
    const independent = yield* actions.stage({
      threadId,
      providerSessionId: "session",
      request: '{"type":"ask_bot","handle":"bob","text":"independent"}',
      stagedRunId: RunId.make("run-independent"),
    });
    yield* actions.reconcile(threadId);
    expect((yield* actions.offers).some((offer) => offer.receipt === takeback)).toBe(true);
    for (const payload of [
      '{"linkOrigin":{"sessionId":"remote"}}',
      '{"handoff":{"state":"departing"}}',
      '{"handoff":{"state":"departed"}}',
    ]) {
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${payload} WHERE thread_id = ${threadId}`;
      expect((yield* actions.offers).some((offer) => offer.receipt === takeback)).toBe(false);
      expect(
        (yield* actions
          .decideOffer({ receipt: takeback, sourceThreadId: threadId, decision: "send", botId })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
    }
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{}' WHERE thread_id = ${threadId}`;
    yield* sql`UPDATE bot_thread_coordination SET bot_id = NULL, revision = 4 WHERE thread_id = ${threadId}`;
    expect((yield* actions.offers).some((offer) => offer.receipt === takeback)).toBe(false);
    expect((yield* actions.offers).some((offer) => offer.receipt === independent)).toBe(true);
    expect(
      yield* actions.decideOffer({
        receipt: independent,
        sourceThreadId: threadId,
        decision: "send",
        botId: BotId.make("bot-b"),
      }),
    ).toEqual({ status: "sent", threadId: homeThreadId });
    sent.pop();
    expect(
      (yield* actions
        .decideOffer({ receipt: takeback, sourceThreadId: threadId, decision: "send", botId })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    yield* sql`UPDATE bot_thread_coordination SET bot_id = ${botId}, revision = 5 WHERE thread_id = ${threadId}`;
    expect(
      (yield* actions
        .decideOffer({ receipt: takeback, sourceThreadId: threadId, decision: "send", botId })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    const [legacyState] = yield* sql<{
      completed_at: number | null;
      error: string | null;
    }>`SELECT completed_at, error FROM bot_action_store WHERE receipt = ${legacy}`;
    expect(legacyState?.completed_at).not.toBeNull();
    expect(legacyState?.error).toBeNull();
    const [rejectedLegacyState] = yield* sql<{
      completed_at: number | null;
      error: string | null;
    }>`SELECT completed_at, error FROM bot_action_store WHERE receipt = ${legacyRejected}`;
    expect(rejectedLegacyState?.completed_at).not.toBeNull();
    expect(rejectedLegacyState?.error).toBe(
      "The earlier Bot send was not accepted for the expected target.",
    );
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'rolled_back' WHERE run_id = 'run-stale'`;
    expect(
      (yield* actions
        .decideOffer({ receipt: staleReceipt, sourceThreadId: threadId, decision: "send", botId })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    expect(
      (yield* actions
        .decideOffer({
          receipt,
          sourceThreadId: threadId,
          decision: "send",
          botId: BotId.make("other"),
        })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    expect(
      yield* actions.decideOffer({ receipt, sourceThreadId: threadId, decision: "send", botId }),
    ).toEqual({ status: "sent", threadId: homeThreadId });
    yield* sql`UPDATE bot_offers SET result_json = NULL WHERE receipt = ${receipt}`;
    const [offerRow] = yield* sql<{
      command_id: string;
    }>`SELECT command_id FROM bot_offers WHERE receipt = ${receipt}`;
    const offerCommandId = offerRow!.command_id;
    yield* sql`INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type) VALUES (${offerCommandId}, 'thread', ${homeThreadId}, '2026-01-01', 1, 'rejected', 'message.dispatch')`;
    const recovered = yield* makeBotActions({
      profiles,
      rooms: {} as Effect.Success<ReturnType<typeof makeBotRooms>>,
      native: {
        hasReceipt: () => Effect.succeed(true),
        send: () => Effect.die("replay must not send"),
      } as unknown as Effect.Success<typeof makeBotThreads>,
      work: {} as Effect.Success<ReturnType<typeof makeBotWork>>,
      scheduled: {} as ScheduledTasks.ScheduledTaskService["Service"],
    });
    expect(
      (yield* recovered
        .decideOffer({ receipt, sourceThreadId: threadId, decision: "send", botId })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    yield* sql`UPDATE orchestration_command_receipts SET status = 'accepted', aggregate_id = 'wrong' WHERE command_id = ${offerCommandId}`;
    expect(
      (yield* recovered
        .decideOffer({ receipt, sourceThreadId: threadId, decision: "send", botId })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    yield* sql`UPDATE orchestration_command_receipts SET aggregate_id = ${homeThreadId}, command_type = 'other' WHERE command_id = ${offerCommandId}`;
    expect(
      (yield* recovered
        .decideOffer({ receipt, sourceThreadId: threadId, decision: "send", botId })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    yield* sql`UPDATE orchestration_command_receipts SET command_type = 'message.dispatch' WHERE command_id = ${offerCommandId}`;
    expect(
      yield* recovered.decideOffer({ receipt, sourceThreadId: threadId, decision: "send", botId }),
    ).toEqual({ status: "sent", threadId: homeThreadId });
    expect(
      (yield* recovered
        .decideOffer({ receipt, sourceThreadId: ThreadId.make("other"), decision: "send", botId })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    expect(
      yield* actions.decideOffer({ receipt, sourceThreadId: threadId, decision: "send", botId }),
    ).toEqual({ status: "sent", threadId: homeThreadId });
    const [saved] = yield* sql<{
      result_json: string;
    }>`SELECT result_json FROM bot_offers WHERE receipt = ${receipt}`;
    yield* sql`UPDATE bot_offers SET result_json = 'not json' WHERE receipt = ${receipt}`;
    expect(
      (yield* actions
        .decideOffer({ receipt, sourceThreadId: threadId, decision: "send", botId })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    yield* sql`UPDATE bot_offers SET result_json = ${saved!.result_json} WHERE receipt = ${receipt}`;
    yield* sql`UPDATE bot_offers SET offer_json = 'not json' WHERE receipt = ${staleReceipt}`;
    expect((yield* actions.offers).some((offer) => offer.receipt === staleReceipt)).toBe(false);
    expect(
      (yield* actions
        .decideOffer({ receipt: staleReceipt, sourceThreadId: threadId, decision: "reject" })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    expect(sent).toHaveLength(1);
    expect((sent[0] as { text: string }).text).toBe("from ok run");
    yield* seedRun("run-ordinary-proposal", "completed", "default");
    yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_set(payload_json, '$.text', 'Create a Bot') WHERE message_id = 'msg-run-ordinary-proposal'`;
    const proposalRequest =
      '{"type":"propose_bot","handle":"helper","displayName":"Helper","purpose":"Help"}';
    yield* seedRun("run-proposal-changed", "completed", "default");
    const changedProposal = yield* actions.stage({
      threadId,
      providerSessionId: "session",
      request: proposalRequest,
      stagedRunId: RunId.make("run-proposal-changed"),
    });
    ownerBinding = true;
    yield* actions.reconcile(threadId);
    expect((yield* actions.offers).some((offer) => offer.receipt === changedProposal)).toBe(false);
    ownerBinding = false;
    yield* sql`DELETE FROM bot_action_store WHERE receipt = ${changedProposal}`;
    const ordinaryProposal = yield* actions.stage({
      threadId,
      providerSessionId: "session",
      request: proposalRequest,
      stagedRunId: RunId.make("run-ordinary-proposal"),
    });
    yield* actions.reconcile(threadId);
    expect((yield* actions.offers).some((offer) => offer.receipt === ordinaryProposal)).toBe(true);
    const createProposal = {
      receipt: ordinaryProposal,
      sourceThreadId: threadId,
      decision: "create" as const,
      profile: {
        handle: "newhelper",
        displayName: "Helper",
        purpose: "Help",
        avatar: "",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        runtimeMode: "full-access" as const,
      },
    };
    yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_set(payload_json, '$.creationSource', 'mcp') WHERE message_id = 'msg-run-ordinary-proposal'`;
    expect((yield* actions.decideOffer(createProposal).pipe(Effect.result))._tag).toBe("Failure");
    yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_set(payload_json, '$.creationSource', 'mobile') WHERE message_id = 'msg-run-ordinary-proposal'`;
    expect((yield* actions.offers).some((offer) => offer.receipt === ordinaryProposal)).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_run_attempts SET payload_json = json_set(payload_json, '$.startedModes.interactionMode', 'plan') WHERE run_id = 'run-ordinary-proposal'`;
    expect((yield* actions.decideOffer(createProposal).pipe(Effect.result))._tag).toBe("Failure");
    yield* sql`UPDATE orchestration_v2_projection_run_attempts SET payload_json = json_set(payload_json, '$.startedModes.interactionMode', 'default') WHERE run_id = 'run-ordinary-proposal'`;
    for (const payload of [
      '{"guestShare":{"id":"share"}}',
      '{"linkOrigin":{"sessionId":"remote"}}',
      '{"handoff":{"state":"departed"}}',
    ]) {
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${payload} WHERE thread_id = ${threadId}`;
      expect((yield* actions.offers).some((offer) => offer.receipt === ordinaryProposal)).toBe(
        false,
      );
      expect((yield* actions.decideOffer(createProposal).pipe(Effect.result))._tag).toBe("Failure");
      expect(
        (yield* actions
          .stage({ threadId, providerSessionId: "session", request: proposalRequest })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
    }
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{}' WHERE thread_id = ${threadId}`;
    ownerBinding = true;
    expect((yield* actions.decideOffer(createProposal).pipe(Effect.result))._tag).toBe("Failure");
    ownerBinding = false;
    yield* sql`UPDATE orchestration_v2_projection_threads SET project_id = 'other' WHERE thread_id = ${threadId}`;
    expect((yield* actions.decideOffer(createProposal).pipe(Effect.result))._tag).toBe("Failure");
    yield* sql`UPDATE orchestration_v2_projection_threads SET project_id = 'project' WHERE thread_id = ${threadId}`;
    expect(yield* actions.decideOffer(createProposal)).toEqual({
      status: "created",
      botId: BotId.make("created"),
    });
    yield* sql`DELETE FROM bot_offers WHERE receipt = ${ordinaryProposal}`;
    yield* sql`DELETE FROM bot_action_store WHERE receipt = ${ordinaryProposal}`;
    ownerBinding = true;
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{"guestShare":{"id":"share"}}' WHERE thread_id = ${threadId}`;
    expect(
      (yield* actions
        .stage({ threadId, providerSessionId: "session", request: proposalRequest })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{}' WHERE thread_id = ${threadId}`;
    const scheduleOfferReceipt = yield* actions.stage({
      threadId,
      providerSessionId: "session",
      stagedRunId: RunId.make("run-schedule-offer"),
      request: JSON.stringify({
        type: "create_schedule",
        title: "Report",
        prompt: "Summarize",
        enabled: true,
        target: { type: "current_home" },
        schedule: { type: "webhook" },
      }),
    });
    const memoryOfferReceipt = yield* actions.stage({
      threadId,
      providerSessionId: "session",
      stagedRunId: RunId.make("run-memory-offer"),
      request: JSON.stringify({ type: "propose_memory", text: "Remember this" }),
    });
    yield* actions.reconcile(threadId);
    expect(sent).toHaveLength(1);
    for (const payload of ['{"guestShare":{"id":"share"}}']) {
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${payload} WHERE thread_id = ${threadId}`;
      expect((yield* actions.offers).some((offer) => offer.receipt === scheduleOfferReceipt)).toBe(
        false,
      );
      expect(
        (yield* actions
          .decideOffer({
            receipt: scheduleOfferReceipt,
            sourceThreadId: threadId,
            decision: "schedule",
            botId,
          })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
    }
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{}' WHERE thread_id = ${threadId}`;
    yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_set(payload_json, '$.context', json('{"version":1,"records":[],"guest":{"shareId":"share","guestMessageId":"guest","name":"Visitor","text":"please"}}')) WHERE message_id = 'msg-run-schedule-offer'`;
    expect((yield* actions.offers).some((offer) => offer.receipt === scheduleOfferReceipt)).toBe(
      false,
    );
    expect(
      (yield* actions
        .decideOffer({
          receipt: scheduleOfferReceipt,
          sourceThreadId: threadId,
          decision: "schedule",
          botId,
        })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_remove(payload_json, '$.context') WHERE message_id = 'msg-run-schedule-offer'`;
    const staleMemory = yield* actions.stage({
      threadId,
      providerSessionId: "session",
      stagedRunId: RunId.make("run-memory-stale"),
      request: '{"type":"propose_memory","text":"Stale"}',
    });
    const raceMemory = yield* actions.stage({
      threadId,
      providerSessionId: "session",
      stagedRunId: RunId.make("run-memory-race"),
      request: '{"type":"propose_memory","text":"Race"}',
    });
    yield* actions.reconcile(threadId);
    memoryRevision = "r2";
    expect(
      (yield* actions
        .decideOffer({
          receipt: staleMemory,
          sourceThreadId: threadId,
          decision: "remember",
          botId,
        })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    const [staleRow] = yield* sql<{
      decision_json: string | null;
    }>`SELECT decision_json FROM bot_offers WHERE receipt = ${staleMemory}`;
    expect(staleRow?.decision_json).toBeNull();
    expect(
      yield* actions.decideOffer({
        receipt: staleMemory,
        sourceThreadId: threadId,
        decision: "reject",
      }),
    ).toEqual({ status: "rejected" });
    memoryRevision = "r1";
    conflictOnRemember = true;
    expect(
      (yield* actions
        .decideOffer({ receipt: raceMemory, sourceThreadId: threadId, decision: "remember", botId })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    conflictOnRemember = false;
    expect(
      yield* actions.decideOffer({
        receipt: raceMemory,
        sourceThreadId: threadId,
        decision: "reject",
      }),
    ).toEqual({ status: "rejected" });
    memoryRevision = "r1";
    expect(
      (yield* actions.offers).find((offer) => offer.receipt === scheduleOfferReceipt)?.type,
    ).toBe("create_schedule");
    expect(
      (yield* actions.offers).find((offer) => offer.receipt === memoryOfferReceipt)?.type,
    ).toBe("propose_memory");
    expect(
      (yield* actions
        .decideOffer({
          receipt: memoryOfferReceipt,
          sourceThreadId: threadId,
          decision: "remember",
          botId: BotId.make("bot-b"),
        })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    ownerBinding = false;
    expect(
      (yield* actions
        .decideOffer({
          receipt: memoryOfferReceipt,
          sourceThreadId: threadId,
          decision: "remember",
          botId,
        })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    ownerBinding = true;
    expect(
      yield* actions.decideOffer({
        receipt: memoryOfferReceipt,
        sourceThreadId: threadId,
        decision: "remember",
        botId,
      }),
    ).toEqual({ status: "remembered", botId });
    expect(
      yield* actions.decideOffer({
        receipt: memoryOfferReceipt,
        sourceThreadId: threadId,
        decision: "remember",
        botId,
      }),
    ).toEqual({ status: "remembered", botId });
    expect(sent.filter((entry) => entry === "Remember this")).toHaveLength(1);
    yield* sql`UPDATE bot_offers SET result_json = NULL WHERE receipt = ${memoryOfferReceipt}`;
    ownerBinding = false;
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'rolled_back' WHERE run_id = 'run-memory-offer'`;
    expect(
      yield* actions.decideOffer({
        receipt: memoryOfferReceipt,
        sourceThreadId: threadId,
        decision: "remember",
        botId,
      }),
    ).toEqual({ status: "remembered", botId });
    expect(sent.filter((entry) => entry === "Remember this")).toHaveLength(1);
    ownerBinding = true;
    expect(
      yield* actions.decideOffer({
        receipt: scheduleOfferReceipt,
        sourceThreadId: threadId,
        decision: "reject",
      }),
    ).toEqual({ status: "rejected" });
    expect(
      (yield* actions
        .decideOffer({
          receipt: scheduleOfferReceipt,
          sourceThreadId: threadId,
          decision: "schedule",
          botId,
        })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    const proposal = yield* actions.stage({
      threadId,
      providerSessionId: "session",
      request: '{"type":"propose_bot","handle":"helper","displayName":"Helper","purpose":"Help"}',
      stagedRunId: RunId.make("run-propose"),
    });
    yield* actions.reconcile(threadId);
    const proposalOffer = (yield* actions.offers).find((offer) => offer.receipt === proposal);
    expect(proposalOffer?.type).toBe("propose_bot");
    if (proposalOffer?.type !== "propose_bot") return;
    yield* sql`UPDATE bot_action_store SET coordination_marker = NULL WHERE receipt = ${proposal}`;
    expect((yield* actions.offers).some((offer) => offer.receipt === proposal)).toBe(true);
    ownerBinding = false;
    expect((yield* actions.offers).some((offer) => offer.receipt === proposal)).toBe(false);
    ownerBinding = true;
    expect(
      (yield* actions
        .decideOffer({
          receipt: proposal,
          sourceThreadId: threadId,
          decision: "create",
          profile: {
            handle: "alice",
            displayName: "Alice",
            purpose: "collision",
            avatar: "",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            runtimeMode: "full-access",
          },
        })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    const [proposalRow] = yield* sql<{
      decision_json: string | null;
    }>`SELECT decision_json FROM bot_offers WHERE receipt = ${proposal}`;
    expect(proposalRow?.decision_json).toBeNull();
    const rejectedProposal = yield* actions.stage({
      threadId,
      providerSessionId: "session",
      request: '{"type":"propose_bot","handle":"helper","displayName":"Helper","purpose":"Help"}',
      stagedRunId: RunId.make("run-propose-reject"),
    });
    yield* actions.reconcile(threadId);
    expect(
      (yield* actions
        .decideOffer({
          receipt: rejectedProposal,
          sourceThreadId: threadId,
          decision: "create",
          profile: {
            handle: "alice",
            displayName: "Alice",
            purpose: "collision",
            avatar: "",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            runtimeMode: "full-access",
          },
        })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    expect(
      yield* actions.decideOffer({
        receipt: rejectedProposal,
        sourceThreadId: threadId,
        decision: "reject",
      }),
    ).toEqual({ status: "rejected" });
    expect(
      yield* actions.decideOffer({
        receipt: proposal,
        sourceThreadId: threadId,
        decision: "create",
        profile: {
          handle: "edited",
          displayName: "Edited",
          purpose: "Owner edited",
          avatar: "",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          runtimeMode: "full-access",
        },
      }),
    ).toEqual({ status: "created", botId: BotId.make("created") });
    const [createdOffer] = yield* sql<{
      command_id: string;
      decision_json: string;
    }>`SELECT command_id, decision_json FROM bot_offers WHERE receipt = ${proposal}`;
    yield* sql`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at) VALUES ('created', ${createdOffer!.command_id}, 'edited', 'Edited', '', 'Owner edited', '{}', 'full-access', '2026-01-01')`;
    yield* sql`UPDATE bot_offers SET result_json = NULL WHERE receipt = ${proposal}`;
    expect(
      yield* actions.decideOffer({
        receipt: proposal,
        sourceThreadId: threadId,
        decision: "create",
        profile: {
          handle: "edited",
          displayName: "Edited",
          purpose: "Owner edited",
          avatar: "",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          runtimeMode: "full-access",
        },
      }),
    ).toEqual({ status: "created", botId: BotId.make("created") });
    ownerBinding = false;
    const expiring = yield* actions.stage({
      threadId,
      providerSessionId: "session",
      request: '{"type":"ask_bot","handle":"alice","text":"expire"}',
      stagedRunId: RunId.make("run-expire"),
    });
    yield* actions.reconcile(threadId);
    yield* TestClock.adjust("24 hours");
    expect(
      (yield* actions
        .decideOffer({ receipt: expiring, sourceThreadId: threadId, decision: "send", botId })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    const remaining = yield* sql<{ request: string; run_id: string | null; error: string | null }>`
      SELECT request, run_id, error FROM bot_action_store ORDER BY rowid
    `;
    expect(remaining.map((row) => [row.request, row.run_id, row.error])).toEqual([
      ['{"type":"ask_bot","handle":"alice","text":"legacy"}', "run-legacy", null],
      [
        '{"type":"ask_bot","handle":"alice","text":"legacy rejected"}',
        "run-legacy-rejected",
        "The earlier Bot send was not accepted for the expected target.",
      ],
      ['{"type":"ask_bot","handle":"alice","text":"from ok run"}', "run-ok", null],
      [
        '{"type":"ask_bot","handle":"alice","text":"from plan run"}',
        "run-plan",
        "The source run does not allow Bot actions.",
      ],
      ['{"type":"ask_bot","handle":"alice","text":"stale"}', "run-stale", null],
      ['{"type":"ask_bot","handle":"alice","text":"missing direct receipt"}', null, null],
      [
        '{"type":"ask_bot","handle":"alice","text":"before proof"}',
        "run-before-proof",
        "The coordination has changed.",
      ],
      [
        '{"type":"ask_bot","handle":"bob","text":"independent before proof"}',
        "run-independent-before-proof",
        null,
      ],
      ['{"type":"ask_bot","handle":"alice","text":"coordinator offer"}', "run-takeback", null],
      ['{"type":"ask_bot","handle":"bob","text":"independent"}', "run-independent", null],
      [
        '{"type":"create_schedule","title":"Report","prompt":"Summarize","enabled":true,"target":{"type":"current_home"},"schedule":{"type":"webhook"}}',
        "run-schedule-offer",
        null,
      ],
      ['{"type":"propose_memory","text":"Remember this"}', "run-memory-offer", null],
      ['{"type":"propose_memory","text":"Stale"}', "run-memory-stale", null],
      ['{"type":"propose_memory","text":"Race"}', "run-memory-race", null],
      [
        '{"type":"propose_bot","handle":"helper","displayName":"Helper","purpose":"Help"}',
        "run-propose",
        null,
      ],
      [
        '{"type":"propose_bot","handle":"helper","displayName":"Helper","purpose":"Help"}',
        "run-propose-reject",
        null,
      ],
      ['{"type":"ask_bot","handle":"alice","text":"expire"}', "run-expire", null],
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
