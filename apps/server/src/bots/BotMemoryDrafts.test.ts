import { expect, it } from "@effect/vitest";
import {
  BotId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import profilesMigration from "../persistence/Migrations/132_BotProfiles.ts";
import workMigration from "../persistence/Migrations/134_BotWork.ts";
import actionsMigration from "../persistence/Migrations/137_BotActionStore.ts";
import instructionsMigration from "../persistence/Migrations/148_BotWorkerReservations.ts";
import archiveMigration from "../persistence/Migrations/149_BotArchive.ts";
import operationsMigration from "../persistence/Migrations/152_BotOperations.ts";
import { queuedActionsMigration } from "../persistence/Migrations/158_BotWorkerQueue.ts";
import { memoryDraftMigration } from "../persistence/Migrations/BotMemoryDraftSchema.ts";
import { invalidateMemoryDrafts, makeBotMemoryDrafts } from "./BotMemoryDrafts.ts";

it.effect(
  "only confirms current authorized evidence and reconciles a repeated owner decision",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* profilesMigration;
      yield* workMigration;
      yield* actionsMigration;
      yield* queuedActionsMigration;
      yield* instructionsMigration;
      yield* archiveMigration;
      yield* operationsMigration;
      yield* sql`CREATE TABLE scheduled_tasks (task_id TEXT PRIMARY KEY, title TEXT, prompt TEXT, enabled INTEGER, schedule_json TEXT, project_id TEXT, thread_id TEXT, thread_mode TEXT, workspace_strategy_json TEXT, model_selection_json TEXT, runtime_mode TEXT, interaction_mode TEXT)`;
      yield* sql`CREATE TABLE bot_schedule_bindings (task_id TEXT PRIMARY KEY, bot_id TEXT, target_type TEXT, target_thread_id TEXT, result_thread_id TEXT, missed_run_policy TEXT, action TEXT)`;
      yield* memoryDraftMigration;
      yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT, payload_json TEXT, requested_at TEXT, provider_thread_id TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_provider_turns (provider_turn_id TEXT, thread_id TEXT, provider_thread_id TEXT, run_attempt_id TEXT, ordinal INTEGER, status TEXT, payload_json TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT, thread_id TEXT, run_id TEXT, provider_turn_id TEXT, ordinal INTEGER, type TEXT, status TEXT, payload_json TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_messages (message_id TEXT, thread_id TEXT, run_id TEXT, role TEXT, created_at TEXT, updated_at TEXT, payload_json TEXT)`;
      yield* sql`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at, policy_json) VALUES ('bot', 'bot', 'bot', 'Bot', '', '', '{}', 'full-access', 'now', '{"inspections":true}'), ('other', 'other', 'other', 'Other', '', '', '{}', 'full-access', 'now', '{"inspections":true}')`;
      yield* sql`INSERT INTO projection_projects VALUES ('private-project', NULL, NULL)`;
      yield* sql`INSERT INTO bot_project_grants VALUES ('bot', 'private-project', 'direct'), ('other', 'private-project', 'direct')`;
      yield* sql`INSERT INTO bot_work VALUES ('work', 'work', 'bot', 'private-project', '{"title":"SECRET PROJECT TITLE","status":"open"}'), ('other-work', 'other-work', 'other', 'private-project', '{"title":"OTHER SECRET","status":"open"}')`;
      yield* sql`INSERT INTO scheduled_tasks VALUES ('task', 'Memory', 'metadata', 1, '{"type":"fixed_time"}', 'home', NULL, NULL, '{}', '{}', 'full-access', 'default')`;
      yield* sql`INSERT INTO bot_schedule_bindings VALUES ('task', 'bot', 'thread', 'chat', NULL, 'latest', 'propose_memory')`;
      let content = "# Memory\n";
      let revision = "initial";
      let remembered = false;
      const drafts = yield* makeBotMemoryDrafts({
        requireEnabled: Effect.void,
        requireActive: (botId) =>
          Effect.succeed({
            id: botId,
            handle: "bot",
            displayName: "Bot",
            avatar: "",
            purpose: "",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
            runtimeMode: "full-access",
            paused: false,
            homeThreadId: null,
            createdAt: "2026-01-01T00:00:00.000Z",
          }),
        getLiveChat: (_botId, threadId) =>
          Effect.succeed({ threadId, projectId: ProjectId.make("home") }),
        readHome: () => Effect.sync(() => ({ content, revision })),
        rememberLocked: (_bot, text) =>
          Effect.sync(() => {
            content += text;
            revision = "changed";
            remembered = true;
          }),
        hasRemembered: () => Effect.sync(() => remembered),
      });
      yield* Effect.gen(function* () {
        const input = {
          taskId: ScheduledTaskId.make("task"),
          botId: BotId.make("bot"),
          threadId: ThreadId.make("chat"),
          occurrenceId: "first",
        };
        yield* drafts.propose(input);
        const [review] = yield* drafts.read();
        expect(review?.type).toBe("memory_draft");
        expect(JSON.stringify(review)).not.toContain("SECRET");
        expect(content).toBe("# Memory\n");
        if (review === undefined) return yield* Effect.die("missing draft");
        yield* drafts.propose({ ...input, occurrenceId: "second" });
        expect(yield* drafts.read()).toHaveLength(1);
        const decision = {
          receipt: review.receipt,
          sourceThreadId: input.threadId,
          botId: input.botId,
          decision: "save_draft" as const,
        };
        yield* sql`DELETE FROM bot_project_grants WHERE bot_id = 'bot'`;
        yield* sql`INSERT INTO bot_project_grants VALUES ('bot', 'private-project', 'direct')`;
        expect((yield* Effect.result(drafts.decide(decision)))._tag).toBe("Failure");
        expect(content).toBe("# Memory\n");
        yield* drafts.propose(input);
        expect(yield* drafts.read()).toEqual([]);
        yield* drafts.propose({ ...input, occurrenceId: "third" });
        const [fresh] = yield* drafts.read();
        if (fresh === undefined) return yield* Effect.die("missing fresh draft");
        const save = { ...decision, receipt: fresh.receipt };
        expect(yield* drafts.decide(save)).toEqual({ status: "remembered", botId: input.botId });
        expect(yield* drafts.decide(save)).toEqual({ status: "remembered", botId: input.botId });
        expect(content.match(/When delegated/g)).toHaveLength(1);
        yield* drafts.propose({ ...input, occurrenceId: "fourth" });
        expect(yield* drafts.read()).toEqual([]);
        content = "# Memory\n";
        revision = "another";
        yield* drafts.propose({ ...input, occurrenceId: "fourth" });
        expect(yield* drafts.read()).toEqual([]);
        yield* drafts.propose({ ...input, occurrenceId: "fifth" });
        expect(yield* drafts.read()).toHaveLength(1);
        const [revisionDraft] = yield* drafts.read();
        if (revisionDraft === undefined) return yield* Effect.die("missing revision draft");
        revision = "externally-edited";
        expect(
          (yield* Effect.result(drafts.decide({ ...decision, receipt: revisionDraft.receipt })))
            ._tag,
        ).toBe("Failure");
        yield* drafts.propose({ ...input, occurrenceId: "sixth" });
        const [expiring] = yield* drafts.read();
        if (expiring === undefined) return yield* Effect.die("missing expiring draft");
        yield* TestClock.adjust("25 hours");
        expect(
          (yield* Effect.result(drafts.decide({ ...decision, receipt: expiring.receipt })))._tag,
        ).toBe("Failure");
        yield* invalidateMemoryDrafts();
        expect(yield* drafts.read()).toEqual([]);
      });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
