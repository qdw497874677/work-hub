import * as NodeUtil from "node:util";

import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  BotError,
  BotId,
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskError,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  SecretRef,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import { makeRun, makeThread } from "../../testkit/PersistenceFixtures.ts";
import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../testkit/ScheduledTaskHarness.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as BotSchedule from "../bots/BotSchedule.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ProcessRunner from "../processRunner.ts";

const isScheduledTaskError = Schema.is(ScheduledTaskError);

it.effect("accepted work events recover once and cannot run after a binding edit", () =>
  Effect.gen(function* () {
    const botId = BotId.make("bot:work-schedule");
    const projectId = ProjectId.make("project:work-schedule");
    const threadId = ThreadId.make("thread:work-schedule");
    const sent = yield* Ref.make<readonly string[]>([]);
    const prompts = yield* Ref.make<readonly string[]>([]);
    const dispatchFailure = yield* Ref.make<Effect.Effect<void> | null>(null);
    const workers = new Map<string, Effect.Effect<void>>();
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
            sendToThread: (input) =>
              Effect.gen(function* () {
                yield* Ref.update(sent, (all) => [...all, input.commandId]);
                yield* Ref.update(prompts, (all) => [...all, input.text]);
                const failure = yield* Ref.get(dispatchFailure);
                if (failure !== null) {
                  yield* failure;
                  return yield* Effect.die("Ambiguous send failure");
                }
                return {} as never;
              }),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.succeed(BotSchedule.BotsForSchedule, {
            requireActive: () => Effect.void,
            openHome: () => Effect.succeed(threadId),
            classifyTarget: () => Effect.succeed(true),
            withAdmission: (effect) => effect,
            findRun: () => Effect.succeed(null),
            hasReceipt: () => Effect.succeed(false),
            sendResult: () => Effect.void,
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
              Effect.gen(function* () {
                const context = yield* Effect.context<R>();
                workers.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
              }),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES (${projectId}, 'Project', '/project', '[]', '2026-01-01', '2026-01-01')`;
      yield* sql`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at) VALUES (${botId}, 'work-bot-create', 'work-bot', 'Bot', '', '', '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', '2026-01-01')`;
      yield* sql`INSERT INTO bot_chats (thread_id, command_id, bot_id, kind, created_at) VALUES (${threadId}, 'work-chat', ${botId}, 'home', '2026-01-01')`;
      yield* sql`INSERT INTO bot_project_grants (bot_id, project_id, mode) VALUES (${botId}, ${projectId}, 'direct')`;
      const unboundInput = {
        id: ScheduledTaskId.make("task:work-schedule"),
        title: "Work",
        prompt: "Run",
        enabled: true,
        schedule: { type: "work_accepted" as const },
        projectId,
        workspaceStrategy: { type: "root" as const },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
      };
      const input = {
        ...unboundInput,
        botSchedule: {
          botId,
          target: { type: "thread" as const, threadId },
          resultTarget: { type: "thread" as const, threadId },
        },
      };
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        assert.equal((yield* service.upsert(unboundInput).pipe(Effect.result))._tag, "Failure");
        assert.equal(
          (yield* service
            .upsert({ ...input, botSchedule: { botId, target: { type: "current_home" } } })
            .pipe(Effect.result))._tag,
          "Failure",
        );
        const { task } = yield* service.upsert(input);
        assert.isNull(task.nextRunAt);
        assert.equal((yield* service.upsert(unboundInput).pipe(Effect.result))._tag, "Failure");
        const timer = { ...input, schedule: { type: "interval" as const, everyMs: 60_000 } };
        assert.equal((yield* service.upsert(timer).pipe(Effect.result))._tag, "Failure");
        assert.equal(
          (yield* service.upsert({ ...timer, expectedBotTrigger: "other" }).pipe(Effect.result))
            ._tag,
          "Failure",
        );
        yield* service.upsert({ ...timer, expectedBotTrigger: "work_accepted" });
        assert.equal(
          (yield* service
            .upsert({ ...input, expectedBotTrigger: "work_accepted" })
            .pipe(Effect.result))._tag,
          "Failure",
        );
        yield* service.upsert({ ...input, expectedBotTrigger: "other" });
        assert.equal(
          (yield* service
            .upsert({
              ...input,
              id: ScheduledTaskId.make("task:missing"),
              expectedBotTrigger: "other",
            })
            .pipe(Effect.result))._tag,
          "Failure",
        );
        assert.equal(
          (yield* service
            .upsert({ ...unboundInput, schedule: { type: "interval", everyMs: 60_000 } })
            .pipe(Effect.result))._tag,
          "Failure",
        );
        assert.equal((yield* service.runNow({ id: task.id }).pipe(Effect.result))._tag, "Failure");
        yield* sql`INSERT INTO bot_work (id, command_id, bot_id, project_id, data) VALUES ('work:1', 'create-work:1', ${botId}, ${projectId}, '{"status":"done","accepted":{"runId":"run:1","revision":"rev:1"}}')`;
        yield* sql`INSERT INTO bot_work_schedule_events (task_id, bot_id, work_id, project_id, proof_run_id, proof_revision, thread_id, result_thread_id, state) VALUES (${task.id}, ${botId}, 'work:1', ${projectId}, 'run:1', 'rev:1', ${threadId}, ${threadId}, 'pending')`;
        yield* workers.get("scheduled-tasks")!;
        yield* workers.get("scheduled-tasks")!;
        assert.deepEqual(yield* Ref.get(sent), [`scheduled-task:${task.id}:work-accepted:1`]);
        assert.deepEqual(yield* Ref.get(prompts), ['Run\n{"workId":"work:1","runId":"run:1"}']);
        const [completed] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_schedule_events WHERE id = 1`;
        assert.equal(completed?.state, "completed");
        yield* sql`INSERT INTO bot_work_schedule_events (task_id, bot_id, work_id, project_id, proof_run_id, proof_revision, thread_id, result_thread_id, state, started_at) VALUES (${task.id}, ${botId}, 'work:1', ${projectId}, 'run:1', 'rev:2', ${threadId}, ${threadId}, 'running', '2026-01-01T00:00:00.000Z')`;
        yield* sql`UPDATE bot_work SET data = '{"status":"done","accepted":{"runId":"run:1","revision":"rev:2"}}' WHERE id = 'work:1'`;
        yield* sql`UPDATE bot_work_schedule_events SET state = 'running' WHERE id = 2`;
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = '2026-01-01T00:00:00.000Z' WHERE task_id = ${task.id}`;
        yield* sql`INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, command_type, status, accepted_at, result_sequence) VALUES (${`scheduled-task:${task.id}:work-accepted:2`}, 'thread', ${threadId}, 'message.dispatch', 'accepted', '2026-01-01', 1)`;
      }).pipe(Effect.provide(layer));
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* workers.get("scheduled-tasks")!;
        assert.lengthOf(yield* Ref.get(sent), 1);
        const [recovered] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_schedule_events WHERE id = 2`;
        assert.equal(recovered?.state, "completed");
        yield* sql`INSERT INTO bot_work_schedule_events (task_id, bot_id, work_id, project_id, proof_run_id, proof_revision, thread_id, state) VALUES (${input.id}, ${botId}, 'work:1', ${projectId}, 'run:1', 'rev:3', ${threadId}, 'pending')`;
        yield* service.setEnabled({ id: input.id, enabled: false });
        yield* service.setEnabled({ id: input.id, enabled: true });
        yield* workers.get("scheduled-tasks")!;
        assert.lengthOf(yield* Ref.get(sent), 1);
        const [invalidated] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_schedule_events WHERE id = 3`;
        assert.equal(invalidated?.state, "failed");
        yield* sql`INSERT INTO bot_work_schedule_events (task_id, bot_id, work_id, project_id, proof_run_id, proof_revision, thread_id, state) VALUES (${input.id}, ${botId}, 'work:1', ${projectId}, 'run:1', 'rev:4', ${threadId}, 'pending')`;
        yield* service.upsert({ ...input, prompt: "Edited" });
        yield* workers.get("scheduled-tasks")!;
        const [edited] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_schedule_events WHERE id = 4`;
        assert.equal(edited?.state, "failed");
        assert.lengthOf(yield* Ref.get(sent), 1);
        yield* sql`UPDATE bot_work SET data = '{"status":"done","accepted":{"runId":"run:5","revision":"rev:5"}}' WHERE id = 'work:1'`;
        yield* sql`INSERT INTO bot_work_schedule_events (task_id, bot_id, work_id, project_id, proof_run_id, proof_revision, thread_id, result_thread_id, state, started_at) VALUES (${input.id}, ${botId}, 'work:1', ${projectId}, 'run:5', 'rev:5', ${threadId}, ${threadId}, 'running', '2026-01-02T00:00:00.000Z')`;
        const message5 = `scheduled-task-message:${input.id}:work-accepted:5`;
        const command5 = `scheduled-task:${input.id}:work-accepted:5`;
        yield* sql`INSERT INTO bot_schedule_results (message_id, task_id, started_at, bot_id, source_thread_id, destination_thread_id, source_command_id, prompt, fresh_context, created_by, creation_source, state) VALUES (${message5}, ${input.id}, '2026-01-02T00:00:00.000Z', ${botId}, ${threadId}, ${threadId}, ${command5}, 'stale', 0, 'user', 'web', 'pending')`;
        yield* service.reconcileBotResults();
        assert.lengthOf(yield* Ref.get(sent), 1);
        yield* workers.get("scheduled-tasks")!;
        assert.deepEqual(yield* Ref.get(sent), [
          `scheduled-task:${input.id}:work-accepted:1`,
          `scheduled-task:${input.id}:work-accepted:5`,
        ]);
        assert.deepEqual(yield* Ref.get(prompts), [
          'Run\n{"workId":"work:1","runId":"run:1"}',
          'Edited\n{"workId":"work:1","runId":"run:5"}',
        ]);
        yield* sql`INSERT INTO bot_work_schedule_events (task_id, bot_id, work_id, project_id, proof_run_id, proof_revision, thread_id, result_thread_id, state) VALUES (${input.id}, ${botId}, 'work:1', ${projectId}, 'run:5', 'rev:6', ${threadId}, ${threadId}, 'pending')`;
        const message6 = `scheduled-task-message:${input.id}:work-accepted:6`;
        yield* sql`INSERT INTO bot_schedule_results (message_id, task_id, started_at, bot_id, source_thread_id, destination_thread_id, source_command_id, prompt, fresh_context, created_by, creation_source, state) VALUES (${message6}, ${input.id}, '2026-01-03T00:00:00.000Z', ${botId}, ${threadId}, ${threadId}, ${`scheduled-task:${input.id}:work-accepted:6`}, 'stale', 0, 'user', 'web', 'pending')`;
        yield* sql`DELETE FROM bot_project_grants WHERE bot_id = ${botId} AND project_id = ${projectId}`;
        yield* service.reconcileBotResults();
        const [revokedResult] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_schedule_results WHERE message_id = ${message6}`;
        assert.equal(revokedResult?.state, "failed");
        yield* workers.get("scheduled-tasks")!;
        const [revoked] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_schedule_events WHERE id = 6`;
        assert.equal(revoked?.state, "failed");
        assert.lengthOf(yield* Ref.get(sent), 2);
        const missingMessage = `scheduled-task-message:${input.id}:work-accepted:999`;
        const deliveredMessage = `scheduled-task-message:${input.id}:work-accepted:1000`;
        yield* sql`INSERT INTO bot_schedule_results (message_id, task_id, started_at, bot_id, source_thread_id, destination_thread_id, source_command_id, prompt, fresh_context, created_by, creation_source, state) VALUES
          (${missingMessage}, ${input.id}, '2026-01-04T00:00:00.000Z', ${botId}, ${threadId}, ${threadId}, ${`scheduled-task:${input.id}:work-accepted:999`}, 'stale', 0, 'user', 'web', 'pending'),
          (${deliveredMessage}, ${input.id}, '2026-01-04T00:00:00.000Z', ${botId}, ${threadId}, ${threadId}, ${`scheduled-task:${input.id}:work-accepted:1000`}, 'stale', 0, 'user', 'web', 'pending')`;
        yield* sql`INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, command_type, status, accepted_at, result_sequence) VALUES (${`bot-schedule-result:${deliveredMessage}`}, 'thread', ${threadId}, 'message.dispatch', 'accepted', '2026-01-01', 1)`;
        yield* service.reconcileBotResults();
        const [missing] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_schedule_results WHERE message_id = ${missingMessage}`;
        const [delivered] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_schedule_results WHERE message_id = ${deliveredMessage}`;
        assert.equal(missing?.state, "failed");
        assert.equal(delivered?.state, "delivered");
        assert.lengthOf(yield* Ref.get(sent), 2);
        yield* sql`INSERT INTO bot_project_grants (bot_id, project_id, mode) VALUES (${botId}, ${projectId}, 'direct')`;
        yield* sql`UPDATE bot_work SET data = '{"status":"done","accepted":{"runId":"run:7","revision":"rev:7"}}' WHERE id = 'work:1'`;
        yield* sql`INSERT INTO bot_work_schedule_events (task_id, bot_id, work_id, project_id, proof_run_id, proof_revision, thread_id, result_thread_id, state) VALUES (${input.id}, ${botId}, 'work:1', ${projectId}, 'run:7', 'rev:7', ${threadId}, ${threadId}, 'pending')`;
        const command7 = `scheduled-task:${input.id}:work-accepted:7`;
        yield* Ref.set(
          dispatchFailure,
          sql`INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, command_type, status, accepted_at, result_sequence) VALUES (${command7}, 'thread', ${threadId}, 'message.dispatch', 'accepted', '2026-01-01', 1)`.pipe(
            Effect.asVoid,
            Effect.orDie,
          ),
        );
        yield* workers.get("scheduled-tasks")!;
        const [ambiguous] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_schedule_events WHERE id = 7`;
        assert.equal(ambiguous?.state, "completed");
        yield* workers.get("scheduled-tasks")!;
        assert.lengthOf(yield* Ref.get(sent), 3);
        yield* sql`UPDATE bot_work SET data = '{"status":"done","accepted":{"runId":"run:8","revision":"rev:8"}}' WHERE id = 'work:1'`;
        yield* sql`INSERT INTO bot_work_schedule_events (task_id, bot_id, work_id, project_id, proof_run_id, proof_revision, thread_id, result_thread_id, state) VALUES (${input.id}, ${botId}, 'work:1', ${projectId}, 'run:8', 'rev:8', ${threadId}, ${threadId}, 'pending')`;
        const command8 = `scheduled-task:${input.id}:work-accepted:8`;
        yield* Ref.set(
          dispatchFailure,
          sql`INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, command_type, status, accepted_at, result_sequence) VALUES (${command8}, 'thread', ${threadId}, 'message.dispatch', 'accepted', '2026-01-01', 1)`.pipe(
            Effect.andThen(
              sql`ALTER TABLE orchestration_command_receipts RENAME TO hidden_command_receipts`,
            ),
            Effect.asVoid,
            Effect.orDie,
          ),
        );
        yield* workers.get("scheduled-tasks")!;
        const [uncertain] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_schedule_events WHERE id = 8`;
        assert.equal(uncertain?.state, "running");
        yield* sql`ALTER TABLE hidden_command_receipts RENAME TO orchestration_command_receipts`;
        yield* Ref.set(dispatchFailure, null);
      }).pipe(Effect.provide(layer));
      yield* Effect.gen(function* () {
        yield* ScheduledTaskService.ScheduledTaskService;
        yield* workers.get("scheduled-tasks")!;
        const [recovered] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_schedule_events WHERE id = 8`;
        assert.equal(recovered?.state, "completed");
        assert.lengthOf(yield* Ref.get(sent), 4);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  }),
);

it.effect("fixed Bot slots queue and typed memory runs without provider dispatch", () =>
  Effect.gen(function* () {
    const botId = BotId.make("bot:fixed");
    const projectId = ProjectId.make(`bot-home:${botId}`);
    const threadId = ThreadId.make("thread:fixed");
    const sent = yield* Ref.make<readonly string[]>([]);
    const proposals = yield* Ref.make<readonly string[]>([]);
    const automatic = yield* Ref.make<readonly string[]>([]);
    const proposalFails = yield* Ref.make(false);
    const activeFailure = yield* Ref.make<BotError | null>(null);
    const onActive = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const gateExit = yield* Ref.make(0);
    const gateRuns = yield* Ref.make(0);
    const duringGate = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const admission = yield* Semaphore.make(1);
    const workers = new Map<string, Effect.Effect<void>>();
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: () =>
              Ref.update(gateRuns, (count) => count + 1).pipe(
                Effect.andThen(Effect.flatten(Ref.get(duringGate))),
                Effect.andThen(Ref.get(gateExit)),
                Effect.map((code) => ({
                  stdout: "",
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(code),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                })),
              ),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
            sendToThread: (input) =>
              Ref.update(sent, (all) => [...all, input.commandId]).pipe(Effect.as({} as never)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.succeed(BotSchedule.BotsForSchedule, {
            requireActive: () =>
              Effect.gen(function* () {
                yield* yield* Ref.get(onActive);
                const failure = yield* Ref.get(activeFailure);
                if (failure !== null) return yield* failure;
              }),
            openHome: () => Effect.succeed(threadId),
            classifyTarget: () => Effect.succeed(true),
            withAdmission: admission.withPermit,
            findRun: () => Effect.succeed(null),
            hasReceipt: () => Effect.succeed(false),
            sendResult: () => Effect.void,
            proposeMemory: (input) =>
              Ref.get(proposalFails).pipe(
                Effect.flatMap((fails) =>
                  fails
                    ? Effect.fail(
                        new BotError({ reason: "unavailable", detail: "Memory unavailable" }),
                      )
                    : input.automatic === true
                      ? Ref.update(automatic, (all) => [...all, input.occurrenceId])
                      : Ref.update(proposals, (all) => [...all, input.occurrenceId]),
                ),
              ),
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
              Effect.gen(function* () {
                const context = yield* Effect.context<R>();
                workers.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
              }),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* TestClock.setTime(Date.parse("2026-01-01T12:00:00.000Z"));
      yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES (${projectId}, 'Home', '/project', '[]', '2026-01-01', '2026-01-01')`;
      yield* sql`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at) VALUES (${botId}, 'fixed-create', 'fixed-bot', 'Bot', '', '', '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', '2026-01-01')`;
      yield* sql`INSERT INTO bot_chats (thread_id, command_id, bot_id, kind, created_at) VALUES (${threadId}, 'fixed-chat', ${botId}, 'home', '2026-01-01')`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json) VALUES (${threadId}, ${projectId}, 'Home', 'codex', 'full-access', 'default', '2026-01-01', '2026-01-01', '{}')`;
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const input = {
          id: ScheduledTaskId.make("task:fixed"),
          title: "Fixed",
          prompt: "Summarize",
          enabled: true,
          schedule: {
            type: "fixed_time" as const,
            timeOfDay: `${String(DateTime.toParts(DateTime.setZone(DateTime.makeUnsafe("2026-01-01T10:00:00.000Z"), DateTime.zoneMakeLocal())).hour).padStart(2, "0")}:00`,
          },
          projectId,
          workspaceStrategy: { type: "root" as const },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          botSchedule: {
            botId,
            target: { type: "thread" as const, threadId },
            missedRunPolicy: "latest" as const,
          },
        };
        yield* service.upsert(input);
        yield* sql`UPDATE scheduled_tasks SET gate_script = 'check', next_run_at = '2026-01-01T10:00:00.000Z' WHERE task_id = ${input.id}`;
        yield* TestClock.setTime(Date.parse("2026-01-01T10:01:00.000Z"));
        yield* Ref.set(activeFailure, new BotError({ reason: "paused", detail: "paused" }));
        yield* workers.get("scheduled-tasks")!;
        yield* service.subscribeList().pipe(
          Stream.filter(({ tasks }) =>
            tasks.some((task) => task.id === input.id && task.lastRunStatus === "failed"),
          ),
          Stream.runHead,
        );
        assert.equal(yield* Ref.get(gateRuns), 0);
        assert.lengthOf(yield* Ref.get(sent), 0);
        yield* Ref.set(activeFailure, null);
        yield* sql`UPDATE scheduled_tasks SET gate_script = NULL, last_run_status = 'never' WHERE task_id = ${input.id}`;
        yield* TestClock.setTime(Date.parse("2026-01-01T12:00:00.000Z"));
        assert.equal(
          (yield* service
            .upsert({
              ...input,
              id: ScheduledTaskId.make("task:not-home"),
              projectId: ProjectId.make("project:not-home"),
            })
            .pipe(Effect.result))._tag,
          "Failure",
        );
        const { botSchedule: _botSchedule, ...unboundInput } = input;
        assert.equal((yield* service.upsert(unboundInput).pipe(Effect.result))._tag, "Failure");
        assert.equal(
          (yield* service
            .upsert({ ...input, expectedBotOptions: { missedRunPolicy: "ask", action: null } })
            .pipe(Effect.result))._tag,
          "Failure",
        );
        const reset = {
          ...input,
          botSchedule: { ...input.botSchedule, missedRunPolicy: null },
          expectedBotOptions: { missedRunPolicy: "latest" as const, action: null },
        };
        yield* service.upsert(reset);
        assert.equal(
          (yield* service.upsert({ ...reset, title: "stale save" }).pipe(Effect.result))._tag,
          "Failure",
        );
        yield* service.upsert({
          ...input,
          botSchedule: { ...input.botSchedule, missedRunPolicy: "ask" },
          expectedBotOptions: { missedRunPolicy: null, action: null },
        });
        for (const reason of ["disabled", "paused", "not-found"] as const) {
          yield* sql`UPDATE scheduled_tasks SET next_run_at = '2026-01-01T10:00:00.000Z' WHERE task_id = ${input.id}`;
          yield* Ref.set(activeFailure, new BotError({ reason, detail: reason }));
          yield* workers.get("scheduled-tasks")!;
          const [after] = yield* sql<{
            next_run_at: string;
          }>`SELECT next_run_at FROM scheduled_tasks WHERE task_id = ${input.id}`;
          assert.notEqual(after?.next_run_at, "2026-01-01T10:00:00.000Z");
          yield* Ref.set(activeFailure, null);
        }
        yield* sql`UPDATE scheduled_tasks SET next_run_at = '2026-01-01T10:00:00.000Z' WHERE task_id = ${input.id}`;
        yield* Ref.set(
          activeFailure,
          new BotError({ reason: "unavailable", detail: "database unavailable" }),
        );
        yield* workers.get("scheduled-tasks")!;
        const [unavailable] = yield* sql<{
          next_run_at: string;
        }>`SELECT next_run_at FROM scheduled_tasks WHERE task_id = ${input.id}`;
        assert.equal(unavailable?.next_run_at, "2026-01-01T10:00:00.000Z");
        yield* Ref.set(activeFailure, new BotError({ reason: "disabled", detail: "disabled" }));
        yield* Ref.set(
          onActive,
          sql`UPDATE scheduled_tasks SET prompt = 'concurrent edit' WHERE task_id = ${input.id}`.pipe(
            Effect.asVoid,
            Effect.orDie,
          ),
        );
        yield* workers.get("scheduled-tasks")!;
        const [edited] = yield* sql<{
          next_run_at: string;
        }>`SELECT next_run_at FROM scheduled_tasks WHERE task_id = ${input.id}`;
        assert.equal(edited?.next_run_at, "2026-01-01T10:00:00.000Z");
        yield* Ref.set(onActive, Effect.void);
        yield* Ref.set(activeFailure, null);
        yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = '2026-01-01' WHERE thread_id = ${threadId}`;
        yield* workers.get("scheduled-tasks")!;
        const [invalidTarget] = yield* sql<{
          next_run_at: string;
        }>`SELECT next_run_at FROM scheduled_tasks WHERE task_id = ${input.id}`;
        assert.notEqual(invalidTarget?.next_run_at, "2026-01-01T10:00:00.000Z");
        yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = ${threadId}`;
        const [count] = yield* sql<{
          count: number;
        }>`SELECT count(*) AS count FROM bot_work_schedule_events WHERE task_id = ${input.id}`;
        assert.equal(count?.count, 0);
        yield* service.upsert({
          ...input,
          expectedBotOptions: { missedRunPolicy: "ask", action: null },
        });
        yield* sql`UPDATE scheduled_tasks SET next_run_at = '2026-01-01T10:00:00.000Z' WHERE task_id = ${input.id}`;
        yield* workers.get("scheduled-tasks")!;
        const [queued] = yield* sql<{
          id: number;
          state: string;
        }>`SELECT id, state FROM bot_work_schedule_events WHERE task_id = ${input.id}`;
        assert.equal(queued?.state, "pending");
        const before = (yield* service.list()).tasks.find(
          (task) => task.id === input.id,
        )?.nextRunAt;
        yield* workers.get("scheduled-tasks")!;
        assert.deepEqual(yield* Ref.get(sent), [
          `scheduled-task:${input.id}:fixed-slot:${queued!.id}`,
        ]);
        assert.equal(
          (yield* service.list()).tasks.find((task) => task.id === input.id)?.nextRunAt,
          before,
        );
        yield* sql`UPDATE scheduled_tasks SET gate_script = 'check' WHERE task_id = ${input.id}`;
        yield* Ref.set(gateExit, 1);
        yield* sql`INSERT INTO bot_work_schedule_events (task_id, bot_id, project_id, thread_id, slot_at, expires_at, state) VALUES (${input.id}, ${botId}, ${projectId}, ${threadId}, '2026-01-01T11:30:00.000Z', ${Date.parse("2026-01-01T23:00:00Z")}, 'pending')`;
        const [gated] = yield* sql<{
          id: number;
        }>`SELECT max(id) AS id FROM bot_work_schedule_events`;
        yield* Ref.set(duringGate, admission.withPermit(Effect.void));
        yield* workers.get("scheduled-tasks")!;
        const [skipped] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_schedule_events WHERE id = ${gated!.id}`;
        assert.equal(skipped?.state, "failed");
        assert.equal(yield* Ref.get(gateRuns), 1);
        yield* workers.get("scheduled-tasks")!;
        assert.equal(yield* Ref.get(gateRuns), 1);
        assert.lengthOf(yield* Ref.get(sent), 1);
        yield* Ref.set(duringGate, Effect.void);
        yield* sql`INSERT INTO bot_work_schedule_events (task_id, bot_id, project_id, thread_id, slot_at, expires_at, state, started_at) VALUES (${input.id}, ${botId}, ${projectId}, ${threadId}, '2025-12-31T10:00:00.000Z', 1, 'running', '2026-01-01T10:01:00.000Z')`;
        const [recovery] = yield* sql<{
          id: number;
        }>`SELECT max(id) AS id FROM bot_work_schedule_events`;
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = '2026-01-01T10:01:00.000Z' WHERE task_id = ${input.id}`;
        yield* sql`INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, command_type, status, accepted_at, result_sequence) VALUES (${`scheduled-task:${input.id}:fixed-slot:${recovery!.id}`}, 'thread', ${threadId}, 'message.dispatch', 'accepted', '2026-01-01', 1)`;
        yield* workers.get("scheduled-tasks")!;
        const [recovered] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_schedule_events WHERE id = ${recovery!.id}`;
        assert.equal(recovered?.state, "completed");
        assert.equal(yield* Ref.get(gateRuns), 1);
        assert.lengthOf(yield* Ref.get(sent), 1);
        yield* sql`INSERT INTO bot_work_schedule_events (task_id, bot_id, project_id, thread_id, slot_at, expires_at, state) VALUES (${input.id}, ${botId}, ${projectId}, ${threadId}, '2025-12-30T10:00:00.000Z', 1, 'pending')`;
        const [expired] = yield* sql<{
          id: number;
        }>`SELECT max(id) AS id FROM bot_work_schedule_events`;
        yield* workers.get("scheduled-tasks")!;
        const [expiredResult] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_schedule_events WHERE id = ${expired!.id}`;
        assert.equal(expiredResult?.state, "failed");
        assert.equal(yield* Ref.get(gateRuns), 1);
        assert.lengthOf(yield* Ref.get(sent), 1);
        yield* Ref.set(gateExit, 0);
        yield* Ref.set(duringGate, TestClock.adjust("2 seconds"));
        yield* sql`INSERT INTO bot_work_schedule_events (task_id, bot_id, project_id, thread_id, slot_at, expires_at, state) VALUES (${input.id}, ${botId}, ${projectId}, ${threadId}, '2026-01-01T11:40:00.000Z', ${Date.parse("2026-01-01T12:00:01.000Z")}, 'pending')`;
        const [expiring] = yield* sql<{
          id: number;
        }>`SELECT max(id) AS id FROM bot_work_schedule_events`;
        yield* workers.get("scheduled-tasks")!;
        const [expiringResult] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_schedule_events WHERE id = ${expiring!.id}`;
        assert.equal(expiringResult?.state, "failed");
        assert.equal(yield* Ref.get(gateRuns), 2);
        assert.lengthOf(yield* Ref.get(sent), 1);
        yield* Ref.set(duringGate, Effect.void);
        yield* sql`INSERT INTO bot_work_schedule_events (task_id, bot_id, project_id, thread_id, slot_at, expires_at, state) VALUES (${input.id}, ${botId}, ${projectId}, ${threadId}, '2026-01-01T11:45:00.000Z', ${Date.parse("2026-01-01T23:00:00Z")}, 'pending')`;
        yield* workers.get("scheduled-tasks")!;
        assert.equal(yield* Ref.get(gateRuns), 3);
        assert.lengthOf(yield* Ref.get(sent), 2);
        yield* Ref.update(sent, (all) => all.slice(0, 1));
        yield* sql`UPDATE scheduled_tasks SET gate_script = NULL WHERE task_id = ${input.id}`;
        const memory = {
          ...input,
          botSchedule: { ...input.botSchedule, action: "propose_memory" as const },
          expectedBotOptions: { missedRunPolicy: "latest" as const, action: null },
        };
        yield* service.upsert(memory);
        yield* service.runNow({ id: input.id });
        assert.lengthOf(yield* Ref.get(proposals), 1);
        assert.lengthOf(yield* Ref.get(sent), 1);
        yield* sql`INSERT INTO bot_work_schedule_events (task_id, bot_id, project_id, thread_id, slot_at, expires_at, state) VALUES (${input.id}, ${botId}, ${projectId}, ${threadId}, '2026-01-01T11:00:00.000Z', ${Date.parse("2026-01-01T23:00:00Z")}, 'pending')`;
        const [memoryEvent] = yield* sql<{
          id: number;
        }>`SELECT max(id) AS id FROM bot_work_schedule_events`;
        yield* workers.get("scheduled-tasks")!;
        assert.deepEqual(
          (yield* Ref.get(proposals)).at(-1),
          `${input.id}:fixed-slot:${memoryEvent!.id}`,
        );
        assert.lengthOf(yield* Ref.get(sent), 1);
        yield* Ref.set(proposalFails, true);
        yield* service.runNow({ id: input.id });
        assert.equal(
          (yield* service.list()).tasks.find((task) => task.id === input.id)?.lastRunStatus,
          "failed",
        );
        assert.lengthOf(yield* Ref.get(sent), 1);
        assert.equal(
          (yield* service
            .upsert({
              ...memory,
              schedule: { type: "interval", everyMs: 60000 },
              expectedBotOptions: { missedRunPolicy: "latest", action: "propose_memory" },
            })
            .pipe(Effect.result))._tag,
          "Failure",
        );
        yield* sql`INSERT INTO bot_work_schedule_events (task_id, bot_id, project_id, thread_id, slot_at, expires_at, state, started_at) VALUES (${input.id}, ${botId}, ${projectId}, ${threadId}, '2025-12-29T10:00:00.000Z', 1, 'running', '2026-01-01T09:00:00.000Z')`;
        const [crashed] = yield* sql<{
          id: number;
        }>`SELECT max(id) AS id FROM bot_work_schedule_events`;
        yield* sql`INSERT INTO bot_memory_draft_occurrences (task_id, occurrence_id) VALUES (${input.id}, ${`${input.id}:fixed-slot:${crashed!.id}`})`;
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = '2026-01-01T09:00:00.000Z' WHERE task_id = ${input.id}`;
        yield* workers.get("scheduled-tasks")!;
        const [memoryRecovered] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_schedule_events WHERE id = ${crashed!.id}`;
        assert.equal(memoryRecovered?.state, "completed");
        assert.lengthOf(yield* Ref.get(proposals), 2);
        const [status] = yield* sql<{
          last_run_status: string;
        }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = ${input.id}`;
        assert.equal(status?.last_run_status, "succeeded");
        yield* TestClock.setTime(Date.parse("2026-01-02T10:05:00Z"));
        const at = "2026-01-02T10:01:00.000Z";
        yield* sql`INSERT INTO bot_memory_draft_occurrences (task_id, occurrence_id) VALUES (${input.id}, ${`${input.id}:${Date.parse(at)}:scheduled`})`;
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = ${at}, next_run_at = '2026-01-02T10:00:00.000Z' WHERE task_id = ${input.id}`;
      }).pipe(Effect.provide(layer));
      yield* Effect.gen(function* () {
        yield* ScheduledTaskService.ScheduledTaskService;
        const [recovered] = yield* sql<{
          last_run_status: string;
          next_run_at: string;
        }>`SELECT last_run_status, next_run_at FROM scheduled_tasks WHERE task_id = 'task:fixed'`;
        assert.equal(recovered?.last_run_status, "succeeded");
        assert.notEqual(recovered?.next_run_at, "2026-01-02T10:00:00.000Z");
        yield* workers.get("scheduled-tasks")!;
        assert.lengthOf(yield* Ref.get(proposals), 2);
        yield* TestClock.setTime(Date.parse("2026-01-03T10:30:00Z"));
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = '2026-01-02T10:01:00.000Z', next_run_at = '2026-01-02T10:00:00.000Z' WHERE task_id = 'task:fixed'`;
      }).pipe(Effect.provide(layer));
      yield* Effect.gen(function* () {
        yield* ScheduledTaskService.ScheduledTaskService;
        const [recovered] = yield* sql<{
          next_run_at: string;
        }>`SELECT next_run_at FROM scheduled_tasks WHERE task_id = 'task:fixed'`;
        assert.equal(recovered?.next_run_at, "2026-01-03T10:00:00.000Z");
        yield* workers.get("scheduled-tasks")!;
        const [queued] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_schedule_events WHERE task_id = 'task:fixed' AND slot_at = '2026-01-03T10:00:00.000Z'`;
        assert.equal(queued?.state, "pending");
        yield* workers.get("scheduled-tasks")!;
        yield* TestClock.setTime(Date.parse("2026-01-04T10:30:00Z"));
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = '2026-01-04T10:01:00.000Z', next_run_at = '2026-01-04T10:00:00.000Z' WHERE task_id = 'task:fixed'`;
      }).pipe(Effect.provide(layer));
      yield* Effect.gen(function* () {
        yield* ScheduledTaskService.ScheduledTaskService;
        const [attempted] = yield* sql<{
          next_run_at: string;
        }>`SELECT next_run_at FROM scheduled_tasks WHERE task_id = 'task:fixed'`;
        assert.notEqual(attempted?.next_run_at, "2026-01-04T10:00:00.000Z");
        yield* sql`UPDATE bot_schedule_bindings SET missed_run_policy = 'ask' WHERE task_id = 'task:fixed'`;
        yield* TestClock.setTime(Date.parse("2026-01-05T10:30:00Z"));
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = '2026-01-04T10:01:00.000Z', next_run_at = '2026-01-04T10:00:00.000Z' WHERE task_id = 'task:fixed'`;
      }).pipe(Effect.provide(layer));
      yield* Effect.gen(function* () {
        yield* ScheduledTaskService.ScheduledTaskService;
        yield* workers.get("scheduled-tasks")!;
        const [waiting] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_schedule_events WHERE task_id = 'task:fixed' AND slot_at = '2026-01-05T10:00:00.000Z'`;
        assert.equal(waiting?.state, "waiting_owner");
        yield* TestClock.setTime(Date.parse("2026-01-07T10:30:00Z"));
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = '2026-01-05T10:01:00.000Z', next_run_at = '2026-01-07T10:00:00.000Z' WHERE task_id = 'task:fixed'`;
      }).pipe(Effect.provide(layer));
      yield* Effect.gen(function* () {
        yield* ScheduledTaskService.ScheduledTaskService;
        const [advanced] = yield* sql<{
          next_run_at: string;
        }>`SELECT next_run_at FROM scheduled_tasks WHERE task_id = 'task:fixed'`;
        assert.equal(advanced?.next_run_at, "2026-01-07T10:00:00.000Z");
        yield* workers.get("scheduled-tasks")!;
        const [waiting] = yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_schedule_events WHERE task_id = 'task:fixed' AND slot_at = '2026-01-07T10:00:00.000Z'`;
        assert.equal(waiting?.state, "waiting_owner");
      }).pipe(Effect.provide(layer));
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* service.setEnabled({ id: ScheduledTaskId.make("task:fixed"), enabled: false });
        const id = ScheduledTaskId.make("task:auto-memory");
        const input = {
          id,
          title: "Auto memory",
          prompt: "unused",
          enabled: true,
          schedule: {
            type: "fixed_time" as const,
            timeOfDay: `${String(DateTime.toParts(DateTime.setZone(DateTime.makeUnsafe("2026-01-08T10:00:00Z"), DateTime.zoneMakeLocal())).hour).padStart(2, "0")}:00`,
          },
          projectId,
          workspaceStrategy: { type: "root" as const },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          botSchedule: {
            botId,
            target: { type: "thread" as const, threadId },
            missedRunPolicy: "skip" as const,
            action: "auto_save_memory" as const,
          },
        };
        assert.equal((yield* service.upsert(input).pipe(Effect.result))._tag, "Failure");
        const confirmed = { ...input, confirmAutomaticMemory: true as const };
        assert.equal(
          (yield* service.upsert({ ...confirmed, expectedBotEnabled: false }).pipe(Effect.result))
            ._tag,
          "Failure",
        );
        const converting = {
          ...confirmed,
          id: ScheduledTaskId.make("task:fixed"),
          expectedBotOptions: {
            missedRunPolicy: "ask" as const,
            action: "propose_memory" as const,
          },
        };
        assert.equal((yield* service.upsert(converting).pipe(Effect.result))._tag, "Failure");
        assert.equal(
          (yield* service.upsert({ ...converting, expectedBotEnabled: true }).pipe(Effect.result))
            ._tag,
          "Failure",
        );
        for (const invalid of [
          { ...confirmed, source: "template_import" as const },
          { ...confirmed, createdBy: "agent" as const },
          { ...confirmed, creationSource: "provider" as const },
          {
            ...confirmed,
            botSchedule: { ...input.botSchedule, missedRunPolicy: "latest" as const },
          },
          {
            ...confirmed,
            botSchedule: { ...input.botSchedule, target: { type: "current_home" as const } },
          },
          { ...confirmed, schedule: { type: "interval" as const, everyMs: 60000 } },
          { ...confirmed, projectId: ProjectId.make("project:not-home") },
        ])
          assert.equal((yield* service.upsert(invalid).pipe(Effect.result))._tag, "Failure");
        yield* service.upsert(confirmed);
        assert.equal((yield* service.runNow({ id }).pipe(Effect.result))._tag, "Failure");
        const expectedBotOptions = {
          missedRunPolicy: "skip" as const,
          action: "auto_save_memory" as const,
        };
        assert.equal(
          (yield* service.upsert({ ...input, expectedBotOptions }).pipe(Effect.result))._tag,
          "Failure",
        );
        assert.equal(
          (yield* service
            .upsert({
              ...confirmed,
              expectedBotEnabled: true,
              expectedBotOptions: { missedRunPolicy: null, action: null },
            })
            .pipe(Effect.result))._tag,
          "Failure",
        );
        yield* service.setEnabled({ id, enabled: false });
        assert.equal(
          (yield* service.setEnabled({ id, enabled: true }).pipe(Effect.result))._tag,
          "Failure",
        );
        assert.equal(
          (yield* service.upsert({ ...confirmed, expectedBotOptions }).pipe(Effect.result))._tag,
          "Failure",
        );
        assert.equal(
          (yield* service
            .upsert({ ...confirmed, expectedBotOptions, expectedBotEnabled: true })
            .pipe(Effect.result))._tag,
          "Failure",
        );
        const away = {
          ...input,
          botSchedule: { ...input.botSchedule, action: "propose_memory" as const },
          expectedBotOptions,
        };
        assert.equal((yield* service.upsert(away).pipe(Effect.result))._tag, "Failure");
        assert.equal(
          (yield* service.upsert({ ...away, expectedBotEnabled: true }).pipe(Effect.result))._tag,
          "Failure",
        );
        yield* service.upsert({ ...confirmed, expectedBotOptions, expectedBotEnabled: false });
        yield* Ref.set(proposalFails, false);
        yield* TestClock.setTime(Date.parse("2026-01-08T10:01:00Z"));
        yield* workers.get("scheduled-tasks")!;
        yield* workers.get("scheduled-tasks")!;
        assert.lengthOf(yield* Ref.get(automatic), 1);
        assert.lengthOf(yield* Ref.get(sent), 1);
        yield* sql`INSERT INTO bot_memory_draft_occurrences (task_id, occurrence_id) VALUES (${id}, ${`${id}:${Date.parse("2026-01-08T10:01:00Z")}:scheduled`})`;
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = '2026-01-08T10:01:00.000Z', next_run_at = '2026-01-08T10:00:00.000Z' WHERE task_id = ${id}`;
      }).pipe(Effect.provide(layer));
      yield* Effect.gen(function* () {
        yield* ScheduledTaskService.ScheduledTaskService;
        const [recovered] = yield* sql<{
          last_run_status: string;
          next_run_at: string;
        }>`SELECT last_run_status, next_run_at FROM scheduled_tasks WHERE task_id = 'task:auto-memory'`;
        assert.equal(recovered?.last_run_status, "failed");
        assert.notEqual(recovered?.next_run_at, "2026-01-08T10:00:00.000Z");
        yield* workers.get("scheduled-tasks")!;
        assert.lengthOf(yield* Ref.get(automatic), 1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  }),
);

it.effect("queued Bot webhooks survive another delivery's run timestamp", () =>
  Effect.gen(function* () {
    const botId = BotId.make("bot:webhook");
    const projectId = ProjectId.make("project:webhook");
    const threadId = ThreadId.make("thread:webhook");
    const sends = yield* Queue.unbounded<string>();
    const release = yield* Deferred.make<void>();
    const count = yield* Ref.make(0);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
            sendToThread: (input) =>
              Effect.gen(function* () {
                const index = yield* Ref.updateAndGet(count, (value) => value + 1);
                yield* Queue.offer(sends, input.commandId);
                if (index === 1) yield* Deferred.await(release);
                return {} as never;
              }),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.succeed(BotSchedule.BotsForSchedule, {
            requireActive: () => Effect.void,
            openHome: () => Effect.succeed(threadId),
            classifyTarget: () => Effect.succeed(true),
            withAdmission: (effect) => effect,
            findRun: () => Effect.succeed(null),
            hasReceipt: () => Effect.succeed(false),
            sendResult: () => Effect.void,
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at) VALUES (${botId}, 'create-webhook', 'webhook', 'Bot', '', '', '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', '2026-01-01T00:00:00.000Z')`;
      yield* sql`INSERT INTO bot_chats (thread_id, command_id, bot_id, kind, created_at) VALUES (${threadId}, 'home-webhook', ${botId}, 'home', '2026-01-01T00:00:00.000Z')`;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:bot-webhook"),
        title: "Webhook",
        prompt: "Run",
        enabled: true,
        schedule: { type: "webhook" },
        projectId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        botSchedule: { botId, target: { type: "current_home" } },
      });
      const request = {
        hookId: task.id,
        token: task.webhook!.path.split("/").at(-1)!,
        method: "POST",
        path: "/",
        query: "",
        headers: {},
        body: new Uint8Array(),
        bodyText: "",
      };
      assert.equal((yield* service.triggerWebhook(request))._tag, "accepted");
      const first = yield* Queue.take(sends);
      assert.equal((yield* service.triggerWebhook(request))._tag, "accepted");
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(release, undefined);
      const second = yield* Queue.take(sends);
      assert.notEqual(first, second);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("coalesced Bot webhook compares reconstructed target structurally", () =>
  Effect.gen(function* () {
    const botId = BotId.make("bot:coalesced");
    const projectId = ProjectId.make("project:coalesced");
    const threadId = ThreadId.make("thread:coalesced");
    const sends = yield* Queue.unbounded<string>();
    const workers = new Map<string, Effect.Effect<void>>();
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
            sendToThread: (input) =>
              Queue.offer(sends, input.commandId).pipe(Effect.as({} as never)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.succeed(BotSchedule.BotsForSchedule, {
            requireActive: () => Effect.void,
            openHome: () => Effect.succeed(threadId),
            classifyTarget: () => Effect.succeed(true),
            withAdmission: (effect) => effect,
            findRun: () => Effect.succeed(null),
            hasReceipt: () => Effect.succeed(false),
            sendResult: () => Effect.void,
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
              Effect.gen(function* () {
                const context = yield* Effect.context<R>();
                workers.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
              }),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at) VALUES (${botId}, 'coalesce-create', 'coalesced', 'Bot', '', '', '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', '2026-01-01T00:00:00.000Z')`;
      yield* sql`INSERT INTO bot_chats (thread_id, command_id, bot_id, kind, created_at) VALUES (${threadId}, 'coalesce-home', ${botId}, 'home', '2026-01-01T00:00:00.000Z')`;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:coalesced"),
        title: "Webhook",
        prompt: "Run",
        enabled: true,
        schedule: {
          type: "webhook",
          dedupe: { coalesceKey: "{{body.key}}", coalesceWindowSeconds: 10 },
        },
        projectId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        botSchedule: {
          botId,
          target: { type: "thread", threadId },
          resultTarget: { type: "thread", threadId },
        },
      });
      const bodyText = '{"key":"a"}';
      yield* service.triggerWebhook({
        hookId: task.id,
        token: task.webhook!.path.split("/").at(-1)!,
        method: "POST",
        path: "/",
        query: "",
        headers: {},
        body: new TextEncoder().encode(bodyText),
        bodyText,
      });
      // Before the schedule-review migration, pending webhook snapshots had no options.
      yield* sql`UPDATE scheduled_task_webhook_pending SET task_json = json_remove(task_json, '$.botSchedule.missedRunPolicy', '$.botSchedule.action') WHERE task_id = ${task.id}`;
      yield* TestClock.adjust("10 seconds");
      const worker = workers.get("webhook-coalescing");
      assert.isDefined(worker);
      if (worker === undefined) return;
      yield* worker;
      assert.include(yield* Queue.take(sends), "task:coalesced:webhook:");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "Bot schedules resolve current Home and retain a visible failure when the Bot is paused",
  () =>
    Effect.gen(function* () {
      const botId = BotId.make("bot:scheduler");
      const home = yield* Ref.make(ThreadId.make("thread:home-1"));
      const enabled = yield* Ref.make(true);
      const blockAdmission = yield* Ref.make(false);
      const admissionEntered = yield* Deferred.make<void>();
      const resumeAdmission = yield* Deferred.make<void>();
      const sent = yield* Ref.make<readonly ThreadId[]>([]);
      const targetRuntime = yield* Ref.make("full-access");
      const targetModel = yield* Ref.make("gpt-5.4");
      const projectId = ProjectId.make("project:test");
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () =>
                Effect.gen(function* () {
                  return threadShell(projectId, {
                    runtimeMode: yield* Ref.get(targetRuntime),
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: yield* Ref.get(targetModel),
                    },
                  });
                }),
              sendToThread: (input) =>
                Ref.update(sent, (threads) => [...threads, input.threadId]).pipe(
                  Effect.as({} as never),
                ),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            Layer.succeed(BotSchedule.BotsForSchedule, {
              requireActive: () =>
                Ref.get(enabled).pipe(
                  Effect.flatMap((active) =>
                    active
                      ? Effect.void
                      : Effect.fail(new BotError({ reason: "paused", detail: "paused" })),
                  ),
                ),
              openHome: () => Ref.get(home),
              classifyTarget: () => Effect.succeed(true),
              withAdmission: (effect) =>
                Effect.gen(function* () {
                  if (yield* Ref.get(blockAdmission)) {
                    yield* Deferred.succeed(admissionEntered, undefined);
                    yield* Deferred.await(resumeAdmission);
                  }
                  return yield* effect;
                }),
              findRun: () => Effect.succeed(null),
              hasReceipt: () => Effect.succeed(false),
              sendResult: () => Effect.void,
            }),
            NodeCrypto.layer,
            Scheduler.layer,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at) VALUES (${botId}, 'bot-create', 'bot', 'Bot', '', '', '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', '2026-01-01T00:00:00.000Z')`;
        yield* sql`INSERT INTO bot_chats (thread_id, command_id, bot_id, kind, created_at) VALUES ('thread:home-1', 'home-1', ${botId}, 'home', '2026-01-01T00:00:00.000Z'), ('thread:home-2', 'home-2', ${botId}, 'home', '2026-01-01T00:00:00.000Z')`;
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const actionCommand = CommandId.make("bot-action:schedule");
        const actionReceipt = "offer:schedule";
        yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json) VALUES ('thread:home-1', ${projectId}, 'Home', 'codex', 'full-access', 'default', '2026-01-01', '2026-01-01', '{}')`;
        const botAction = {
          commandId: actionCommand,
          title: "Self-created schedule",
          prompt: "Run",
          enabled: true,
          schedule: { type: "interval" as const, everyMs: 60_000 },
          projectId,
          threadId: null,
          createdBy: "agent" as const,
          creationSource: "provider" as const,
          workspaceStrategy: { type: "root" as const },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          botSchedule: { botId, target: { type: "current_home" as const } },
        };
        const offer = {
          receipt: actionReceipt,
          sourceThreadId: "thread:home-1",
          runId: "run:bot-action",
          expiresAt: 9999999999999,
          type: "create_schedule",
          botId,
          handle: "bot",
          title: botAction.title,
          prompt: botAction.prompt,
          enabled: botAction.enabled,
          schedule: botAction.schedule,
          target: botAction.botSchedule.target,
          modelSelection: botAction.modelSelection,
          runtimeMode: botAction.runtimeMode,
        };
        yield* sql`INSERT INTO bot_offers (receipt, thread_id, run_id, offer_json, expires_at, command_id, source_bot_id) VALUES (${actionReceipt}, 'thread:home-1', 'run:bot-action', ${JSON.stringify(offer)}, ${offer.expiresAt}, ${actionCommand}, ${botId})`;
        const actionTaskId = ScheduledTaskService.scheduledTaskIdForCommand(actionCommand);
        assert.equal(
          (yield* service.createBotActionLocked(botAction, actionReceipt).pipe(Effect.result))._tag,
          "Failure",
        );
        assert.isUndefined((yield* service.list()).tasks.find((task) => task.id === actionTaskId));
        assert.equal(
          (yield* service.runNow({ id: actionTaskId }).pipe(Effect.result))._tag,
          "Failure",
        );
        const decision = JSON.stringify({
          receipt: actionReceipt,
          sourceThreadId: "thread:home-1",
          decision: "schedule",
          botId,
        });
        yield* sql`UPDATE bot_offers SET decision_json = ${decision} WHERE receipt = ${actionReceipt}`;
        yield* sql`UPDATE bot_offers SET offer_json = ${JSON.stringify({ ...offer, receipt: "offer:other" })} WHERE receipt = ${actionReceipt}`;
        assert.equal(
          (yield* service.createBotActionLocked(botAction, actionReceipt).pipe(Effect.result))._tag,
          "Failure",
        );
        assert.isUndefined((yield* service.list()).tasks.find((task) => task.id === actionTaskId));
        yield* sql`UPDATE bot_offers SET offer_json = ${JSON.stringify(offer)} WHERE receipt = ${actionReceipt}`;
        yield* service.createBotActionLocked(botAction, actionReceipt);
        const [savedOffer] = yield* sql<{
          result_json: string | null;
        }>`SELECT result_json FROM bot_offers WHERE receipt = ${actionReceipt}`;
        assert.deepEqual(JSON.parse(savedOffer!.result_json!), { status: "scheduled", botId });
        yield* service.setEnabled({ id: actionTaskId, enabled: false });
        assert.equal(
          (yield* service.createBotActionLocked(botAction, actionReceipt).pipe(Effect.result))._tag,
          "Failure",
        );
        assert.equal(
          (yield* service.list()).tasks.find((task) => task.id === actionTaskId)?.enabled,
          false,
        );
        yield* service.delete({ id: actionTaskId });
        assert.equal(
          (yield* service.createBotActionLocked(botAction, actionReceipt).pipe(Effect.result))._tag,
          "Failure",
        );
        assert.isUndefined((yield* service.list()).tasks.find((task) => task.id === actionTaskId));
        const templateCommand = CommandId.make("bot-action:template");
        const templateReceipt = "offer:template";
        const templateOffer = { ...offer, receipt: templateReceipt, source: "template_import" };
        const templateDecision = JSON.stringify({
          receipt: templateReceipt,
          sourceThreadId: "thread:home-1",
          decision: "schedule",
          botId,
        });
        yield* sql`INSERT INTO bot_offers (receipt, thread_id, run_id, offer_json, expires_at, command_id, source_bot_id, decision_json) VALUES (${templateReceipt}, 'thread:home-1', 'run:bot-action', ${JSON.stringify(templateOffer)}, ${offer.expiresAt}, ${templateCommand}, ${botId}, ${templateDecision})`;
        yield* service.createBotActionLocked(
          { ...botAction, commandId: templateCommand, source: "template_import" },
          templateReceipt,
        );
        assert.equal(
          (yield* service.list()).tasks.find(
            (task) => task.id === ScheduledTaskService.scheduledTaskIdForCommand(templateCommand),
          )?.enabled,
          false,
        );
        yield* service.delete({
          id: ScheduledTaskService.scheduledTaskIdForCommand(templateCommand),
        });
        const { task } = yield* service.upsert({
          id: ScheduledTaskId.make("task:bot"),
          title: "Bot task",
          prompt: "Run",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          botSchedule: { botId, target: { type: "current_home" } },
        });
        yield* Ref.set(targetRuntime, "read-only");
        yield* service.runNow({ id: task.id });
        assert.lengthOf(yield* Ref.get(sent), 0);
        yield* Ref.set(targetRuntime, "full-access");
        yield* Ref.set(targetModel, "other");
        yield* service.runNow({ id: task.id });
        assert.lengthOf(yield* Ref.get(sent), 0);
        yield* Ref.set(targetModel, "gpt-5.4");
        yield* sql`UPDATE bot_profiles SET runtime_mode = 'read-only' WHERE id = ${botId}`;
        yield* service.runNow({ id: task.id });
        assert.lengthOf(yield* Ref.get(sent), 0);
        yield* sql`UPDATE bot_profiles SET runtime_mode = 'full-access' WHERE id = ${botId}`;
        yield* service.runNow({ id: task.id });
        yield* Ref.set(home, ThreadId.make("thread:home-2"));
        yield* service.runNow({ id: task.id });
        const inputs = {
          id: task.id,
          title: task.title,
          prompt: task.prompt,
          enabled: task.enabled,
          schedule: task.schedule,
          projectId,
          workspaceStrategy: task.workspaceStrategy,
          modelSelection: task.modelSelection,
          runtimeMode: task.runtimeMode,
          interactionMode: task.interactionMode,
        };
        const invalid = yield* service
          .upsert({
            ...inputs,
            botSchedule: {
              botId,
              target: { type: "thread", threadId: ThreadId.make("thread:not-owned") },
            },
          })
          .pipe(Effect.flip);
        assert.include(invalid.message, "no longer available");
        yield* service.upsert({
          ...inputs,
          botSchedule: {
            botId,
            target: { type: "thread", threadId: ThreadId.make("thread:home-1") },
          },
        });
        yield* service.runNow({ id: task.id });
        yield* Ref.set(enabled, false);
        yield* service.runNow({ id: task.id });
        assert.deepEqual(yield* Ref.get(sent), [
          ThreadId.make("thread:home-1"),
          ThreadId.make("thread:home-2"),
          ThreadId.make("thread:home-1"),
        ]);
        const [stored] = (yield* service.list()).tasks;
        assert.equal(stored?.lastRunStatus, "failed");
        assert.include(stored?.lastRunError ?? "", "Bot is paused");
        assert.equal(stored?.botSchedule?.botId, botId);
        yield* service.setEnabled({ id: task.id, enabled: false });
        assert.equal(
          (yield* Effect.result(service.setEnabled({ id: task.id, enabled: true })))._tag,
          "Failure",
        );
        assert.equal((yield* Effect.result(service.upsert(inputs)))._tag, "Failure");
        assert.isFalse(
          (yield* service.list()).tasks.find((entry) => entry.id === task.id)!.enabled,
        );
        yield* Ref.set(enabled, true);
        assert.isFalse(
          (yield* service.list()).tasks.find((entry) => entry.id === task.id)!.enabled,
        );
        yield* Ref.set(blockAdmission, true);
        const stale = yield* Effect.forkChild(Effect.result(service.upsert(inputs)));
        yield* Deferred.await(admissionEntered);
        yield* sql`UPDATE bot_profiles SET archive_revision = archive_revision + 1 WHERE id = ${botId}`;
        yield* Deferred.succeed(resumeAdmission, undefined);
        assert.equal((yield* Fiber.join(stale))._tag, "Failure");
        assert.isFalse(
          (yield* service.list()).tasks.find((entry) => entry.id === task.id)!.enabled,
        );
        yield* service.deleteForBot(botId);
        assert.lengthOf((yield* service.list()).tasks, 0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const awaitRunningTurn = (
  threadManagement: ThreadManagementService.ThreadManagementService["Service"],
  threadId: ThreadId,
) =>
  threadManagement
    .streamStoredEventsFrom({
      threadId,
      afterSequence: 0,
      eventType: "provider-turn.updated",
    })
    .pipe(
      Stream.filter(
        ({ event }) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.runHead,
      Effect.asVoid,
    );

const threadShell = (
  projectId: ProjectId,
  state: {
    archivedAt?: string | null;
    deletedAt?: string | null;
    runtimeMode?: string;
    modelSelection?: { instanceId: ProviderInstanceId; model: string };
  } = {},
) =>
  ({
    projectId,
    archivedAt: null,
    deletedAt: null,
    runtimeMode: "full-access",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    ...state,
  }) as never;

it.effect(
  "Bot schedule results use the exact run and snapshot, retry delivery, and import paused",
  () =>
    Effect.gen(function* () {
      const botId = BotId.make("bot:results");
      const source = ThreadId.make("thread:source");
      const dest = ThreadId.make("thread:destination");
      const projectId = ProjectId.make("project:test");
      const completed = yield* Ref.make(false);
      const noRun = yield* Ref.make(false);
      const sendInvalidReceipt = yield* Ref.make(true);
      const receipt = yield* Ref.make(false);
      const markedBeforeRelease = yield* Ref.make(false);
      const sql = yield* SqlClient.SqlClient;
      const sends = yield* Ref.make<readonly { threadId: ThreadId; text: string }[]>([]);
      const sourceSends = yield* Ref.make(0);
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(threadShell(projectId)),
              sendToThread: () =>
                Ref.update(sourceSends, (n) => n + 1).pipe(Effect.as({} as never)),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            Layer.succeed(BotSchedule.BotsForSchedule, {
              requireActive: () => Effect.void,
              openHome: () => Effect.succeed(source),
              classifyTarget: () => Effect.succeed(true),
              withAdmission: (effect) =>
                effect.pipe(
                  Effect.tap(() =>
                    Effect.gen(function* () {
                      if (yield* Ref.get(receipt)) {
                        const rows = yield* sql<{
                          state: string;
                        }>`SELECT state FROM bot_schedule_results`;
                        if (rows.some((row) => row.state === "delivered"))
                          yield* Ref.set(markedBeforeRelease, true);
                      }
                    }).pipe(Effect.orDie),
                  ),
                ),
              findRun: (threadId, messageId) =>
                Effect.all([Ref.get(completed), Ref.get(noRun)]).pipe(
                  Effect.map(([done, missing]) => {
                    assert.equal(threadId, source);
                    assert.include(messageId, "scheduled-task-message:");
                    if (missing) return null;
                    return {
                      runId: RunId.make("run:exact"),
                      state: done ? ("completed" as const) : ("pending" as const),
                      reply: done ? "certified answer" : null,
                    };
                  }),
                ),
              hasReceipt: () => Ref.get(receipt),
              sendResult: (input) =>
                Effect.gen(function* () {
                  yield* Ref.update(sends, (items) => [
                    ...items,
                    { threadId: input.threadId, text: input.text },
                  ]);
                  const invalid = yield* Ref.get(sendInvalidReceipt);
                  yield* Ref.set(receipt, !invalid);
                  yield* sql`INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, command_type, status, accepted_at, result_sequence) VALUES (${input.commandId}, 'thread', ${invalid ? "wrong-destination" : input.threadId}, 'message.dispatch', 'accepted', '2026-01-01T00:00:00.000Z', 1)`.pipe(
                    Effect.orDie,
                  );
                  return yield* new BotError({ reason: "unavailable", detail: "unknown receipt" });
                }),
            }),
            NodeCrypto.layer,
            Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at) VALUES (${botId}, 'result-create', 'result', 'Bot', '', '', '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', '2026-01-01T00:00:00.000Z')`;
        yield* sql`INSERT INTO bot_chats (thread_id, command_id, bot_id, kind, created_at) VALUES (${source}, 'result-source', ${botId}, 'home', '2026-01-01T00:00:00.000Z'), (${dest}, 'result-dest', ${botId}, 'chat', '2026-01-01T00:00:00.000Z')`;
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const input = {
          id: ScheduledTaskId.make("task:results"),
          title: "Result",
          prompt: "run",
          enabled: true,
          schedule: { type: "interval" as const, everyMs: 60_000 },
          projectId,
          workspaceStrategy: { type: "root" as const },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          botSchedule: {
            botId,
            target: { type: "thread" as const, threadId: source },
            resultTarget: { type: "thread" as const, threadId: dest },
          },
        };
        const imported = yield* service.upsert({
          ...input,
          id: ScheduledTaskId.make("task:import"),
          source: "template_import",
        });
        assert.isFalse(imported.task.enabled);
        assert.isNull(imported.task.nextRunAt);
        yield* service
          .upsert({ ...input, id: imported.task.id, source: "template_import" })
          .pipe(Effect.flip);
        yield* service.upsert(input);
        yield* service.runNow({ id: input.id });
        yield* service.upsert({
          ...input,
          botSchedule: { ...input.botSchedule, resultTarget: null },
        });
        yield* sql`DELETE FROM bot_chats WHERE thread_id = ${dest}`;
        yield* service.reconcileBotResults(source);
        const blocked = (yield* service.list()).tasks.find((task) => task.id === input.id);
        assert.equal(blocked?.lastRunStatus, "failed");
        assert.include(blocked?.lastRunError ?? "", "unavailable");
        yield* sql`INSERT INTO bot_chats (thread_id, command_id, bot_id, kind, created_at) VALUES (${dest}, 'result-dest', ${botId}, 'chat', '2026-01-01T00:00:00.000Z')`;
        const [result] = yield* sql<{
          message_id: string;
          source_command_id: string;
        }>`SELECT message_id, source_command_id FROM bot_schedule_results`;
        assert.isDefined(result);
        if (result === undefined) return;
        yield* Ref.set(noRun, true);
        yield* sql`INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, command_type, status, accepted_at, result_sequence) VALUES (${result.source_command_id}, 'thread', 'wrong-source', 'message.dispatch', 'accepted', '2026-01-01T00:00:00.000Z', 1)`;
        yield* service.reconcileBotResults(source);
        assert.equal(yield* Ref.get(sourceSends), 1);
        yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id = ${result.source_command_id}`;
        yield* Ref.set(noRun, false);
        yield* service.reconcileBotResults(source);
        assert.lengthOf(yield* Ref.get(sends), 0);
        yield* Ref.set(completed, true);
        yield* sql`UPDATE scheduled_tasks SET schedule_json = '{"type":"once","runAt":"1969-01-01T00:00:00.000Z"}', next_run_at = NULL WHERE task_id = ${input.id}`;
        const resultCommand = `bot-schedule-result:${result.message_id}`;
        for (const [kind, target, commandType, status] of [
          ["thread", dest, "message.dispatch", "rejected"],
          ["thread", "wrong-destination", "message.dispatch", "accepted"],
          ["project", dest, "message.dispatch", "accepted"],
          ["thread", dest, "thread.create", "accepted"],
        ] as const) {
          yield* sql`INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, command_type, status, accepted_at, result_sequence) VALUES (${resultCommand}, ${kind}, ${target}, ${commandType}, ${status}, '2026-01-01T00:00:00.000Z', 1)`;
          yield* service.reconcileBotResults(source);
          assert.lengthOf(yield* Ref.get(sends), 0);
          assert.equal(
            (yield* sql<{ state: string }>`SELECT state FROM bot_schedule_results`)[0]?.state,
            "pending",
          );
          assert.isDefined((yield* service.list()).tasks.find((task) => task.id === input.id));
          yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id = ${resultCommand}`;
        }
        yield* service.reconcileBotResults(source);
        assert.equal(
          (yield* sql<{ state: string }>`SELECT state FROM bot_schedule_results`)[0]?.state,
          "pending",
        );
        assert.isDefined((yield* service.list()).tasks.find((task) => task.id === input.id));
        yield* service.reconcileBotResults(source);
        assert.lengthOf(yield* Ref.get(sends), 1);
        yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id = ${resultCommand}`;
        yield* Ref.set(sendInvalidReceipt, false);
        yield* service.reconcileBotResults(source);
        assert.isTrue(yield* Ref.get(markedBeforeRelease));
        yield* service.reconcileBotResults(source);
        assert.deepEqual(yield* Ref.get(sends), [
          { threadId: dest, text: "certified answer" },
          { threadId: dest, text: "certified answer" },
        ]);
        assert.equal(yield* Ref.get(sourceSends), 1);
        const recovered = (yield* service.list()).tasks.find((task) => task.id === input.id);
        assert.isUndefined(recovered);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "generic schedules reject Bot targets and fail visibly if a legacy target becomes protected",
  () =>
    Effect.gen(function* () {
      const protectedTarget = yield* Ref.make(false);
      const sends = yield* Ref.make(0);
      const launches = yield* Ref.make(0);
      const projectId = ProjectId.make("project:test");
      const botThread = ThreadId.make("thread:bot");
      const botProject = ProjectId.make("project:bot-home");
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: () =>
                Ref.update(launches, (n) => n + 1).pipe(
                  Effect.as({ threadId: botThread } as never),
                ),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(threadShell(projectId)),
              sendToThread: () => Ref.update(sends, (n) => n + 1).pipe(Effect.as({} as never)),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            Layer.succeed(BotSchedule.BotsForSchedule, {
              requireActive: () => Effect.void,
              openHome: () => Effect.succeed(botThread),
              classifyTarget: (threadId, project) =>
                Ref.get(protectedTarget).pipe(
                  Effect.map(
                    (active) => active && (threadId === botThread || project === botProject),
                  ),
                ),
              withAdmission: (effect) => effect,
              findRun: () => Effect.succeed(null),
              hasReceipt: () => Effect.succeed(false),
              sendResult: () => Effect.void,
            }),
            NodeCrypto.layer,
            Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const input = {
          id: ScheduledTaskId.make("task:legacy-bot-thread"),
          title: "Legacy",
          prompt: "run",
          enabled: true,
          schedule: { type: "interval" as const, everyMs: 60_000 },
          projectId,
          threadId: botThread,
          workspaceStrategy: { type: "root" as const },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
        };
        yield* service.upsert(input);
        yield* service.upsert({
          ...input,
          id: ScheduledTaskId.make("task:legacy-bot-project"),
          projectId: botProject,
          threadId: null,
        });
        yield* Ref.set(protectedTarget, true);
        const rejectedThread = yield* service
          .upsert({ ...input, id: ScheduledTaskId.make("task:new-bot-thread") })
          .pipe(Effect.flip);
        assert.include(rejectedThread.message, "Bot destinations");
        const rejectedProject = yield* service
          .upsert({
            ...input,
            id: ScheduledTaskId.make("task:new-bot-project"),
            projectId: botProject,
            threadId: null,
          })
          .pipe(Effect.flip);
        assert.include(rejectedProject.message, "Bot destinations");
        yield* service.upsert({ ...input, title: "Still editable", enabled: false });
        yield* service.runNow({ id: input.id });
        yield* service.runNow({ id: ScheduledTaskId.make("task:legacy-bot-project") });
        assert.equal(yield* Ref.get(sends), 0);
        assert.equal(yield* Ref.get(launches), 0);
        const tasks = (yield* service.list()).tasks;
        assert.lengthOf(tasks, 2);
        for (const task of tasks) {
          assert.equal(task.lastRunStatus, "failed");
          assert.include(task.lastRunError ?? "", "Bot destinations");
          yield* service.delete({ id: task.id });
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const seedThread = (
  threadId: ThreadId,
  projectId: ProjectId,
  overrides: Parameters<typeof makeThread>[2] = {},
) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`seed:thread:${threadId}:${DateTime.toEpochMillis(now)}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: makeThread(threadId, now, { projectId, ...overrides }),
        },
      ],
    });
  });

const insertRow = (
  sql: SqlClient.SqlClient,
  row: {
    id: string | null;
    next: string | null;
    enabled: number;
    status: string;
    scheduleJson?: string;
    prompt?: string;
  },
  now: string,
) =>
  sql`INSERT INTO scheduled_tasks ${sql.insert({
    task_id: row.id,
    title: "task",
    prompt: row.prompt ?? "Run task",
    enabled: row.enabled,
    schedule_json: row.scheduleJson ?? '{"type":"interval","everyMs":60000}',
    project_id: "project:test",
    thread_id: null,
    workspace_strategy_json: '{"type":"root"}',
    model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_by: "user",
    creation_source: "web",
    created_at: now,
    updated_at: now,
    next_run_at: row.next,
    last_run_at: null,
    last_run_status: row.status,
    last_run_error: null,
    run_count: 0,
  })}`;

it.effect("loads only due tasks and skips corrupt due rows without decoding settled tasks", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-09-09T12:00:00.000Z";
    const secret = "PROMPT-SECRET-DO-NOT-LOG";
    const credential = "CREDENTIAL-SECRET-DO-NOT-LOG";
    for (const row of [
      { id: "due-now", next: now, enabled: 1, status: "never" },
      { id: "", next: now, enabled: 1, status: "never" },
      { id: "   ", next: now, enabled: 1, status: "never" },
      { id: null, next: now, enabled: 1, status: "never" },
      {
        id: "due-earlier",
        next: "2026-09-09T11:00:00.000Z",
        enabled: 1,
        status: "failed",
      },
      {
        id: "future-expanded-year",
        next: "+010000-01-01T00:00:00.000Z",
        enabled: 1,
        status: "never",
        scheduleJson: '{"type":"interval","everyMs":251613345600000}',
      },
      { id: "due-bad-date", next: "", enabled: 1, status: "never" },
      {
        id: "due-corrupt",
        next: now,
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      {
        id: "due-cred",
        next: now,
        enabled: 1,
        status: "never",
        scheduleJson: `{"type":"interval","everyMs":"${credential}"}`,
      },
      { id: "disabled", next: now, enabled: 0, status: "never", scheduleJson: "broken" },
      {
        id: "future",
        next: "2026-09-09T12:00:00.001Z",
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      {
        id: "unscheduled",
        next: null,
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      { id: "running", next: now, enabled: 1, status: "running", scheduleJson: "broken" },
    ]) {
      yield* insertRow(sql, { ...row, prompt: secret }, now);
    }
    const warnings: unknown[] = [];
    const tasks = yield* ScheduledTaskService.listDueTasks(DateTime.makeUnsafe(now)).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            warnings.push(message);
          }),
        ]),
      ),
    );
    assert.deepEqual(
      tasks.map((task) => task.id),
      ["due-earlier", "due-now"],
    );
    assert.equal(warnings.length, 6);
    const annotations = warnings.map(
      (warning) => (warning as ReadonlyArray<unknown>)[1] as Record<string, unknown>,
    );
    assert.deepEqual(
      annotations.map((annotation) => annotation.taskId),
      ["due-bad-date", null, "", "   ", "due-corrupt", "due-cred"],
    );
    const causes = annotations.map((annotation) => annotation.cause);
    assert.deepEqual(
      causes.map((cause) => (isScheduledTaskError(cause) ? cause.taskId : undefined)),
      [undefined, undefined, undefined, undefined, "due-corrupt", "due-cred"],
    );
    for (const cause of causes) {
      if (cause !== undefined) assert.isTrue(isScheduledTaskError(cause));
    }
    const rendered = NodeUtil.inspect(annotations, { depth: null });
    assert.isFalse(rendered.includes(secret));
    assert.isFalse(rendered.includes(credential));
    const running = yield* sql<{
      last_run_status: string;
    }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'running'`;
    assert.equal(running[0]?.last_run_status, "running");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "releases interrupted runs on startup and still executes due tasks, skipping corrupt rows",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      const hugeInterval = '{"type":"interval","everyMs":9000000000000000}';
      for (const row of [
        { id: "stuck-valid", next: now, status: "running" },
        { id: "stuck-corrupt", next: now, status: "running", scheduleJson: "broken" },
        { id: "stuck-huge", next: now, status: "running", scheduleJson: hugeInterval },
        { id: null, next: now, status: "running" },
        { id: "due-bad-date", next: "", status: "never" },
        { id: "due-healthy", next: now, status: "never" },
        { id: "due-huge", next: now, status: "never", scheduleJson: hugeInterval },
        { id: "due-second", next: now, status: "never" },
        { id: "due-third", next: now, status: "never" },
      ]) {
        yield* insertRow(sql, { ...row, enabled: 1 }, now);
      }

      yield* TestClock.setTime(Date.parse(now) + 1_000);
      const dispatched = yield* Ref.make(0);
      const lastDispatched = yield* Deferred.make<void>();
      const releaseLast = yield* Deferred.make<void>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            makeScheduledTaskServiceLayer({
              sql,
              decorateLaunch: (real) => ({
                ...real,
                launch: () =>
                  Ref.updateAndGet(dispatched, (n) => n + 1).pipe(
                    Effect.andThen((n) =>
                      n === 4
                        ? Deferred.succeed(lastDispatched, undefined).pipe(
                            Effect.andThen(Deferred.await(releaseLast)),
                          )
                        : Effect.void,
                    ),
                    Effect.andThen(Effect.die(new Error("test launch failure"))),
                  ),
              }),
            }),
          );
          // The poll delays before its first pass; advance the frozen clock once.
          yield* TestClock.adjust("6 seconds");
          yield* Deferred.await(lastDispatched);
          const inflight = yield* sql<{
            last_run_status: string;
          }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'due-third'`;
          assert.equal(inflight[0]?.last_run_status, "running");
          yield* Deferred.succeed(releaseLast, undefined);
        }),
      );

      const rows = yield* sql<{
        task_id: string | null;
        last_run_status: string;
        last_run_error: string | null;
        next_run_at: string | null;
        run_count: number;
      }>`SELECT task_id, last_run_status, last_run_error, next_run_at, run_count
       FROM scheduled_tasks ORDER BY task_id`;
      const byId = new Map(rows.map((row) => [row.task_id, row]));
      assert.equal(rows.length, 9);
      assert.equal(byId.get("stuck-valid")?.last_run_status, "failed");
      assert.isNotNull(byId.get("stuck-valid")?.next_run_at);
      assert.equal(byId.get("stuck-corrupt")?.last_run_status, "failed");
      assert.equal(byId.get(null)?.last_run_status, "failed");
      const stuckHuge = byId.get("stuck-huge");
      assert.equal(stuckHuge?.last_run_status, "failed");
      assert.isNull(stuckHuge?.next_run_at);
      for (const id of ["stuck-valid", "stuck-corrupt", "stuck-huge", null]) {
        const row = byId.get(id);
        assert.equal(row?.last_run_error, "Run was interrupted by a server restart.");
        assert.equal(row?.run_count, 1);
      }
      for (const id of ["due-healthy", "due-huge", "due-second"]) {
        const row = byId.get(id);
        assert.equal(row?.last_run_status, "failed");
        assert.isTrue(row?.last_run_error?.includes("test launch failure") === true);
        assert.equal(row?.run_count, 1);
      }
      assert.isNull(byId.get("due-huge")?.next_run_at);
      assert.equal(byId.get("due-bad-date")?.last_run_status, "never");
      assert.equal(byId.get("due-bad-date")?.run_count, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const restartAfterInterruptedRun = (
  accepted: boolean,
  schedule: "once" | "interval" = "once",
  savedNext?: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runAt = "2026-09-09T12:00:00.000Z";
    const startedAt = "2026-09-09T12:00:01.000Z";
    yield* insertRow(
      sql,
      {
        id: "once-interrupted",
        next: savedNext ?? runAt,
        enabled: 1,
        status: "running",
        scheduleJson:
          schedule === "once"
            ? `{"type":"once","runAt":"${runAt}"}`
            : '{"type":"interval","everyMs":3600000}',
      },
      runAt,
    );
    yield* sql`UPDATE scheduled_tasks SET last_run_at = ${startedAt} WHERE task_id = 'once-interrupted'`;
    if (accepted) {
      yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
        VALUES (${`scheduled-task:once-interrupted:${Date.parse(startedAt)}:scheduled`}, 'thread',
          'thread:once', 'thread.launch', ${startedAt}, 1, 'accepted', NULL)
      `;
    }

    yield* TestClock.setTime(Date.parse(startedAt) + 60_000);
    const launches = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          makeScheduledTaskServiceLayer({
            sql,
            decorateLaunch: (real) => ({
              ...real,
              launch: (input) =>
                Ref.update(launches, (all) => [...all, input.initialMessage?.text ?? ""]).pipe(
                  Effect.as(makeStubLaunchResult(ThreadId.make("thread:once"), input)),
                ),
            }),
          }),
        );
        yield* TestClock.adjust("6 seconds");
      }),
    );

    const [row] = yield* sql<{
      last_run_status: string;
      next_run_at: string | null;
    }>`SELECT last_run_status, next_run_at FROM scheduled_tasks WHERE task_id = 'once-interrupted'`;
    return { launches: yield* Ref.get(launches), row };
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect("a one-time run a restart interrupted before dispatch still sends its prompt", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(false);
    assert.deepEqual(launches, ["Run task"]);
    assert.notEqual(row?.last_run_status, "failed");
  }),
);

it.effect("a one-time run a restart interrupted after dispatch is not sent again", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(true);
    assert.deepEqual(launches, []);
    assert.equal(row?.next_run_at, null);
  }),
);

it.effect("an interval run a restart interrupted before dispatch still sends its prompt", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(false, "interval");
    assert.deepEqual(launches, ["Run task"]);
    assert.notEqual(row?.last_run_status, "failed");
  }),
);

it.effect("a restart does not resend an interval run with an accepted receipt", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(true, "interval");
    assert.deepEqual(launches, []);
    // The next run stays on the hourly cadence of the slot that was due.
    assert.equal(row?.next_run_at, "2026-09-09T13:00:00.000Z");

    // Editing the interval while dispatch is in flight saves a new, future slot.
    const saved = "2026-09-09T13:00:30.000Z";
    const edited = yield* restartAfterInterruptedRun(true, "interval", saved);
    assert.deepEqual(edited.launches, []);
    assert.equal(edited.row?.next_run_at, saved);
  }),
);

const restartAfterInterruptedFixedTimeRun = (options: {
  readonly accepted: boolean;
  readonly slotAlreadyCompleted?: boolean;
  readonly rescheduledForTomorrow?: boolean;
  readonly storedNextAfterSlot?: boolean;
  readonly restartBeforeSlot?: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = (hour: number, minute: number, day: number, second = 0) =>
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 9, day, hour, minute, second, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
    const slot = at(9, 0, 9);
    const nextSlot = at(9, 0, 10);
    const startedAt =
      options.rescheduledForTomorrow || options.storedNextAfterSlot
        ? at(8, 59, 9, 59)
        : options.slotAlreadyCompleted
          ? at(9, 2, 9)
          : at(9, 0, 9, 1);
    const slotIso = DateTime.formatIso(DateTime.toUtc(slot));
    const nextSlotIso = DateTime.formatIso(DateTime.toUtc(nextSlot));
    const startedAtIso = DateTime.formatIso(DateTime.toUtc(startedAt));
    const initialRunCount = options.slotAlreadyCompleted ? 1 : 0;
    yield* insertRow(
      sql,
      {
        id: "fixed-interrupted",
        next: options.storedNextAfterSlot
          ? DateTime.formatIso(DateTime.toUtc(at(10, 0, 9)))
          : options.slotAlreadyCompleted || options.rescheduledForTomorrow
            ? nextSlotIso
            : slotIso,
        enabled: 1,
        status: "running",
        scheduleJson: '{"type":"fixed_time","timeOfDay":"09:00"}',
      },
      options.rescheduledForTomorrow
        ? DateTime.formatIso(DateTime.toUtc(at(9, 0, 9, 30)))
        : slotIso,
    );
    yield* sql`
      UPDATE scheduled_tasks
      SET last_run_at = ${startedAtIso}, run_count = ${initialRunCount}
      WHERE task_id = 'fixed-interrupted'
    `;
    if (options.accepted) {
      yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
        VALUES (${`scheduled-task:fixed-interrupted:${DateTime.toEpochMillis(startedAt)}:scheduled`}, 'thread',
          'thread:fixed', 'thread.launch', ${startedAtIso}, 1, 'accepted', NULL)
      `;
    }

    yield* TestClock.setTime(
      options.restartBeforeSlot
        ? DateTime.toEpochMillis(slot) - 2_000
        : DateTime.toEpochMillis(startedAt) + 60_000,
    );
    const launches = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          makeScheduledTaskServiceLayer({
            sql,
            decorateLaunch: (real) => ({
              ...real,
              launch: (input) =>
                Ref.update(launches, (all) => [...all, input.initialMessage?.text ?? ""]).pipe(
                  Effect.as(makeStubLaunchResult(ThreadId.make("thread:fixed"), input)),
                ),
            }),
          }),
        );
        yield* TestClock.adjust("6 seconds");
      }),
    );

    const [row] = yield* sql<{
      last_run_status: string;
      next_run_at: string | null;
      run_count: number;
    }>`SELECT last_run_status, next_run_at, run_count FROM scheduled_tasks WHERE task_id = 'fixed-interrupted'`;
    return { launches: yield* Ref.get(launches), row, nextSlotIso };
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect(
  "a fixed-time run a restart interrupted before dispatch still sends its prompt within the grace period",
  () =>
    Effect.gen(function* () {
      const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
        accepted: false,
      });
      assert.deepEqual(launches, ["Run task"]);
      assert.equal(row?.last_run_status, "succeeded");
      assert.equal(row?.next_run_at, nextSlotIso);
      assert.equal(row?.run_count, 1);
    }),
);

it.effect("a restart after the clock stepped back before the slot still sends an unsent run", () =>
  Effect.gen(function* () {
    const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
      accepted: false,
      restartBeforeSlot: true,
    });
    assert.deepEqual(launches, ["Run task"]);
    assert.equal(row?.next_run_at, nextSlotIso);
    assert.equal(row?.run_count, 1);
  }),
);

it.effect("a fixed-time run a restart interrupted after dispatch is not sent again", () =>
  Effect.gen(function* () {
    const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
      accepted: true,
    });
    assert.deepEqual(launches, []);
    assert.equal(row?.last_run_status, "failed");
    assert.equal(row?.next_run_at, nextSlotIso);
    assert.equal(row?.run_count, 1);
  }),
);

it.effect(
  "a fixed-time manual run interrupted before dispatch does not re-fire an already-completed slot",
  () =>
    Effect.gen(function* () {
      const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
        accepted: false,
        slotAlreadyCompleted: true,
      });
      assert.deepEqual(launches, []);
      assert.equal(row?.last_run_status, "failed");
      assert.equal(row?.next_run_at, nextSlotIso);
      assert.equal(row?.run_count, 2);
    }),
);

it.effect("a restart keeps tomorrow's slot when a task was rescheduled during a run", () =>
  Effect.gen(function* () {
    const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
      accepted: false,
      rescheduledForTomorrow: true,
    });
    assert.deepEqual(launches, []);
    assert.equal(row?.next_run_at, nextSlotIso);
    assert.equal(row?.run_count, 1);
  }),
);

it.effect("a restart still sends today's slot when the stored time is from another zone", () =>
  Effect.gen(function* () {
    const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
      accepted: false,
      storedNextAfterSlot: true,
    });
    assert.deepEqual(launches, ["Run task"]);
    assert.equal(row?.next_run_at, nextSlotIso);
  }),
);

it.effect("thread cleanup notifies subscribers and a finishing run cannot recreate the task", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:deleted-during-run");
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const subscribed = yield* Deferred.make<void>();
    const running = yield* Deferred.make<void>();
    const removed = yield* Deferred.make<void>();
    const layer = makeScheduledTaskServiceLayer({
      sql,
      decorateThreadManagement: (real) => ({
        ...real,
        sendToThread: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Effect.die("test dispatch failure")),
          ),
      }),
    });
    yield* Effect.gen(function* () {
      yield* seedThread(threadId, projectId);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:deleted-during-run"),
        title: "Check orchestration",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.subscribeList().pipe(
        Stream.runForEach(({ tasks }) => {
          const current = tasks.find((candidate) => candidate.id === task.id);
          if (current === undefined) return Deferred.succeed(removed, undefined);
          return current.lastRunStatus === "running"
            ? Deferred.succeed(running, undefined)
            : Deferred.succeed(subscribed, undefined);
        }),
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);
      const run = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Deferred.await(running);
      const refused = yield* service.runNow({ id: task.id }).pipe(Effect.flip);
      assert.equal(refused.message, "Schedule task is already running.");
      yield* service.deleteForThread(threadId);
      yield* Deferred.await(removed);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(run);
      assert.lengthOf((yield* service.list()).tasks, 0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { status: "failed", error: "Weekly usage limit reached", mode: "queue", heldWarning: false },
  { status: "failed", error: "Weekly usage limit reached", mode: "auto", heldWarning: false },
  // A declined steer: the active run completes without it and the message moves on to run:3.
  {
    status: "completed",
    error: "The run was stopped.",
    mode: "auto",
    heldWarning: false,
    movedTo: { runId: "run:3", status: "interrupted" },
  },
  // The turn completes before the steer lands; its fallback moves the message to run:3 only
  // once the steer settles.
  {
    status: "completed",
    error: "The run was stopped.",
    mode: "auto",
    heldWarning: false,
    movedTo: { runId: "run:3", status: "interrupted" },
    lateFallback: true,
  },
  { status: "interrupted", error: "The run was stopped.", mode: "queue", heldWarning: false },
  { status: "completed", error: null, mode: "queue", heldWarning: false },
  { status: "completed", error: null, mode: "queue", heldWarning: true },
  // Promoted to steer the active run: its own run is cancelled, its message joins run:1.
  {
    status: "cancelled",
    error: null,
    mode: "queue",
    heldWarning: true,
    movedTo: { runId: "run:1", status: "completed" },
  },
] as const)("a $mode run that ends $status (held: $heldWarning) records it", (outcome) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:quota");
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    } as const;
    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const lateFallbackAction = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const watchingRun = yield* Deferred.make<void>();

    const layer = makeScheduledTaskServiceLayer({
      sql,
      adapters: [
        makeCapturingCodexAdapter(capturedTurns, {
          response: "ok",
          modelSelection,
          holdTurn: Effect.never,
        }),
      ],
      decorateThreadManagement: (real) => ({
        ...real,
        waitForThread: (input) =>
          Deferred.succeed(watchingRun, undefined).pipe(Effect.andThen(real.waitForThread(input))),
        awaitActiveSteerDelivery: (id, delivery) =>
          real
            .awaitActiveSteerDelivery(id, delivery)
            .pipe(Effect.andThen(Effect.flatten(Ref.get(lateFallbackAction)))),
      }),
    });

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const startAt = yield* DateTime.now;
      const earlierRunId = RunId.make("run:1");

      yield* seedThread(threadId, projectId);
      if (outcome.mode === "auto") {
        yield* threadManagement.sendToThread({
          commandId: CommandId.make("command:quota:active-turn"),
          projectId,
          threadId,
          messageId: MessageId.make("message:active"),
          text: "Active turn",
          attachments: [],
          modelSelection,
          createdBy: "user",
          creationSource: "web",
          mode: "auto",
        });
        yield* effectWorker.drain();
        yield* awaitRunningTurn(threadManagement, threadId);
      } else {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:run-1"),
              type: "run.created",
              threadId,
              occurredAt: startAt,
              payload: makeRun(threadId, earlierRunId, startAt, {
                ordinal: 1,
                status: "completed",
                userMessageId: MessageId.make("message:earlier"),
              }),
            },
          ],
        });
      }

      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:quota"),
        title: "Quota bookkeeping",
        sendMode: outcome.mode,
        prompt: "Update the notes",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.runNow({ id: task.id });
      if (outcome.mode === "auto") {
        yield* effectWorker.drain();
      }
      yield* Deferred.await(watchingRun);

      const records = yield* threadManagement.getThreadRecords(threadId, ["runs", "messages"]);
      const taskMessage = records.messages.find((message) => message.scheduledTaskId === task.id)!;
      const trackedRun = records.runs.find((run) => run.id === taskMessage.runId)!;

      assert.isTrue((yield* service.list()).tasks[0]?.lastRunInProgress);

      if (outcome.heldWarning) {
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'failed',
          last_run_error = 'A previous occurrence is held in the thread queue. Resume or remove it to run this task again.'
          WHERE task_id = ${task.id}`;
      }

      const finishAt = yield* DateTime.now;
      const moveToRun3 = Effect.gen(function* () {
        const movedRunId = RunId.make("run:3");
        const movedAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:moved-run"),
              type: "run.created",
              threadId,
              occurredAt: movedAt,
              payload: makeRun(threadId, movedRunId, movedAt, {
                ordinal: trackedRun.ordinal + 1,
                status: "interrupted",
                userMessageId: taskMessage.id,
              }),
            },
            {
              id: EventId.make("seed:quota:moved-message"),
              type: "message.updated",
              threadId,
              occurredAt: movedAt,
              payload: { ...taskMessage, runId: movedRunId, updatedAt: movedAt },
            },
          ],
        });
      }).pipe(Effect.orDie);

      if ("lateFallback" in outcome) {
        yield* Ref.set(lateFallbackAction, moveToRun3);
      }

      if (outcome.status === "failed") {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:error-item"),
              type: "turn-item.updated",
              threadId,
              occurredAt: finishAt,
              payload: {
                id: TurnItemId.make("turn-item:quota:error"),
                threadId,
                runId: trackedRun.id,
                nodeId: trackedRun.rootNodeId!,
                providerThreadId: trackedRun.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 99,
                status: "failed",
                title: null,
                startedAt: finishAt,
                completedAt: finishAt,
                updatedAt: finishAt,
                type: "error",
                failure: {
                  class: "usage_limit",
                  message: "Weekly usage limit reached",
                  code: null,
                  retryable: true,
                },
              },
            },
            {
              id: EventId.make("seed:quota:failed-run"),
              type: "run.updated",
              threadId,
              occurredAt: finishAt,
              payload: { ...trackedRun, status: "failed", completedAt: finishAt },
            },
          ],
        });
      } else if ("movedTo" in outcome && outcome.movedTo.runId === "run:3") {
        if (!("lateFallback" in outcome)) {
          yield* moveToRun3;
        }
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:completed-run"),
              type: "run.updated",
              threadId,
              occurredAt: finishAt,
              payload: { ...trackedRun, status: "completed", completedAt: finishAt },
            },
          ],
        });
      } else if ("movedTo" in outcome && outcome.movedTo.runId === "run:1") {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:promoted-message"),
              type: "message.updated",
              threadId,
              occurredAt: finishAt,
              payload: { ...taskMessage, runId: earlierRunId, updatedAt: finishAt },
            },
            {
              id: EventId.make("seed:quota:cancelled-run"),
              type: "run.updated",
              threadId,
              occurredAt: finishAt,
              payload: { ...trackedRun, status: "cancelled", completedAt: finishAt },
            },
          ],
        });
      } else {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:terminal-run"),
              type: "run.updated",
              threadId,
              occurredAt: finishAt,
              payload: { ...trackedRun, status: outcome.status, completedAt: finishAt },
            },
          ],
        });
      }

      const finalTask = Option.getOrUndefined(
        yield* service.subscribeList().pipe(
          Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
          Stream.filter(
            (current) =>
              current?.lastRunError === outcome.error && current.lastRunInProgress !== true,
          ),
          Stream.runHead,
        ),
      );
      assert.equal(finalTask?.lastRunError, outcome.error);
      assert.equal(finalTask?.runCount, 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a one-time task is removed once its turn completes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:once");
    const layer = makeScheduledTaskServiceLayer({ sql });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* seedThread(threadId, projectId);
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:once"),
        title: "Release notes",
        prompt: "Draft the release notes",
        enabled: true,
        schedule: { type: "once", runAt: "2026-11-01T07:01:00.000Z" },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const dispatched = service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
        Stream.filter((current) => current?.lastRunStatus === "succeeded"),
        Stream.runHead,
      );
      const removed = service.subscribeList().pipe(
        Stream.filter(({ tasks }) => tasks.every((candidate) => candidate.id !== task.id)),
        Stream.runHead,
      );
      const recorded = yield* Effect.forkChild(dispatched);
      const gone = yield* Effect.forkChild(removed);
      yield* TestClock.adjust("2 minutes");
      // The dispatch alone keeps it: the turn can still fail.
      assert.isNull(Option.getOrThrow(yield* Fiber.join(recorded))?.nextRunAt);
      const { runs } = yield* threadManagement.getThreadRecords(threadId, ["runs"]);
      const run = runs[0]!;
      const completedAt = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:once:completed"),
            type: "run.updated",
            threadId,
            occurredAt: completedAt,
            payload: { ...run, status: "completed", completedAt },
          },
        ],
      });
      yield* Fiber.join(gone);
      assert.lengthOf((yield* service.list()).tasks, 0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a declined steer reads as queued until its own run starts, however long it waits", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:coordinator");
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    } as const;
    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const queuedWaits = yield* Ref.make(0);
    const watchingActiveRun = yield* Deferred.make<void>();
    const waitingAgain = yield* Deferred.make<void>();
    const layer = makeScheduledTaskServiceLayer({
      sql,
      adapters: [
        makeCapturingCodexAdapter(capturedTurns, {
          response: "ok",
          modelSelection,
          holdTurn: Effect.never,
        }),
      ],
      decorateThreadManagement: (real) => ({
        ...real,
        waitForThread: (input) =>
          input.untilStarted === true
            ? Ref.getAndUpdate(queuedWaits, (count) => count + 1).pipe(
                Effect.flatMap((count) => {
                  if (count === 0) {
                    // The first queued wait times out after a day; the watch waits again.
                    return real
                      .getProjectThreadRecords(
                        { projectId: input.projectId, threadId: input.threadId },
                        ["runs"],
                        { runIds: input.runId === undefined ? [] : [input.runId] },
                      )
                      .pipe(
                        Effect.map(({ runs }) => ({
                          threadId: input.threadId,
                          run: runs[0] ?? null,
                          timedOut: true,
                        })),
                      );
                  }
                  return Deferred.succeed(waitingAgain, undefined).pipe(
                    Effect.andThen(real.waitForThread(input)),
                  );
                }),
              )
            : Deferred.succeed(watchingActiveRun, undefined).pipe(
                Effect.andThen(real.waitForThread(input)),
              ),
      }),
    });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const service = yield* ScheduledTaskService.ScheduledTaskService;

      yield* seedThread(threadId, projectId);
      yield* threadManagement.sendToThread({
        commandId: CommandId.make("command:watchdog:active-turn"),
        projectId,
        threadId,
        messageId: MessageId.make("message:active"),
        text: "Coordinating subagents",
        attachments: [],
        modelSelection,
        createdBy: "user",
        creationSource: "web",
        mode: "auto",
      });
      yield* effectWorker.drain();
      yield* awaitRunningTurn(threadManagement, threadId);

      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:watchdog"),
        title: "Watchdog",
        sendMode: "auto",
        prompt: "Check on the subagents",
        enabled: true,
        schedule: { type: "interval", everyMs: 1_200_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const awaitQueued = (expected: boolean) =>
        service.subscribeList().pipe(
          Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
          Stream.filter((current) => (current?.lastRunQueued === true) === expected),
          Stream.runHead,
        );
      yield* service.runNow({ id: task.id });
      assert.notEqual((yield* service.list()).tasks[0]?.lastRunQueued, true);
      yield* Deferred.await(watchingActiveRun);

      const records = yield* threadManagement.getThreadRecords(threadId, ["messages"]);
      const taskMessage = records.messages.find((message) => message.scheduledTaskId === task.id)!;
      const requeuedRunId = RunId.make("run:3");
      const declinedAt = yield* DateTime.now;
      const requeuedRun = makeRun(threadId, requeuedRunId, declinedAt, {
        ordinal: 3,
        status: "queued",
        queuePosition: 1,
        userMessageId: taskMessage.id,
      });

      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:watchdog:declined-message"),
            type: "message.updated",
            threadId,
            occurredAt: declinedAt,
            payload: { ...taskMessage, runId: requeuedRunId, updatedAt: declinedAt },
          },
          {
            id: EventId.make("seed:watchdog:declined-run"),
            type: "run.created",
            threadId,
            occurredAt: declinedAt,
            payload: requeuedRun,
          },
        ],
      });
      yield* awaitQueued(true);

      yield* Deferred.await(waitingAgain);
      const startedAt = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:watchdog:requeued-started"),
            type: "run.updated",
            threadId,
            occurredAt: startedAt,
            payload: { ...requeuedRun, status: "running", startedAt },
          },
        ],
      });
      yield* awaitQueued(false);
      assert.equal((yield* service.list()).tasks[0]?.lastRunStatus, "succeeded");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a bound run follows its thread when promotion moves it mid-send", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const scratch = ProjectId.make("project:scratch");
    const promoted = ProjectId.make("project:promoted");
    const threadId = ThreadId.make("thread:promoted-during-run");
    const saving = yield* Deferred.make<void>();
    const resumeSave = yield* Deferred.make<void>();
    const sends = yield* Ref.make<Array<{ projectId: ProjectId; commandId: string; mode: string }>>(
      [],
    );
    // Saving reads it first. Then the rebind lands, and the promotion commits between the shell
    // read and the retry.
    const shellProjects = yield* Ref.make([promoted, scratch, promoted]);
    const layer = makeScheduledTaskServiceLayer({
      sql,
      decorateThreadManagement: (real) => ({
        ...real,
        sendToThread: (input) =>
          Ref.updateAndGet(sends, (all) => [
            ...all,
            { projectId: input.projectId, commandId: input.commandId, mode: input.mode },
          ]).pipe(
            Effect.flatMap((all) =>
              all.length < 3
                ? Effect.fail(
                    new ThreadManagementService.ThreadManagementThreadNotFoundError({
                      projectId: input.projectId,
                      threadId: input.threadId,
                    }),
                  )
                : real.sendToThread(input),
            ),
          ),
        getThreadShell: (id) =>
          real
            .getThreadShell(id)
            .pipe(
              Effect.flatMap((shell) =>
                shell === null
                  ? Effect.succeed(null)
                  : Ref.modify(shellProjects, ([next, ...rest]) => [
                      { ...shell, projectId: next ?? promoted },
                      rest,
                    ]),
              ),
            ),
      }),
      decorateManagedFolders: (real) => ({
        ...real,
        isScratchProject: () =>
          Deferred.succeed(saving, undefined).pipe(
            Effect.andThen(Deferred.await(resumeSave)),
            Effect.as(true),
          ),
      }),
    });
    yield* Effect.gen(function* () {
      yield* seedThread(threadId, promoted);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input: ScheduledTaskUpsertInput = {
        id: ScheduledTaskId.make("task:promoted-during-run"),
        title: "Check in",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: promoted,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      };
      yield* service.upsert({ ...input, sendMode: "auto" });
      // A save from a client or tool that predates the mode keeps it.
      const { task } = yield* service.upsert(input);

      const result = yield* service.runNow({ id: task.id });

      assert.equal(result.threadId, threadId);
      const attempts = yield* Ref.get(sends);
      assert.deepEqual(
        attempts.map((attempt) => attempt.projectId),
        [promoted, scratch, promoted],
      );
      assert.equal(new Set(attempts.map((attempt) => attempt.commandId)).size, 1);
      assert.deepEqual(new Set(attempts.map((attempt) => attempt.mode)), new Set(["auto"]));
      const staleSave = yield* service
        .upsert({
          ...input,
          workspaceStrategy: { type: "worktree", branch: "task", baseRef: "main" },
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(saving);
      yield* service.upsert({ ...input, sendMode: "queue" });
      yield* Deferred.succeed(resumeSave, undefined);
      assert.equal((yield* Fiber.join(staleSave)).task.sendMode, "queue");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a fresh-session task launches one thread, then starts each later run fresh in it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const launches = yield* Ref.make(0);
    const sends = yield* Ref.make<Array<{ threadId: ThreadId; freshContext?: boolean }>>([]);
    const launched = ThreadId.make("thread:fresh-session-task");
    const seedLaunched = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: { register: () => Effect.void },
      decorateLaunch: (real) => ({
        ...real,
        launch: (input) =>
          Ref.update(launches, (n) => n + 1).pipe(
            Effect.andThen(Effect.flatten(Ref.get(seedLaunched))),
            Effect.as(makeStubLaunchResult(launched, input)),
          ),
      }),
      decorateThreadManagement: (real) => ({
        ...real,
        sendToThread: (input) =>
          Ref.update(sends, (all) => [
            ...all,
            {
              threadId: input.threadId,
              ...(input.freshContext === undefined ? {} : { freshContext: input.freshContext }),
            },
          ]).pipe(Effect.andThen(real.sendToThread(input))),
      }),
    });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      yield* Ref.set(
        seedLaunched,
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("seed:fresh-session:launched"),
                type: "thread.created",
                threadId: launched,
                occurredAt: now,
                payload: makeThread(launched, now, { projectId }),
              },
            ],
          });
        }).pipe(Effect.orDie),
      );
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = {
        id: ScheduledTaskId.make("task:fresh-session"),
        title: "Triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      } as const;
      yield* service.upsert({ ...input, threadMode: "fresh_session" });

      assert.equal((yield* service.runNow({ id: input.id })).threadId, launched);
      // A form opened before the first run saves no thread; the binding stays.
      const { task } = yield* service.upsert({
        ...input,
        threadId: null,
        threadMode: "fresh_session",
      });
      assert.equal(task.threadId, launched);
      assert.equal(task.threadMode, "fresh_session");
      // A client that predates thread modes sends neither; both stay.
      const legacy = yield* service.upsert({ ...input, threadId: null });
      assert.equal(legacy.task.threadId, launched);
      assert.equal(legacy.task.threadMode, "fresh_session");
      yield* service.runNow({ id: input.id });

      assert.equal(yield* Ref.get(launches), 1);
      assert.deepEqual(yield* Ref.get(sends), [{ threadId: launched, freshContext: true }]);
      // Its thread stays in the old project, so moving the task leaves it for a new one.
      const moved = yield* service.upsert({
        ...input,
        projectId: ProjectId.make("project:moved"),
        threadId: launched,
      });
      assert.equal(moved.task.threadId, null);
      assert.equal(moved.task.threadMode, "fresh_session");
      const unbound = yield* service.upsert({ ...input, threadMode: "new_thread" });
      assert.equal(unbound.task.threadId, null);
      // Clearing the thread keeps the mode, so the next run starts a thread for later runs.
      yield* service.upsert({ ...input, threadId: launched, threadMode: "continue" });
      const cleared = yield* service.upsert({
        ...input,
        threadId: null,
        unbindThread: true,
        threadMode: "continue",
      });
      assert.equal(cleared.task.threadId, null);
      assert.equal(cleared.task.threadMode, "continue");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a launch that fails because the project is gone records that reason", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: { register: () => Effect.void },
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:orphaned");
      yield* service.upsert({
        id,
        title: "Nightly triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:removed"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        threadMode: "new_thread",
      } as const);
      const { task } = yield* service.runNow({ id });

      assert.equal(task.lastRunStatus, "failed");
      assert.equal(task.lastRunError, "Project not found.");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { state: "departed", retarget: false, enabled: false },
  { state: "departing", retarget: false, enabled: true },
  { state: "departed", retarget: true, enabled: true },
] as const)(
  "a run refused because its thread is $state (retargeted mid-run: $retarget) leaves the task enabled: $enabled",
  (move) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:test");
      const movedThreadId = ThreadId.make("thread:moved");
      const hereThreadId = ThreadId.make("thread:here");
      const sending = yield* Deferred.make<void>();
      const retargeted = yield* Deferred.make<void>();
      const layer = makeScheduledTaskServiceLayer({
        sql,
        scheduler: { register: () => Effect.void },
        decorateThreadManagement: (real) => ({
          ...real,
          sendToThread: (input) =>
            (move.retarget
              ? Deferred.succeed(sending, undefined).pipe(
                  Effect.andThen(Deferred.await(retargeted)),
                )
              : Effect.void
            ).pipe(
              Effect.andThen(
                Effect.fail(
                  new Orchestrator.OrchestratorThreadMovedError({
                    commandId: input.commandId,
                    threadId: input.threadId,
                    label: "Work laptop",
                    state: move.state,
                  }),
                ),
              ),
            ),
        }),
      });
      yield* Effect.gen(function* () {
        yield* seedThread(movedThreadId, projectId);
        yield* seedThread(hereThreadId, projectId);
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const input = {
          id: ScheduledTaskId.make("task:moved"),
          title: "Claim credits",
          prompt: "Claim the emailed credits",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId,
          threadId: movedThreadId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        } as const;
        const { task } = yield* service.upsert(input);
        const run = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
        if (move.retarget) {
          yield* Deferred.await(sending);
          yield* service.upsert({ ...input, threadId: hereThreadId });
          yield* Deferred.succeed(retargeted, undefined);
        }
        yield* Fiber.join(run);

        const [stored] = (yield* service.list()).tasks;
        assert.equal(stored?.lastRunStatus, "failed");
        assert.match(stored?.lastRunError ?? "", /Work laptop/);
        assert.equal(stored?.threadId, move.retarget ? "thread:here" : "thread:moved");
        assert.equal(stored?.enabled, move.enabled);
        assert.equal(stored?.nextRunAt === null, !move.enabled);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("refuses saving an enabled task above the policy ceiling", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const boundThreadId = ThreadId.make("thread:bound");
    const layer = makeScheduledTaskServiceLayer({
      sql,
      policy: {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { maxRuntimeMode: "auto-accept-edits" },
      },
    });
    yield* Effect.gen(function* () {
      yield* seedThread(boundThreadId, projectId);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const save = (enabled: boolean) =>
        service.upsert({
          id: ScheduledTaskId.make("task:above-ceiling"),
          title: "Nightly",
          prompt: "Check progress",
          enabled,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
      const refused = yield* save(true).pipe(Effect.flip);
      assert.equal(refused.message, "Example Corp limits threads to Auto-accept edits.");
      assert.lengthOf((yield* service.list()).tasks, 0);
      // A disabled task does not run, so it can still be saved.
      yield* save(false);
      assert.lengthOf((yield* service.list()).tasks, 1);
      // Nor can it be switched back on while its mode is above the ceiling.
      const reenabled = yield* service
        .setEnabled({ id: ScheduledTaskId.make("task:above-ceiling"), enabled: true })
        .pipe(Effect.flip);
      assert.equal(reenabled.message, "Example Corp limits threads to Auto-accept edits.");
      // A task bound to a thread runs in that thread's mode, so its own is not checked.
      const bound = {
        id: ScheduledTaskId.make("task:bound"),
        title: "Follow up",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      } as const;
      yield* service.upsert({ ...bound, threadId: boundThreadId });
      // Nor when an edit omits the thread it stays bound to.
      yield* service.upsert(bound);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("checks a task's destination thread only when the destination changes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const project = ProjectId.make("project:test");
    const otherProject = ProjectId.make("project:other");
    const destination = ThreadId.make("thread:destination");
    const archivedAt = DateTime.makeUnsafe("2026-11-05T00:00:00.000Z");
    const consumed = yield* Ref.make(0);
    const layer = makeScheduledTaskServiceLayer({
      sql,
      decorateSecretRequests: (real) => ({
        ...real,
        consume: (ref) =>
          Ref.update(consumed, (count) => count + 1).pipe(Effect.andThen(real.consume(ref))),
      }),
    });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      yield* seedThread(destination, project);
      yield* seedThread(ThreadId.make("thread:archived"), project, { archivedAt });
      yield* seedThread(ThreadId.make("thread:deleted"), project, { deletedAt: archivedAt });
      yield* seedThread(ThreadId.make("thread:other-project"), otherProject);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:destination");
      const save = (
        threadId: ThreadId,
        schedule: ScheduledTaskUpsertInput["schedule"] = { type: "interval", everyMs: 60_000 },
      ) =>
        service.upsert({
          id,
          title: "Follow up",
          prompt: "Check progress",
          enabled: true,
          schedule,
          projectId: project,
          threadId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });

      for (const [threadId, message] of [
        ["thread:missing", "That thread no longer exists."],
        ["thread:deleted", "That thread no longer exists."],
        ["thread:archived", "That thread is archived. Unarchive it or pick another destination."],
        ["thread:other-project", "That thread belongs to a different project."],
      ] as const) {
        const refused = yield* save(ThreadId.make(threadId)).pipe(Effect.flip);
        assert.equal(refused.message, message);
      }
      assert.lengthOf((yield* service.list()).tasks, 0);

      // A rejected save must not burn a one-shot secret.
      yield* save(ThreadId.make("thread:missing"), {
        type: "webhook",
        signature: {
          header: "x-signature",
          encoding: "hex",
          prefix: "",
          secretRef: SecretRef.make("secret-ref:00000000000000000000000000000001"),
        },
      }).pipe(Effect.flip);
      assert.equal(yield* Ref.get(consumed), 0);

      yield* save(destination);
      // A task whose thread was archived later stays editable.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:destination:archived"),
            type: "thread.archived",
            threadId: destination,
            occurredAt: archivedAt,
            payload: makeThread(destination, archivedAt, { projectId: project, archivedAt }),
          },
        ],
      });
      assert.equal((yield* save(destination)).task.threadId, destination);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a task paused while the scheduler checks for a queued run does not start", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const dueWork = yield* Ref.make<Effect.Effect<void> | null>(null);
    const lookupStarted = yield* Deferred.make<void>();
    const releaseLookup = yield* Deferred.make<void>();
    const runTaskFinished = yield* Deferred.make<void>();
    const sends = yield* Ref.make(0);
    const threadId = ThreadId.make("thread:paused-during-lookup");
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (span.name === "ScheduledTaskService.runTask") {
            Deferred.doneUnsafe(runTaskFinished, Effect.void);
          }
        };
        return span;
      },
    });
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: {
        register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
          name === "scheduled-tasks"
            ? Effect.context<R>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(dueWork, work.pipe(Effect.orDie, Effect.provideContext(context))),
                ),
              )
            : Effect.void,
      },
      decorateThreadManagement: (real) => ({
        ...real,
        getThreadRecords: (id, fields, filter) =>
          Deferred.succeed(lookupStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseLookup)),
            Effect.andThen(real.getThreadRecords(id, fields, filter)),
          ),
        sendToThread: (input) =>
          Ref.update(sends, (n) => n + 1).pipe(Effect.andThen(real.sendToThread(input))),
      }),
    });
    yield* Effect.gen(function* () {
      yield* seedThread(threadId, projectId);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:paused-during-lookup"),
        title: "Check progress",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* TestClock.adjust("61 seconds");
      const work = yield* Ref.get(dueWork);
      assert.isNotNull(work);
      yield* work!;
      yield* Deferred.await(lookupStarted);

      const paused = yield* service.setEnabled({ id: task.id, enabled: false });
      assert.isFalse(paused.task.enabled);
      assert.equal(paused.task.lastRunStatus, "never");

      yield* Deferred.succeed(releaseLookup, undefined);
      yield* Deferred.await(runTaskFinished);
      assert.equal(yield* Ref.get(sends), 0);
      const after = (yield* service.list()).tasks.find((candidate) => candidate.id === task.id);
      assert.isFalse(after?.enabled);
      assert.equal(after?.lastRunStatus, "never");
    }).pipe(Effect.provide(layer), Effect.withTracer(tracer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a worktree task in a plain folder that holds tracked repositories keeps its worktree",
  () =>
    Effect.gen(function* () {
      const launched = yield* Ref.make<Array<{ readonly type: string }>>([]);
      const sql = yield* SqlClient.SqlClient;
      const layer = makeScheduledTaskServiceLayer({
        sql,
        scheduler: { register: () => Effect.void },
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(true),
          resolveClientWorkspaceStrategy: (input) =>
            Effect.succeed(
              input.workspaceStrategy.type === "worktree"
                ? {
                    ...input.workspaceStrategy,
                    baseRef: input.workspaceStrategy.baseRef ?? "HEAD",
                  }
                : input.workspaceStrategy,
            ),
          launch: (input) =>
            Ref.update(launched, (all) => [...all, input.workspaceStrategy]).pipe(
              Effect.as(makeStubLaunchResult(ThreadId.make("thread:plain-folder"), input)),
            ),
        }),
        decorateManagedFolders: (real) => ({
          ...real,
          isScratchProject: () => Effect.succeed(false),
        }),
      });
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert({
          id: ScheduledTaskId.make("task:plain-folder"),
          title: "Nightly check",
          prompt: "Check the repositories.",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: ProjectId.make("project:plain-folder"),
          workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        assert.equal(task.workspaceStrategy.type, "worktree");
        yield* service.runNow({ id: task.id });
        assert.deepEqual(
          (yield* Ref.get(launched)).map((strategy) => strategy.type),
          ["worktree"],
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
