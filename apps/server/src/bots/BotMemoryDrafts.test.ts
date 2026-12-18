import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  BotId,
  BotError,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import profilesMigration from "../persistence/Migrations/132_BotProfiles.ts";
import workMigration from "../persistence/Migrations/134_BotWork.ts";
import actionsMigration from "../persistence/Migrations/137_BotActionStore.ts";
import instructionsMigration from "../persistence/Migrations/148_BotWorkerReservations.ts";
import archiveMigration from "../persistence/Migrations/149_BotArchive.ts";
import operationsMigration from "../persistence/Migrations/152_BotOperations.ts";
import { queuedActionsMigration } from "../persistence/Migrations/158_BotWorkerQueue.ts";
import workerResults from "../persistence/Migrations/160_BotWorkerResults.ts";
import { memoryDraftMigration } from "../persistence/Migrations/BotMemoryDraftSchema.ts";
import { invalidateMemoryDrafts, makeBotMemoryDrafts } from "./BotMemoryDrafts.ts";
import { makeBotHome } from "./BotHome.ts";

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
      yield* sql`CREATE TABLE scheduled_tasks (task_id TEXT PRIMARY KEY, title TEXT, prompt TEXT, enabled INTEGER, schedule_json TEXT, project_id TEXT, thread_id TEXT, thread_mode TEXT, workspace_strategy_json TEXT, model_selection_json TEXT, runtime_mode TEXT, interaction_mode TEXT, created_by TEXT, creation_source TEXT)`;
      yield* sql`CREATE TABLE bot_schedule_bindings (task_id TEXT PRIMARY KEY, bot_id TEXT, target_type TEXT, target_thread_id TEXT, result_thread_id TEXT, missed_run_policy TEXT, action TEXT)`;
      yield* memoryDraftMigration;
      yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT, payload_json TEXT, requested_at TEXT, provider_thread_id TEXT)`;
      yield* workerResults;
      yield* sql`CREATE TABLE orchestration_v2_projection_provider_turns (provider_turn_id TEXT, thread_id TEXT, provider_thread_id TEXT, run_attempt_id TEXT, ordinal INTEGER, status TEXT, payload_json TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT, thread_id TEXT, run_id TEXT, provider_turn_id TEXT, ordinal INTEGER, type TEXT, status TEXT, payload_json TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_messages (message_id TEXT, thread_id TEXT, run_id TEXT, role TEXT, created_at TEXT, updated_at TEXT, payload_json TEXT)`;
      yield* sql`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at, policy_json) VALUES ('bot', 'bot', 'bot', 'Bot', '', '', '{}', 'full-access', 'now', '{"inspections":true}'), ('other', 'other', 'other', 'Other', '', '', '{}', 'full-access', 'now', '{"inspections":true}')`;
      yield* sql`INSERT INTO projection_projects VALUES ('private-project', NULL, NULL), ('bot-home:bot', NULL, NULL)`;
      yield* sql`INSERT INTO bot_project_grants VALUES ('bot', 'private-project', 'direct'), ('other', 'private-project', 'direct')`;
      yield* sql`INSERT INTO bot_work VALUES ('work', 'work', 'bot', 'private-project', '{"title":"SECRET PROJECT TITLE","status":"open"}'), ('other-work', 'other-work', 'other', 'private-project', '{"title":"OTHER SECRET","status":"open"}')`;
      yield* sql`INSERT INTO scheduled_tasks VALUES ('task', 'Memory', 'metadata', 1, '{"type":"fixed_time"}', 'home', NULL, NULL, '{}', '{}', 'full-access', 'default', 'user', 'web')`;
      yield* sql`INSERT INTO bot_schedule_bindings VALUES ('task', 'bot', 'thread', 'chat', NULL, 'latest', 'propose_memory')`;
      const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const home = yield* makeBotHome(root);
      yield* home.ensure("bot", "");
      const mapHomeError = () =>
        new BotError({ reason: "unavailable", detail: "Home unavailable" });
      const readMemory = () => home.read("bot", "MEMORY.md");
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
          Effect.succeed({ threadId, projectId: ProjectId.make("bot-home:bot") }),
        readHome: ({ botId, file }) => home.read(botId, file).pipe(Effect.mapError(mapHomeError)),
        rememberLocked: (botId, text, revision, commandId) =>
          home.remember(botId, text, revision, commandId).pipe(Effect.mapError(mapHomeError)),
        hasRemembered: (botId, text, revision, commandId) =>
          home.hasRemembered(botId, text, revision, commandId).pipe(Effect.mapError(mapHomeError)),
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
        expect((yield* readMemory()).content).toBe("# Memory\n");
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
        expect((yield* readMemory()).content).toBe("# Memory\n");
        yield* drafts.propose(input);
        expect(yield* drafts.read()).toEqual([]);
        yield* drafts.propose({ ...input, occurrenceId: "third" });
        const [fresh] = yield* drafts.read();
        if (fresh === undefined) return yield* Effect.die("missing fresh draft");
        const save = { ...decision, receipt: fresh.receipt };
        expect(yield* drafts.decide(save)).toEqual({ status: "remembered", botId: input.botId });
        expect(yield* drafts.decide(save)).toEqual({ status: "remembered", botId: input.botId });
        yield* sql`UPDATE bot_memory_drafts SET evidence = json_extract(evidence, '$[0]') WHERE receipt = ${fresh.receipt}`;
        const saved = yield* readMemory();
        expect(saved.content.match(/When delegated/g)).toHaveLength(1);
        expect(saved.previous?.content).toBe("# Memory\n");
        yield* drafts.propose({ ...input, occurrenceId: "fourth" });
        expect(yield* drafts.read()).toEqual([]);
        yield* home.save("bot", "MEMORY.md", saved.previous!.content, saved.revision);
        yield* drafts.propose({ ...input, occurrenceId: "fourth" });
        expect(yield* drafts.read()).toEqual([]);
        yield* drafts.propose({ ...input, occurrenceId: "fifth" });
        expect(yield* drafts.read()).toHaveLength(0);
        yield* sql`INSERT INTO bot_work_events VALUES ('event-1', 'work', '{}')`;
        yield* drafts.propose({ ...input, occurrenceId: "changed-evidence" });
        const [revisionDraft] = yield* drafts.read();
        if (revisionDraft === undefined) return yield* Effect.die("missing revision draft");
        const beforeEdit = yield* readMemory();
        yield* home.save("bot", "MEMORY.md", "externally-edited", beforeEdit.revision);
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

        yield* sql`INSERT INTO scheduled_tasks VALUES ('auto', 'Auto', 'metadata', 1, '{"type":"fixed_time"}', 'bot-home:bot', NULL, NULL, '{}', '{}', 'full-access', 'default', 'user', 'web')`;
        yield* sql`INSERT INTO bot_schedule_bindings VALUES ('auto', 'bot', 'thread', 'chat', NULL, 'skip', 'auto_save_memory')`;
        const automatic = { ...input, taskId: ScheduledTaskId.make("auto"), automatic: true };
        yield* sql`INSERT INTO bot_work_events VALUES ('event-2', 'work', '{}')`;
        yield* sql`INSERT INTO bot_work VALUES ('second-work', 'second-work', 'bot', 'private-project', '{"title":"SECOND SECRET","status":"open"}')`;
        yield* drafts.propose({ ...input, occurrenceId: "manual-existing" });
        const [manual] = yield* drafts.read();
        if (manual === undefined) return yield* Effect.die("missing pending manual draft");
        yield* sql`INSERT INTO bot_memory_drafts (receipt, task_id, bot_id, thread_id, evidence, text, revision, expires_at, state, invalidated)
          SELECT 'inaccessible', task_id, 'other', thread_id, evidence, text, revision, 0, 'saving', 1 FROM bot_memory_drafts WHERE receipt = ${manual.receipt}`;
        expect((yield* drafts.read()).map((item) => item.receipt)).toEqual([manual.receipt]);
        const [inaccessible] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_memory_drafts WHERE receipt = 'inaccessible'`;
        expect(inaccessible?.state).toBe("saving");
        const beforeAuto = yield* readMemory();
        yield* drafts.propose({ ...automatic, occurrenceId: "blocked-pending" });
        expect((yield* readMemory()).content).toBe(beforeAuto.content);
        expect((yield* drafts.read()).map((item) => item.receipt)).toEqual([manual.receipt]);
        yield* drafts.decide({ ...decision, receipt: manual.receipt, decision: "discard_draft" });
        yield* drafts.propose({ ...automatic, occurrenceId: "blocked-discarded" });
        expect((yield* readMemory()).content).toBe(beforeAuto.content);

        yield* sql`INSERT INTO bot_work_events VALUES ('event-3', 'work', '{}')`;
        yield* drafts.propose({ ...automatic, occurrenceId: "blocked-pending" });
        expect((yield* readMemory()).content).toBe(beforeAuto.content);
        yield* drafts.propose({ ...automatic, occurrenceId: "auto-save" });
        const autoSaved = yield* readMemory();
        expect(autoSaved.content).toContain("When delegated work is idle");
        expect(autoSaved.content).not.toContain("SECRET");
        expect(autoSaved.previous?.content).toBe(beforeAuto.content);
        const [autoRow] = yield* sql<{
          receipt: string;
          state: string;
        }>`SELECT receipt, state FROM bot_memory_drafts WHERE task_id = 'auto'`;
        expect(autoRow?.state).toBe("saved");
        const [group] = yield* sql<{
          count: number;
        }>`SELECT json_array_length(evidence) AS count FROM bot_memory_drafts WHERE receipt = ${autoRow?.receipt ?? ""}`;
        expect(group?.count).toBe(2);
        if (autoRow === undefined || autoSaved.previous === undefined)
          return yield* Effect.die("missing saved proof or previous version");
        yield* home.save("bot", "MEMORY.md", autoSaved.previous.content, autoSaved.revision);
        yield* drafts.propose({ ...automatic, occurrenceId: "auto-save" });
        yield* drafts.propose({ ...automatic, occurrenceId: "after-undo" });
        expect((yield* readMemory()).content).toBe(beforeAuto.content);
        yield* sql`UPDATE bot_work SET data = '{"title":"SECOND SECRET","status":"closed"}' WHERE id = 'second-work'`;
        yield* drafts.propose({ ...automatic, occurrenceId: "after-subset" });
        expect((yield* readMemory()).content).toBe(beforeAuto.content);
        yield* sql`UPDATE bot_work SET data = '{"title":"SECOND SECRET","status":"open"}' WHERE id = 'second-work'`;
        yield* sql`UPDATE bot_memory_drafts SET state = 'saving', invalidated = 1 WHERE receipt = ${autoRow.receipt}`;
        expect(yield* drafts.read()).toEqual([]);
        const [reconciled] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_memory_drafts WHERE receipt = ${autoRow.receipt}`;
        expect(reconciled?.state).toBe("saved");

        yield* sql`INSERT INTO bot_work_events VALUES ('event-4', 'work', '{}')`;
        yield* drafts.propose({ ...input, occurrenceId: "uncertain" });
        const [uncertain] = yield* drafts.read();
        if (uncertain === undefined) return yield* Effect.die("missing uncertain draft");
        yield* sql`UPDATE bot_memory_drafts SET state = 'saving' WHERE receipt = ${uncertain.receipt}`;
        yield* drafts.propose({ ...automatic, occurrenceId: "blocked-uncertain" });
        expect((yield* readMemory()).content).toBe(beforeAuto.content);
        yield* sql`UPDATE bot_schedule_bindings SET missed_run_policy = 'latest' WHERE task_id = 'auto'`;
        expect(
          (yield* Effect.result(drafts.propose({ ...automatic, occurrenceId: "bad-policy" })))._tag,
        ).toBe("Failure");
        yield* sql`UPDATE bot_schedule_bindings SET missed_run_policy = 'skip' WHERE task_id = 'auto'`;
        yield* sql`UPDATE scheduled_tasks SET creation_source = 'template' WHERE task_id = 'auto'`;
        expect(
          (yield* Effect.result(drafts.propose({ ...automatic, occurrenceId: "bad-source" })))._tag,
        ).toBe("Failure");
        expect(
          (yield* Effect.result(
            drafts.propose({ ...automatic, automatic: false, occurrenceId: "bad-action" }),
          ))._tag,
        ).toBe("Failure");
        yield* sql`UPDATE bot_schedule_bindings SET action = 'auto_save_memory' WHERE task_id = 'task'`;
        expect(yield* drafts.read()).toEqual([]);
      });
    }).pipe(Effect.provide([NodeSqliteClient.layer({ filename: ":memory:" }), NodeServices.layer])),
);
