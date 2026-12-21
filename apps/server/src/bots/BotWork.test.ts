import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  BotError,
  BotId,
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type BotGrantMode,
  type BotProfile,
  type BotWork,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import migration from "../persistence/Migrations/134_BotWork.ts";
import actionMigration from "../persistence/Migrations/137_BotActionStore.ts";
import { queuedActionsMigration } from "../persistence/Migrations/158_BotWorkerQueue.ts";
import answerMigration from "../persistence/Migrations/138_BotWorkOwnerAnswers.ts";
import reservationMigration from "../persistence/Migrations/148_BotWorkerReservations.ts";
import operationsMigration from "../persistence/Migrations/152_BotOperations.ts";
import profileMigration from "../persistence/Migrations/132_BotProfiles.ts";
import scheduleMigration from "../persistence/Migrations/OrchestrationV2/ScheduledTasks.ts";
import threadModeMigration from "../persistence/Migrations/080_ScheduledTaskThreadMode.ts";
import bindingMigration from "../persistence/Migrations/135_BotSchedules.ts";
import resultMigration from "../persistence/Migrations/136_BotScheduleResults.ts";
import archiveMigration from "../persistence/Migrations/149_BotArchive.ts";
import workScheduleMigration from "../persistence/Migrations/153_BotWorkSchedules.ts";
import scheduleReviewsMigration from "../persistence/Migrations/154_BotScheduleReviews.ts";
import workerResultsMigration from "../persistence/Migrations/160_BotWorkerResults.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { botWorkerIds, makeBotWork } from "./BotWork.ts";
import {
  enqueueAcceptedWork,
  invalidateDisabledBotWorkSchedules,
  readFixedSlotEvent,
} from "./BotWorkSchedules.ts";
import { decideMissedRun, enqueueMissedRun, readMissedRuns } from "./BotScheduleReviews.ts";

const isBotError = Schema.is(BotError);

it.effect(
  "requires a project grant, isolates by default, and replays a persisted exact-run result",
  () =>
    Effect.gen(function* () {
      yield* migration;
      const botId = BotId.make("helper");
      const projectId = ProjectId.make("project");
      const bot: BotProfile = {
        id: botId,
        handle: "helper",
        displayName: "Helper",
        avatar: "",
        purpose: "",
        paused: false,
        modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
        runtimeMode: "full-access",
        homeThreadId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      let grant: BotGrantMode | null = null;
      let launched = 0;
      let selectedModel: BotProfile["modelSelection"] | undefined;
      let nonGit = false;
      let checkFails = false;
      let messageId = "";
      let completed = false;
      let stopped = false;
      let superseded = false;
      let followup = false;
      let earlierActive = false;
      let revokedWorkerActive = false;
      let revokedWorkerMissing = false;
      let receipt = true;
      let projectLive = true;
      let projectArchived = false;
      let reply = "finished";
      let deliveryAttempts = 0;
      const deliveries: Array<{ runId: RunId; result: string; commandId: CommandId }> = [];
      const answers: Array<{
        commandId: CommandId;
        answer: string;
        question: string | null;
        work: BotWork;
      }> = [];
      const acceptedAnswers = new Set<CommandId>();
      let answerFail = true;
      let active = true;
      const runId = RunId.make("run");
      const layer = Layer.mergeAll(
        Layer.mock(ThreadLaunch.ThreadLaunchService)({
          resolveClientWorkspaceStrategy: ({ workspaceStrategy }) =>
            Effect.succeed(
              nonGit || workspaceStrategy.type !== "worktree"
                ? { type: "root" as const }
                : { ...workspaceStrategy, baseRef: workspaceStrategy.baseRef ?? "HEAD" },
            ),
          checkWorktreeBase: () =>
            checkFails
              ? Effect.fail(
                  new ThreadLaunch.ThreadLaunchNotRepositoryError({
                    projectId,
                    projectTitle: "Project",
                    workspaceRoot: "/project",
                  }),
                )
              : Effect.void,
          launch: (input) =>
            Effect.sync(() => {
              launched++;
              selectedModel = input.modelSelection;
              expect(input.workspaceStrategy.type).toBe(nonGit ? "existing_worktree" : "worktree");
              messageId = input.initialMessage?.messageId ?? "";
              return {} as ThreadLaunch.ThreadLaunchResult;
            }),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(null),
          hasReceipt: () => Effect.succeed(launched > 0 && receipt),
          getThreadRecords: (_threadId, fields) =>
            revokedWorkerMissing && _threadId === "revoked-review-thread"
              ? Effect.fail(
                  new Orchestrator.OrchestratorProjectionError({
                    threadId: _threadId,
                    cause: new ProjectionStore.ProjectionStoreThreadNotFoundError({
                      threadId: _threadId,
                    }),
                  }),
                )
              : Effect.succeed(
                  (_threadId === "revoked-review-thread" && fields.some((field) => field === "runs")
                    ? {
                        runs: [
                          {
                            id: RunId.make("revoked-review-run"),
                            ordinal: 1,
                            requestedAt: DateTime.makeUnsafe("2025-01-01T00:00:00.000Z"),
                            userMessageId: MessageId.make("revoked-review-message"),
                            status: revokedWorkerActive ? "running" : "completed",
                          },
                        ],
                      }
                    : fields.some((field) => field === "runs")
                      ? {
                          runs: messageId
                            ? [
                                {
                                  id: runId,
                                  ordinal: 1,
                                  requestedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
                                  userMessageId: messageId,
                                  status: stopped
                                    ? "cancelled"
                                    : completed
                                      ? "completed"
                                      : "running",
                                  activeAttemptId: "attempt",
                                  providerThreadId: "provider-thread",
                                },
                                ...(superseded
                                  ? [
                                      {
                                        id: RunId.make("newer"),
                                        userMessageId: MessageId.make(
                                          followup ? "followup-message" : "newer-message",
                                        ),
                                        ordinal: 2,
                                        requestedAt: DateTime.makeUnsafe(
                                          "2026-01-02T00:00:00.000Z",
                                        ),
                                        status: followup ? "completed" : "running",
                                        activeAttemptId: "attempt",
                                        providerThreadId: "provider-thread",
                                      },
                                    ]
                                  : []),
                                ...(earlierActive
                                  ? [
                                      {
                                        id: RunId.make("earlier"),
                                        userMessageId: MessageId.make("earlier-message"),
                                        ordinal: 0,
                                        requestedAt: DateTime.makeUnsafe(
                                          "2025-01-01T00:00:00.000Z",
                                        ),
                                        status: "running",
                                      },
                                    ]
                                  : []),
                              ]
                            : [],
                        }
                      : {
                          messages: [],
                          providerTurns: [
                            {
                              id: "provider-turn",
                              status: "completed",
                              runAttemptId: "attempt",
                              providerThreadId: "provider-thread",
                              resultMessageId: "result-message",
                            },
                          ],
                          turnItems: [
                            {
                              type: "assistant_message",
                              runId: followup ? RunId.make("newer") : runId,
                              phase: "final_answer",
                              status: "completed",
                              ordinal: 1,
                              streaming: false,
                              text: reply,
                              messageId: "result-message",
                              providerTurnId: "provider-turn",
                            },
                          ],
                        }) as never,
                ),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/unused",
          isScratchProject: () => Effect.succeed(false),
          folderForBotWorker: ({ threadId }) => Effect.succeed(`/workers/${threadId}`),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeed(
              projectLive
                ? Option.some({
                    deletedAt: null,
                    archivedAt: projectArchived ? "2026-01-01T00:00:00.000Z" : null,
                  } as never)
                : Option.none(),
            ),
        }),
        Layer.mock(WorkspacePaths.WorkspacePaths)({}),
        NodeCrypto.layerDigest,
        NodeSqliteClient.layer({ filename: ":memory:" }),
      );
      const exercise = Effect.gen(function* () {
        yield* migration;
        yield* answerMigration;
        yield* reservationMigration;
        yield* actionMigration;
        yield* queuedActionsMigration;
        const db = yield* SqlClient.SqlClient;
        yield* profileMigration;
        yield* scheduleMigration;
        yield* threadModeMigration;
        yield* bindingMigration;
        yield* resultMigration;
        yield* archiveMigration;
        yield* operationsMigration;
        yield* db`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, archived_at TEXT, deleted_at TEXT)`;
        yield* db`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, archived_at TEXT, deleted_at TEXT)`;
        yield* workScheduleMigration;
        yield* scheduleReviewsMigration;
        yield* db`CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, status TEXT, payload_json TEXT)`;
        yield* workerResultsMigration;
        yield* db`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at)
          VALUES (${botId}, 'bot-create', 'helper', 'Helper', '', '', '{}', 'full-access', '2026')`;
        const homeId = ProjectId.make(`bot-home:${botId}`);
        const homeThread = ThreadId.make("home-thread");
        yield* db`INSERT INTO projection_projects VALUES (${homeId}, NULL, NULL)`;
        yield* db`INSERT INTO bot_chats (thread_id, command_id, bot_id, kind, created_at) VALUES (${homeThread}, 'home-chat', ${botId}, 'home', '2026')`;
        yield* db`INSERT INTO orchestration_v2_projection_threads VALUES (${homeThread}, ${homeId}, NULL, NULL)`;
        const now = yield* Clock.currentTimeMillis;
        const slot = DateTime.formatIso(DateTime.makeUnsafe(now - 60_000));
        const current = DateTime.formatIso(DateTime.makeUnsafe(now));
        const task = {
          id: ScheduledTaskId.make("missed"),
          title: "Missed",
          prompt: "prompt",
          enabled: true,
          schedule: { type: "fixed_time" as const, timeOfDay: "09:00" },
          sendMode: "queue" as const,
          projectId: homeId,
          threadId: null,
          workspaceStrategy: { type: "root" as const },
          modelSelection: bot.modelSelection,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          createdBy: "user" as const,
          creationSource: "server" as const,
          createdAt: current,
          updatedAt: current,
          nextRunAt: slot,
          lastRunAt: null,
          lastRunStatus: "never" as const,
          lastRunError: null,
          runCount: 0,
          botSchedule: {
            botId,
            target: { type: "thread" as const, threadId: homeThread },
            missedRunPolicy: "ask" as const,
          },
        };
        yield* db`INSERT INTO scheduled_tasks (task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode, created_by, creation_source, created_at, updated_at, next_run_at, last_run_status, run_count)
          VALUES (${task.id}, ${task.title}, ${task.prompt}, 1, ${JSON.stringify(task.schedule)}, ${homeId}, '{}', '{}', 'full-access', 'default', 'user', 'server', ${current}, ${current}, ${slot}, 'idle', 0)`;
        yield* db`INSERT INTO bot_schedule_bindings (task_id, bot_id, target_type, target_thread_id, missed_run_policy) VALUES (${task.id}, ${botId}, 'thread', ${homeThread}, 'ask')`;
        yield* db`WITH RECURSIVE n(x) AS (VALUES (1) UNION ALL SELECT x + 1 FROM n WHERE x < 1000)
          INSERT INTO bot_work_schedule_events (task_id, bot_id, project_id, thread_id, slot_at, expires_at, state)
          SELECT ${task.id}, ${botId}, ${homeId}, ${homeThread}, 'expired-' || x, 0, 'waiting_owner' FROM n`;
        const next = DateTime.formatIso(DateTime.makeUnsafe(now + 60_000));
        expect(yield* enqueueMissedRun(task, slot, next, current)).toBe(true);
        expect(yield* enqueueMissedRun(task, slot, next, current)).toBe(false);
        yield* db`DELETE FROM bot_work_schedule_events WHERE slot_at LIKE 'expired-%'`;
        const [review] = yield* readMissedRuns();
        if (!review || review.type !== "missed_run") return yield* Effect.die("Missing review");
        expect(review.slotAt).toBe(slot);
        const decision = {
          receipt: review.receipt,
          botId,
          sourceThreadId: homeThread,
          decision: "run_missed" as const,
        };
        expect(
          (yield* decideMissedRun({ ...decision, sourceThreadId: ThreadId.make("other") }).pipe(
            Effect.result,
          ))._tag,
        ).toBe("Failure");
        expect(yield* decideMissedRun(decision)).toEqual({ status: "queued", botId });
        expect(yield* decideMissedRun(decision)).toEqual({ status: "queued", botId });
        expect(
          (yield* decideMissedRun({ ...decision, decision: "skip_missed" }).pipe(Effect.result))
            ._tag,
        ).toBe("Failure");
        const [fixedEvent] = yield* db<{
          id: number;
        }>`SELECT id FROM bot_work_schedule_events WHERE task_id = ${task.id}`;
        if (!fixedEvent) return yield* Effect.die("Missing fixed event");
        const fixedMessage = `scheduled-task-message:${task.id}:fixed-slot:${fixedEvent.id}`;
        yield* db`UPDATE bot_work_schedule_events SET state = 'running', started_at = ${current}, expires_at = 0 WHERE id = ${fixedEvent.id}`;
        yield* db`UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = ${current} WHERE task_id = ${task.id}`;
        expect(yield* readFixedSlotEvent(db, task.id, fixedMessage, homeThread)).toEqual({
          state: "running",
          result_thread_id: null,
        });
        expect(yield* readFixedSlotEvent(db, task.id, `${fixedMessage}x`, homeThread)).toBeNull();
        yield* db`UPDATE orchestration_v2_projection_threads SET archived_at = '2026' WHERE thread_id = ${homeThread}`;
        expect(
          yield* db`SELECT state, invalidated FROM bot_work_schedule_events WHERE task_id = ${task.id}`,
        ).toEqual([{ state: "failed", invalidated: 1 }]);
        expect(
          yield* db`SELECT last_run_status, last_run_error, next_run_at FROM scheduled_tasks WHERE task_id = ${task.id}`,
        ).toEqual([
          {
            last_run_status: "failed",
            last_run_error: "Work event was invalidated.",
            next_run_at: next,
          },
        ]);
        expect(yield* readFixedSlotEvent(db, task.id, fixedMessage, homeThread)).toBeNull();
        yield* db`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = ${homeThread}`;
        yield* db`UPDATE bot_work_schedule_events SET state = 'running', invalidated = 0 WHERE id = ${fixedEvent.id}`;
        yield* db`UPDATE scheduled_tasks SET last_run_status = 'running', last_run_at = ${next}, last_run_error = NULL WHERE task_id = ${task.id}`;
        yield* db`UPDATE orchestration_v2_projection_threads SET archived_at = '2026' WHERE thread_id = ${homeThread}`;
        expect(
          yield* db`SELECT last_run_status, last_run_error, next_run_at FROM scheduled_tasks WHERE task_id = ${task.id}`,
        ).toEqual([{ last_run_status: "running", last_run_error: null, next_run_at: next }]);
        yield* db`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = ${homeThread}`;
        yield* db`DELETE FROM scheduled_tasks WHERE task_id = ${task.id}`;
        yield* db`INSERT INTO scheduled_tasks (task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode, created_by, creation_source, created_at, updated_at, last_run_status, run_count)
          VALUES ('event', 'Event', 'prompt', 1, '{"type":"work_accepted"}', 'home', '{}', '{}', 'full-access', 'default', 'user', 'server', '2026', '2026', 'idle', 0)`;
        yield* db`INSERT INTO bot_schedule_bindings (task_id, bot_id, target_type, target_thread_id, result_thread_id) VALUES ('event', ${botId}, 'thread', 'target', 'result')`;
        const admission = yield* Semaphore.make(1);
        let admissionCalls = 0;
        const withAdmission: typeof admission.withPermit = (effect) => {
          admissionCalls++;
          return admission.withPermit(effect);
        };
        const dependencies = {
          requireEnabled: Effect.void,
          requireActive: () =>
            active
              ? Effect.succeed(bot)
              : Effect.fail(new BotError({ reason: "forbidden", detail: "Paused" })),
          getGrant: () => Effect.sync(() => grant),
          withAdmission,
          enqueueAcceptedWork: (value: BotWork) =>
            enqueueAcceptedWork(value).pipe(
              Effect.provideService(SqlClient.SqlClient, db),
              Effect.mapError((error) =>
                isBotError(error)
                  ? error
                  : new BotError({ reason: "unavailable", detail: "Storage failed." }),
              ),
            ),
          deliverOwnerAnswer: (input: {
            commandId: CommandId;
            answer: string;
            question: string | null;
            work: BotWork;
          }) =>
            Effect.sync(() => {
              answers.push(input);
              acceptedAnswers.add(input.commandId);
              return answerFail ? { ok: false as const, reason: "offline" } : { ok: true as const };
            }),
          deliverResult: (input: { runId: RunId; result: string; commandId: CommandId }) =>
            Effect.sync(() => {
              deliveryAttempts++;
              deliveries.push(input);
              return deliveryAttempts === 1 || deliveryAttempts === 3
                ? { ok: false as const, reason: "offline" }
                : { ok: true as const };
            }),
        };
        const service = yield* makeBotWork(dependencies);
        const createInput = {
          commandId: CommandId.make("create"),
          botId,
          projectId,
          title: "Task",
          acceptance: "Tests pass",
          source: { kind: "thread" as const, threadId: ThreadId.make("source") },
        };
        const work = yield* withAdmission(service.createLocked(createInput));
        yield* db`INSERT INTO bot_action_store (receipt, thread_id, provider_session_id, request_sha256, request, created_at, run_id, queued_work_id) VALUES ('queued-one', 'source', 'session', 'hash', '{}', 1, 'run', ${work.id}), ('queued-two', 'source', 'session', 'hash', '{}', 1, 'run', ${work.id})`;
        expect((yield* service.list(botId))[0]?.queuedWorkers).toBe(2);
        expect((yield* service.get(work.id)).work.queuedWorkers).toBe(2);
        expect(
          yield* service
            .update(
              {
                commandId: CommandId.make("queued-done"),
                workId: work.id,
                status: "done",
                waitingReason: null,
                comment: "",
              },
              true,
            )
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "conflict" });
        grant = "worktree";
        expect(
          yield* service
            .dispatch({ workId: work.id, commandId: CommandId.make("queued-manual"), text: "Run" })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "conflict" });
        grant = null;
        yield* db`UPDATE bot_action_store SET completed_at = 2 WHERE queued_work_id = ${work.id}`;
        expect((yield* service.list(botId))[0]?.queuedWorkers).toBeUndefined();
        admissionCalls = 1;
        expect(admissionCalls).toBe(1);
        expect(yield* service.create(createInput)).toEqual(work);
        expect(admissionCalls).toBe(2);
        const updateInput = {
          commandId: CommandId.make("update"),
          workId: work.id,
          status: "open" as const,
          waitingReason: null,
          comment: "Checked",
        };
        expect(yield* withAdmission(service.updateLocked(updateInput))).toEqual(work);
        expect(admissionCalls).toBe(3);
        expect(yield* service.update(updateInput, false)).toEqual(work);
        expect(admissionCalls).toBe(4);
        expect((yield* withAdmission(service.get(work.id))).work).toEqual(work);
        expect(admissionCalls).toBe(5);
        const modelSelection = { instanceId: ProviderInstanceId.make("chosen"), model: "chosen" };
        const input = {
          workId: work.id,
          commandId: CommandId.make("dispatch"),
          text: "Implement",
          modelSelection,
        };
        expect((yield* service.dispatch(input).pipe(Effect.result))._tag).toBe("Failure");
        grant = "worktree";
        expect(
          (yield* service.dispatch({ ...input, mode: "direct" }).pipe(Effect.result))._tag,
        ).toBe("Failure");
        checkFails = true;
        expect((yield* service.dispatch(input).pipe(Effect.result))._tag).toBe("Failure");
        expect(launched).toBe(0);
        checkFails = false;
        expect(
          yield* service
            .dispatch({ ...input, expectedRuntimeMode: "approval-required" })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "conflict" });
        expect(launched).toBe(0);
        const beforeDispatch = admissionCalls;
        expect((yield* withAdmission(service.dispatchLocked(input)).pipe(Effect.result))._tag).toBe(
          "Failure",
        );
        const dispatched = yield* service.dispatch(input);
        expect(selectedModel).toEqual(modelSelection);
        expect(admissionCalls).toBe(beforeDispatch + 2);
        grant = null;
        expect((yield* service.dispatch(input).pipe(Effect.result))._tag).toBe("Failure");
        grant = "worktree";
        expect(yield* service.dispatch(input)).toEqual(dispatched);
        expect(admissionCalls).toBe(beforeDispatch + 4);
        expect(launched).toBe(1);
        completed = true;
        yield* service.reconcile();
        let detail = yield* service.get(work.id);
        expect(detail.work.status).toBe("open");
        expect(detail.events.map((event) => event.text)).toEqual(["Checked", "finished"]);
        expect(detail.workers[0]?.deliveryError).toBe("offline");
        expect(detail.review?.result).toBe("finished");
        const acceptInput = {
          commandId: CommandId.make("accept"),
          workId: work.id,
          proof: detail.review!.proof,
          comment: "Approved",
        };
        yield* db`UPDATE bot_action_store SET completed_at = NULL WHERE receipt = 'queued-one'`;
        expect((yield* service.get(work.id)).review).toBeUndefined();
        expect(yield* service.accept(acceptInput).pipe(Effect.flip)).toMatchObject({
          reason: "conflict",
        });
        expect(yield* service.dispatch(input)).toEqual(dispatched);
        yield* db`UPDATE bot_action_store SET completed_at = 2 WHERE receipt = 'queued-one'`;
        expect((yield* service.get(work.id)).review?.result).toBe("finished");
        expect(
          yield* db`SELECT json_extract(data, '$.queuedWorkers') AS queued FROM bot_work WHERE id = ${work.id}`,
        ).toEqual([{ queued: null }]);
        reply = " ";
        expect((yield* service.get(work.id)).review).toBeUndefined();
        expect((yield* service.accept(acceptInput).pipe(Effect.result))._tag).toBe("Failure");
        reply = "finished";
        earlierActive = true;
        expect((yield* service.get(work.id)).review).toBeUndefined();
        earlierActive = false;
        superseded = true;
        expect((yield* service.get(work.id)).review).toBeUndefined();
        expect((yield* service.accept(acceptInput).pipe(Effect.result))._tag).toBe("Failure");
        superseded = false;
        yield* db`INSERT INTO bot_worker_instructions (command_id, work_id, thread_id, message_id, text, state) VALUES ('followup', ${work.id}, ${dispatched.threadId}, 'followup-message', 'Continue', 'pending')`;
        expect((yield* service.get(work.id)).review).toBeUndefined();
        superseded = true;
        followup = true;
        expect((yield* service.get(work.id)).review?.proof.runId).toBe("newer");
        yield* db`INSERT INTO bot_work_workers (command_id, work_id, thread_id, message_id, run_id, state, request, invalidated) VALUES ('revoked-review', ${work.id}, 'revoked-review-thread', 'revoked-review-message', 'revoked-review-run', 'pending', '{}', 1)`;
        let invalidatedDetail = yield* service.get(work.id);
        expect(
          invalidatedDetail.workers.find((entry) => entry.threadId === "revoked-review-thread"),
        ).toMatchObject({ state: "pending", resultInvalidated: true });
        expect(invalidatedDetail.review?.proof.runId).toBe("newer");
        revokedWorkerActive = true;
        invalidatedDetail = yield* service.get(work.id);
        expect(invalidatedDetail.review).toBeUndefined();
        revokedWorkerActive = false;
        revokedWorkerMissing = true;
        yield* db`UPDATE bot_work_workers SET run_id = NULL WHERE command_id = 'revoked-review'`;
        // The launch has a receipt in this fixture, so an uncertain missing projection remains unsafe.
        expect((yield* service.get(work.id).pipe(Effect.result))._tag).toBe("Failure");
        receipt = false;
        expect((yield* service.get(work.id)).review?.proof.runId).toBe("newer");
        receipt = true;
        revokedWorkerMissing = false;
        yield* db`DELETE FROM bot_work_workers WHERE command_id = 'revoked-review'`;
        yield* db`UPDATE bot_work_workers SET invalidated = 1 WHERE command_id = ${input.commandId}`;
        expect((yield* service.get(work.id)).review?.proof.runId).toBe("newer");
        yield* db`UPDATE bot_work_workers SET invalidated = 0 WHERE command_id = ${input.commandId}`;
        reply = "follow-up result";
        yield* service.reconcile();
        const followed = yield* service.get(work.id);
        expect(followed.workers[0]).toMatchObject({
          messageId: "followup-message",
          runId: "newer",
          result: "follow-up result",
        });
        expect(followed.events.at(-1)?.text).toBe("follow-up result");
        expect(
          yield* db`SELECT message_id, run_id, state, result FROM bot_worker_current WHERE thread_id = ${dispatched.threadId}`,
        ).toEqual([
          {
            message_id: "followup-message",
            run_id: "newer",
            state: "completed",
            result: "follow-up result",
          },
        ]);
        yield* db`UPDATE bot_worker_instructions SET invalidated = 1 WHERE command_id = 'followup'`;
        const invalidatedFollowup = yield* service.get(work.id);
        expect(invalidatedFollowup.review).toBeUndefined();
        expect(invalidatedFollowup.workers[0]).toMatchObject({
          resultInvalidated: true,
          state: "completed",
        });
        yield* db`UPDATE bot_worker_instructions SET invalidated = 0 WHERE command_id = 'followup'`;
        expect((yield* service.get(work.id)).review?.proof.runId).toBe("newer");
        const resumedFollowup = yield* makeBotWork(dependencies);
        yield* resumedFollowup.reconcile();
        yield* resumedFollowup.reconcile();
        expect(deliveries.slice(-2)).toMatchObject([
          { runId: "newer", result: "follow-up result" },
          { runId: "newer", result: "follow-up result" },
        ]);
        expect(deliveries.at(-1)?.commandId).toBe(deliveries.at(-2)?.commandId);
        reply = "finished";
        yield* db`INSERT INTO bot_worker_instructions (command_id, work_id, thread_id, message_id, text) VALUES ('missing', ${work.id}, ${dispatched.threadId}, 'missing-message', 'Continue')`;
        expect((yield* service.get(work.id)).review).toBeUndefined();
        yield* db`DELETE FROM bot_worker_instructions WHERE command_id = 'missing'`;
        expect((yield* service.accept(acceptInput).pipe(Effect.result))._tag).toBe("Failure");
        yield* db`DELETE FROM bot_worker_instructions WHERE command_id = 'followup'`;
        followup = false;
        superseded = false;
        projectLive = false;
        expect((yield* service.accept(acceptInput).pipe(Effect.result))._tag).toBe("Failure");
        projectLive = true;
        projectArchived = true;
        expect((yield* service.accept(acceptInput).pipe(Effect.result))._tag).toBe("Failure");
        projectArchived = false;
        yield* db`INSERT INTO bot_work_workers (command_id, work_id, thread_id, message_id, state, request) VALUES ('failed-later', ${work.id}, 'failed-thread', 'failed-message', 'failed', '{}')`;
        expect((yield* service.get(work.id)).review).toBeUndefined();
        yield* db`DELETE FROM bot_work_workers WHERE command_id = 'failed-later'`;
        expect(
          (yield* service
            .update({ ...updateInput, commandId: CommandId.make("bypass"), status: "done" }, true)
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        expect(
          (yield* withAdmission(
            service.updateLocked({
              ...updateInput,
              commandId: CommandId.make("bot-bypass"),
              status: "done",
            }),
          ).pipe(Effect.result))._tag,
        ).toBe("Failure");
        grant = null;
        expect((yield* service.accept(acceptInput).pipe(Effect.result))._tag).toBe("Failure");
        grant = "worktree";
        yield* db`CREATE TRIGGER reject_bot_schedule_event BEFORE INSERT ON bot_work_schedule_events BEGIN SELECT RAISE(ABORT, 'injected failure'); END`;
        expect((yield* service.accept(acceptInput).pipe(Effect.result))._tag).toBe("Failure");
        expect((yield* service.get(work.id)).work.status).toBe("open");
        expect(yield* db`SELECT command_id FROM bot_work_acceptances`).toHaveLength(0);
        yield* db`DROP TRIGGER reject_bot_schedule_event`;
        yield* db`WITH RECURSIVE n(x) AS (VALUES (1) UNION ALL SELECT x + 1 FROM n WHERE x < 1000)
          INSERT INTO bot_work_schedule_events (task_id, bot_id, work_id, project_id, proof_run_id, proof_revision, thread_id, state)
          SELECT 'event', ${botId}, 'queued-' || x, ${projectId}, 'run', 'revision', 'target', 'pending' FROM n`;
        expect(yield* service.accept(acceptInput).pipe(Effect.flip)).toMatchObject({
          reason: "conflict",
        });
        expect((yield* service.get(work.id)).work.status).toBe("open");
        yield* db`DELETE FROM bot_work_schedule_events WHERE work_id LIKE 'queued-%'`;
        yield* db`WITH RECURSIVE n(x) AS (VALUES (1) UNION ALL SELECT x + 1 FROM n WHERE x < 32)
          INSERT INTO scheduled_tasks (task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode, created_by, creation_source, created_at, updated_at, last_run_status, run_count)
          SELECT 'extra-' || x, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode, created_by, creation_source, created_at, updated_at, last_run_status, run_count FROM scheduled_tasks, n WHERE task_id = 'event'`;
        yield* db`INSERT INTO bot_schedule_bindings (task_id, bot_id, target_type, target_thread_id)
          SELECT task_id, ${botId}, 'thread', 'target' FROM scheduled_tasks WHERE task_id LIKE 'extra-%'`;
        expect(yield* service.accept(acceptInput).pipe(Effect.flip)).toMatchObject({
          reason: "conflict",
        });
        expect((yield* service.get(work.id)).work.status).toBe("open");
        yield* db`DELETE FROM bot_schedule_bindings WHERE task_id LIKE 'extra-%'`;
        yield* db`DELETE FROM scheduled_tasks WHERE task_id LIKE 'extra-%'`;
        yield* db`WITH RECURSIVE n(x) AS (VALUES (1) UNION ALL SELECT x + 1 FROM n WHERE x < 1000)
          INSERT INTO bot_work_schedule_events (task_id, bot_id, project_id, thread_id, slot_at, expires_at, state)
          SELECT 'event', ${botId}, ${homeId}, ${homeThread}, 'expired-' || x, 0, 'waiting_owner' FROM n`;
        const accepted = yield* service.accept(acceptInput);
        yield* db`DELETE FROM bot_work_schedule_events WHERE slot_at LIKE 'expired-%'`;
        expect(accepted.accepted).toEqual(acceptInput.proof);
        expect(
          yield* db`SELECT bot_id, work_id, project_id, proof_run_id, proof_revision, thread_id, result_thread_id, state FROM bot_work_schedule_events`,
        ).toEqual([
          {
            bot_id: botId,
            work_id: work.id,
            project_id: projectId,
            proof_run_id: acceptInput.proof.runId,
            proof_revision: acceptInput.proof.revision,
            thread_id: "target",
            result_thread_id: "result",
            state: "pending",
          },
        ]);
        expect((yield* service.get(work.id)).review).toBeUndefined();
        expect(
          (yield* withAdmission(
            service.updateLocked({ ...updateInput, commandId: CommandId.make("bot-reopen") }),
          ).pipe(Effect.result))._tag,
        ).toBe("Failure");
        expect(
          (yield* service
            .update({ ...updateInput, commandId: CommandId.make("limited-reopen") }, false)
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        expect((yield* service.get(work.id)).work.accepted).toEqual(acceptInput.proof);
        expect(yield* service.accept(acceptInput)).toEqual(accepted);
        expect(yield* db`SELECT id FROM bot_work_schedule_events`).toHaveLength(1);
        yield* db`INSERT INTO bot_work_schedule_events (task_id, bot_id, work_id, project_id, proof_run_id, proof_revision, thread_id, state)
          SELECT e.task_id, e.bot_id, e.work_id, e.project_id, e.proof_run_id, 'trigger-test-' || s.state, e.thread_id, s.state
          FROM bot_work_schedule_events e, (SELECT 'pending' AS state UNION ALL SELECT 'running' UNION ALL SELECT 'completed' UNION ALL SELECT 'failed') s`;
        yield* db`INSERT INTO bot_project_grants (bot_id, project_id, mode) VALUES (${botId}, ${projectId}, 'worktree')`;
        yield* db`INSERT INTO projection_projects (project_id) VALUES (${projectId})`;
        const invalidateCases = [
          () => db`UPDATE scheduled_tasks SET thread_mode = 'continue' WHERE task_id = 'event'`,
          () =>
            db`UPDATE bot_schedule_bindings SET target_thread_id = 'changed' WHERE task_id = 'event'`,
          () => db`DELETE FROM bot_schedule_bindings WHERE task_id = 'event'`,
          () => db`UPDATE bot_profiles SET paused = 1 WHERE id = ${botId}`,
          () =>
            db`UPDATE bot_project_grants SET mode = 'direct' WHERE bot_id = ${botId} AND project_id = ${projectId}`,
          () =>
            db`DELETE FROM bot_project_grants WHERE bot_id = ${botId} AND project_id = ${projectId}`,
          () => db`UPDATE bot_work SET data = data || ' ' WHERE id = ${work.id}`,
          () =>
            db`UPDATE projection_projects SET archived_at = '2026' WHERE project_id = ${projectId}`,
        ];
        for (const invalidate of invalidateCases) {
          yield* db`UPDATE bot_work_schedule_events SET state = substr(proof_revision, 14), invalidated = 0 WHERE proof_revision LIKE 'trigger-test-%'`;
          yield* invalidate();
          expect(
            yield* db`SELECT state, invalidated FROM bot_work_schedule_events WHERE proof_revision LIKE 'trigger-test-%' ORDER BY proof_revision`,
          ).toEqual([
            { state: "completed", invalidated: 1 },
            { state: "failed", invalidated: 0 },
            { state: "failed", invalidated: 1 },
            { state: "failed", invalidated: 1 },
          ]);
        }
        yield* db`CREATE TEMP TABLE invalidation_writes (event_id INTEGER)`;
        yield* db`CREATE TEMP TRIGGER count_invalidation_writes AFTER UPDATE ON bot_work_schedule_events
          BEGIN INSERT INTO invalidation_writes VALUES (NEW.id); END`;
        yield* db`UPDATE projection_projects SET archived_at = '2026' WHERE project_id = ${projectId}`;
        expect(yield* db`SELECT * FROM invalidation_writes`).toEqual([]);
        yield* db`DELETE FROM bot_work_schedule_events WHERE proof_revision LIKE 'trigger-test-%'`;
        yield* db`UPDATE bot_work_schedule_events SET state = 'pending', invalidated = 0`;
        yield* db`INSERT INTO bot_schedule_bindings (task_id, bot_id, target_type, target_thread_id, result_thread_id) VALUES ('event', ${botId}, 'thread', 'target', 'result')`;
        yield* db`UPDATE bot_profiles SET paused = 0 WHERE id = ${botId}`;
        yield* db`UPDATE projection_projects SET archived_at = NULL WHERE project_id = ${projectId}`;
        yield* db`UPDATE scheduled_tasks SET last_run_status = 'running', updated_at = 'later' WHERE task_id = 'event'`;
        yield* db`UPDATE scheduled_tasks SET thread_mode = thread_mode WHERE task_id = 'event'`;
        yield* db`UPDATE bot_schedule_bindings SET target_thread_id = target_thread_id WHERE task_id = 'event'`;
        expect(yield* db`SELECT state, invalidated FROM bot_work_schedule_events`).toEqual([
          { state: "pending", invalidated: 0 },
        ]);
        yield* db`UPDATE scheduled_tasks SET prompt = 'changed' WHERE task_id = 'event'`;
        expect(yield* db`SELECT state FROM bot_work_schedule_events`).toEqual([
          { state: "failed" },
        ]);
        yield* db`UPDATE bot_work_schedule_events SET state = 'pending', invalidated = 0`;
        yield* db`UPDATE bot_schedule_bindings SET target_thread_id = 'other' WHERE task_id = 'event'`;
        expect(yield* db`SELECT state FROM bot_work_schedule_events`).toEqual([
          { state: "failed" },
        ]);
        yield* db`UPDATE bot_work_schedule_events SET state = 'running', invalidated = 0`;
        yield* db`UPDATE bot_profiles SET paused = 1 WHERE id = ${botId}`;
        expect(yield* db`SELECT state FROM bot_work_schedule_events`).toEqual([
          { state: "failed" },
        ]);
        yield* db`INSERT INTO bot_project_grants (bot_id, project_id, mode) VALUES (${botId}, ${projectId}, 'worktree')`;
        yield* db`UPDATE bot_work_schedule_events SET state = 'pending', invalidated = 0`;
        yield* db`DELETE FROM bot_project_grants WHERE bot_id = ${botId} AND project_id = ${projectId}`;
        expect(yield* db`SELECT state FROM bot_work_schedule_events`).toEqual([
          { state: "failed" },
        ]);
        yield* db`UPDATE bot_work_schedule_events SET state = 'pending', invalidated = 0`;
        yield* db`UPDATE projection_projects SET archived_at = '2026' WHERE project_id = ${projectId}`;
        expect(yield* db`SELECT state FROM bot_work_schedule_events`).toEqual([
          { state: "failed" },
        ]);
        yield* db`UPDATE bot_work_schedule_events SET state = 'running', invalidated = 0`;
        yield* invalidateDisabledBotWorkSchedules().pipe(
          Effect.provideService(SqlClient.SqlClient, db),
        );
        expect(yield* db`SELECT state FROM bot_work_schedule_events`).toEqual([
          { state: "failed" },
        ]);
        yield* enqueueAcceptedWork(accepted).pipe(Effect.provideService(SqlClient.SqlClient, db));
        expect(yield* db`SELECT state FROM bot_work_schedule_events`).toEqual([
          { state: "failed" },
        ]);
        yield* db`UPDATE bot_work_schedule_events SET state = 'pending', invalidated = 0`;
        expect(
          (yield* service.accept({ ...acceptInput, comment: "changed" }).pipe(Effect.result))._tag,
        ).toBe("Failure");
        expect(
          (yield* service
            .dispatch({ ...input, commandId: CommandId.make("closed") })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        expect(yield* service.dispatch(input)).toEqual(dispatched);
        expect(
          (yield* service.update({ ...updateInput, commandId: CommandId.make("reopen") }, true))
            .accepted,
        ).toBeUndefined();
        expect(yield* db`SELECT state FROM bot_work_schedule_events`).toEqual([
          { state: "failed" },
        ]);
        yield* service.reconcile();
        yield* service.reconcile();
        detail = yield* service.get(work.id);
        expect(detail.workers[0]?.deliveryError).toBeNull();
        expect(deliveryAttempts).toBe(4);
        expect(launched).toBe(1);

        yield* db`INSERT INTO bot_project_grants (bot_id, project_id, mode) VALUES (${botId}, ${projectId}, 'direct') ON CONFLICT(bot_id, project_id) DO UPDATE SET mode = 'direct'`;
        const revokedRequest = JSON.stringify({
          workId: work.id,
          commandId: "revoked",
          text: "Run",
          mode: "direct",
        });
        yield* db`INSERT INTO bot_work_workers (command_id, work_id, thread_id, message_id, run_id, state, result, request) VALUES ('revoked', ${work.id}, 'revoked-thread', 'revoked-message', 'revoked-run', 'completed', 'secret', ${revokedRequest})`;
        grant = "worktree";
        yield* service.reconcile();
        expect(deliveryAttempts).toBe(4);
        yield* db`UPDATE bot_project_grants SET mode = 'worktree' WHERE bot_id = ${botId} AND project_id = ${projectId}`;
        yield* db`UPDATE bot_project_grants SET mode = 'direct' WHERE bot_id = ${botId} AND project_id = ${projectId}`;
        grant = "direct";
        yield* service.reconcile();
        expect(deliveryAttempts).toBe(4);
        expect(
          yield* db`SELECT invalidated FROM bot_work_workers WHERE command_id = 'revoked'`,
        ).toEqual([{ invalidated: 1 }]);
        yield* db`DELETE FROM bot_work_workers WHERE command_id = 'revoked'`;
        yield* db`INSERT INTO bot_work_workers (command_id, work_id, thread_id, message_id, state, request) VALUES ('revoked-active', ${work.id}, 'active-thread', 'active-message', 'pending', ${revokedRequest})`;
        yield* db`INSERT INTO bot_worker_instructions (command_id, work_id, thread_id, message_id, text, state) VALUES ('revoked-instruction', ${work.id}, 'active-thread', 'active-followup', 'Continue', 'pending')`;
        yield* db`DELETE FROM bot_project_grants WHERE bot_id = ${botId} AND project_id = ${projectId}`;
        yield* db`INSERT INTO bot_project_grants (bot_id, project_id, mode) VALUES (${botId}, ${projectId}, 'direct')`;
        yield* service.reconcile();
        expect(deliveryAttempts).toBe(4);
        expect(
          yield* db`SELECT invalidated FROM bot_worker_instructions WHERE command_id = 'revoked-instruction'`,
        ).toEqual([{ invalidated: 1 }]);
        yield* db`INSERT INTO bot_worker_instructions (command_id, work_id, thread_id, message_id, text, state, run_id, result) VALUES ('new-authorization', ${work.id}, 'active-thread', 'new-message', 'Continue', 'completed', 'new-run', 'newly authorized result')`;
        yield* service.reconcile();
        expect(deliveries.at(-1)).toMatchObject({
          runId: "new-run",
          result: "newly authorized result",
        });
        yield* db`DELETE FROM bot_worker_instructions WHERE command_id = 'new-authorization'`;
        yield* db`DELETE FROM bot_worker_instructions WHERE command_id = 'revoked-instruction'`;
        yield* db`DELETE FROM bot_work_workers WHERE command_id = 'revoked-active'`;
        grant = "worktree";

        yield* db`INSERT INTO bot_work_workers (command_id, work_id, thread_id, message_id, run_id, state, result, request) VALUES ('no-result', ${work.id}, 'no-result-thread', 'no-result-message', 'old-run', 'completed', NULL, ${JSON.stringify({ ...input, commandId: "no-result" })})`;
        yield* db`UPDATE bot_work_workers SET result = 'previous result', delivery_error = 'previous error' WHERE command_id = 'no-result'`;
        yield* db`INSERT INTO bot_worker_instructions (command_id, work_id, thread_id, message_id, text, state) VALUES ('current-pending', ${work.id}, 'no-result-thread', 'current-message', 'Continue', 'pending')`;
        expect(
          yield* db`SELECT message_id, run_id, state, result, delivery_error FROM bot_worker_current WHERE thread_id = 'no-result-thread'`,
        ).toEqual([
          {
            message_id: "current-message",
            run_id: null,
            state: "pending",
            result: null,
            delivery_error: null,
          },
        ]);
        yield* db`DELETE FROM bot_worker_instructions WHERE command_id = 'current-pending'`;
        yield* db`UPDATE bot_work_workers SET result = NULL, delivery_error = NULL WHERE command_id = 'no-result'`;
        yield* db`INSERT INTO bot_worker_instructions (command_id, work_id, thread_id, message_id, text, state, run_id, result, delivery_error) VALUES ('empty-instruction', ${work.id}, 'no-result-thread', 'empty-message', 'Continue', 'completed', 'empty-run', NULL, 'Worker completed without a final result.'), ('valid-instruction', ${work.id}, 'no-result-thread', 'valid-message', 'Continue', 'completed', 'valid-run', 'valid result', NULL)`;
        yield* service.reconcile();
        expect(deliveries.at(-1)).toMatchObject({ runId: "valid-run", result: "valid result" });
        yield* db`DELETE FROM bot_worker_instructions WHERE thread_id = 'no-result-thread'`;
        yield* db`DELETE FROM bot_work_workers WHERE command_id = 'no-result'`;

        const waiting = {
          ...updateInput,
          commandId: CommandId.make("wait"),
          status: "waiting-owner" as const,
          waitingReason: "Which approach?",
          comment: "Question",
        };
        yield* withAdmission(service.updateLocked(waiting));
        expect((yield* service.get(work.id)).review).toBeUndefined();
        yield* withAdmission(
          service.updateLocked({
            ...waiting,
            commandId: CommandId.make("agent-comment"),
            comment: "Not an owner answer",
          }),
        );
        yield* service.reconcile();
        expect(answers).toHaveLength(0);
        const answer = {
          ...waiting,
          commandId: CommandId.make("owner-answer"),
          status: "open" as const,
          waitingReason: null,
          comment: "Use option A",
        };
        yield* service.update(answer, true);
        yield* service.update(answer, true);
        yield* withAdmission(
          service.updateLocked({ ...waiting, commandId: CommandId.make("wait-again") }),
        );
        yield* service.update(answer, true);
        yield* service.update(
          {
            ...answer,
            commandId: CommandId.make("blank-answer"),
            comment: "  ",
          },
          true,
        );
        active = false;
        yield* service.reconcile();
        expect(answers).toHaveLength(0);
        active = true;
        yield* service.reconcile();
        expect(answers).toHaveLength(1);
        expect(answers[0]).toMatchObject({
          answer: "Use option A",
          question: "Which approach?",
          work: { id: work.id, source: createInput.source, status: "waiting-owner" },
        });
        const sql = yield* SqlClient.SqlClient;
        const failures = yield* sql<{
          delivery_error: string;
        }>`SELECT delivery_error FROM bot_work_owner_answers WHERE delivered = 0`;
        expect(failures.map((row) => row.delivery_error)).toEqual(["offline"]);
        answerFail = false;
        const restarted = yield* makeBotWork(dependencies);
        yield* restarted.reconcile();
        yield* restarted.reconcile();
        expect(answers).toHaveLength(2);
        expect(answers[0]?.commandId).toEqual(answers[1]?.commandId);
        expect(acceptedAnswers.size).toBe(1);
        expect(
          yield* sql`SELECT command_id FROM bot_work_owner_answers WHERE delivered = 1`,
        ).toHaveLength(1);

        const second = yield* service.create({
          ...createInput,
          commandId: CommandId.make("create-stopped"),
        });
        const cancellation = yield* service.create({
          ...createInput,
          commandId: CommandId.make("create-cancel"),
        });
        yield* db`INSERT INTO bot_action_store (receipt, thread_id, provider_session_id, request_sha256, request, created_at, run_id, queued_work_id) VALUES ('queued-cancel', 'source', 'session', 'hash', '{}', 1, 'run', ${cancellation.id})`;
        expect(
          (yield* service.update(
            {
              commandId: CommandId.make("cancel-queued"),
              workId: cancellation.id,
              status: "cancelled",
              waitingReason: null,
              comment: "",
            },
            true,
          )).status,
        ).toBe("cancelled");
        completed = false;
        stopped = false;
        grant = "worktree";
        yield* service.dispatch({
          text: input.text,
          workId: second.id,
          commandId: CommandId.make("dispatch-stopped"),
        });
        expect(selectedModel).toEqual(bot.modelSelection);
        stopped = true;
        yield* service.reconcile();
        const stoppedDetail = yield* service.get(second.id);
        expect(stoppedDetail.workers[0]?.state).toBe("stopped");
        expect(stoppedDetail.workers[0]?.deliveryError).toBe(
          "Worker run was stopped or cancelled.",
        );
        expect(stoppedDetail.events).toHaveLength(0);
        expect(deliveryAttempts).toBe(6);
        nonGit = true;
        const nonGitInput = { ...input, commandId: CommandId.make("non-git-worker") };
        expect(
          (yield* service.dispatch({ ...nonGitInput, baseRef: "main" }).pipe(Effect.result))._tag,
        ).toBe("Failure");
        const nonGitWorker = yield* service.dispatch(nonGitInput);
        expect(yield* service.dispatch(nonGitInput)).toEqual(nonGitWorker);
        expect(launched).toBe(3);
      });
      yield* exercise.pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "counts live workers across projects and reserves idle instructions without counting retries twice",
  () =>
    Effect.gen(function* () {
      const botId = BotId.make("limited");
      const bot: BotProfile = {
        id: botId,
        handle: "limited",
        displayName: "Limited",
        avatar: "",
        purpose: "",
        paused: false,
        modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
        runtimeMode: "full-access",
        homeThreadId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      const runs = new Map<string, Array<{ id: RunId; userMessageId: string; status: string }>>();
      let failReads = false;
      let failSend = false;
      let limit = 3;
      let deviceLimit = 16;
      let policyLimit: number | null = null;
      let policyModel: BotProfile["modelSelection"] | null = null;
      let selectedModel: BotProfile["modelSelection"] | undefined;
      let sends = 0;
      let launchOutcome: "success" | "disabled" | "uncertain" = "success";
      let launchAttempts = 0;
      let workspaceChecks = 0;
      let missingThread: ThreadId | null = null;
      let missingReceipt = false;
      let projectionReadError = false;
      let rejectReservation = false;
      let reservationHeld = false;
      let reservationCalls = 0;
      const layer = Layer.mergeAll(
        Layer.mock(ThreadLaunch.ThreadLaunchService)({
          resolveClientWorkspaceStrategy: ({ workspaceStrategy }) =>
            Effect.sync(() => {
              expect(reservationHeld).toBe(false);
              workspaceChecks++;
              return workspaceStrategy.type === "worktree"
                ? { ...workspaceStrategy, baseRef: workspaceStrategy.baseRef ?? "HEAD" }
                : workspaceStrategy;
            }),
          launch: (input) =>
            Effect.gen(function* () {
              expect(reservationHeld).toBe(false);
              launchAttempts++;
              selectedModel = input.modelSelection;
              if (launchOutcome === "disabled")
                return yield* new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
                  projectId: input.projectId,
                  instanceId: input.modelSelection.instanceId,
                });
              if (launchOutcome === "uncertain")
                return yield* new ThreadLaunch.ThreadLaunchError({
                  operation: "create-thread",
                  projectId: input.projectId,
                  commandId: input.commandId,
                  cause: "unknown outcome",
                });
              if (input.threadId === undefined || input.initialMessage?.messageId === undefined)
                throw new Error("Worker launch requires a thread and initial message");
              runs.set(input.threadId, [
                {
                  id: RunId.make(`run:${input.threadId}`),
                  userMessageId: input.initialMessage.messageId,
                  status: "running",
                },
              ]);
              return {} as ThreadLaunch.ThreadLaunchResult;
            }),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(null),
          getThreadRecords: (id) =>
            failReads
              ? Effect.die("read failure")
              : id === missingThread
                ? Effect.fail(
                    new Orchestrator.OrchestratorProjectionError({
                      threadId: id,
                      cause: projectionReadError
                        ? new ProjectionStore.ProjectionStoreReadError({ threadId: id })
                        : new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId: id }),
                    }),
                  )
                : Effect.succeed({
                    runs: (runs.get(id) ?? []).map((run, index) => ({
                      ...run,
                      ordinal: index + 1,
                      requestedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
                    })),
                  } as never),
          hasReceipt: () => Effect.succeed(missingReceipt),
          sendToThread: (input) =>
            Effect.sync(() => {
              sends++;
              if (failSend) throw new Error("uncertain send");
              const run = {
                id: RunId.make(`run:${input.commandId}`),
                userMessageId: input.messageId,
                status: "queued",
              };
              runs.set(input.threadId, [...(runs.get(input.threadId) ?? []), run]);
              return { run } as never;
            }),
          interruptThread: (input) =>
            Effect.sync(() => {
              const run = runs.get(input.threadId)?.find((item) => item.id === input.runId);
              if (run === undefined) throw new Error("Worker run not found");
              return {
                type: "interrupt_requested" as const,
                run: {
                  id: run.id,
                  threadId: input.threadId,
                  ordinal: 1,
                  providerInstanceId: bot.modelSelection.instanceId,
                  modelSelection: bot.modelSelection,
                  providerThreadId: null,
                  userMessageId: MessageId.make(run.userMessageId),
                  rootNodeId: null,
                  activeAttemptId: null,
                  status: "running" as const,
                  requestedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
                  startedAt: null,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
                dispatch: { sequence: 1, storedEvents: [] },
              };
            }),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedSome({ deletedAt: null } as never),
        }),
        Layer.mock(WorkspacePaths.WorkspacePaths)({}),
        NodeCrypto.layerDigest,
        NodeSqliteClient.layer({ filename: ":memory:" }),
      );
      yield* Effect.gen(function* () {
        yield* migration;
        yield* answerMigration;
        yield* reservationMigration;
        yield* profileMigration;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, status TEXT, payload_json TEXT)`;
        yield* workerResultsMigration;
        yield* actionMigration;
        yield* queuedActionsMigration;
        const admission = yield* Semaphore.make(1);
        let rejectedLaunches = 0;
        const service = yield* makeBotWork({
          onLaunchRejected: Effect.sync(() => {
            rejectedLaunches++;
          }),
          requireEnabled: Effect.void,
          requireActive: () =>
            Effect.succeed({
              ...bot,
              policy: { workerLimit: policyLimit, workerModel: policyModel, inspections: false },
            }),
          getGrant: () => Effect.succeed("direct" as const),
          withAdmission: admission.withPermit,
          withWorkerReservation: (reserve) =>
            Effect.gen(function* () {
              reservationCalls++;
              if (rejectReservation)
                return yield* new BotError({ reason: "forbidden", detail: "Disabled" });
              reservationHeld = true;
              return yield* reserve.pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    reservationHeld = false;
                  }),
                ),
              );
            }),
          enqueueAcceptedWork: () => Effect.void,
          workerLimit: () => Effect.succeed(limit),
          deviceLimit: Effect.sync(() => deviceLimit),
          deliverResult: () => Effect.succeed({ ok: true as const }),
        });
        const work = yield* Effect.forEach(["a", "b", "c", "d"], (id) =>
          service.create({
            commandId: CommandId.make(`create:${id}`),
            botId,
            projectId: ProjectId.make(`project:${id}`),
            title: "Task",
            acceptance: "Done",
            source: null,
          }),
        );
        const input = (index: number) => ({
          workId: work[index]!.id,
          commandId: CommandId.make(`dispatch:${index}`),
          text: "Run",
          mode: "direct" as const,
        });
        rejectReservation = true;
        const rejectedReservation = {
          ...input(0),
          commandId: CommandId.make("rejected-reservation"),
        };
        expect(yield* service.dispatch(rejectedReservation).pipe(Effect.flip)).toMatchObject({
          reason: "forbidden",
        });
        expect(
          yield* sql`SELECT command_id FROM bot_work_workers WHERE command_id = ${rejectedReservation.commandId}`,
        ).toEqual([]);
        expect(launchAttempts).toBe(0);
        rejectReservation = false;

        const missingCommand = CommandId.make("missing-projection");
        const missingIds = botWorkerIds(missingCommand);
        missingThread = missingIds.threadId;
        yield* sql`INSERT INTO bot_work_workers (command_id, work_id, thread_id, message_id, state, request) VALUES (${missingCommand}, ${work[0]!.id}, ${missingThread}, ${missingIds.messageId}, 'pending', '{}')`;
        expect(yield* service.activeWorkers(botId)).toEqual([
          { workId: work[0]!.id, threadId: missingThread, runId: null },
        ]);
        expect(
          yield* service
            .stop({
              workId: work[0]!.id,
              threadId: missingThread,
              runId: RunId.make("unknown"),
              commandId: CommandId.make("stop-missing"),
            })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "unavailable" });
        limit = 1;
        expect(yield* admission.withPermit(service.dispatchAutomaticLocked(input(1)))).toBeNull();
        expect(yield* service.dispatch(input(1)).pipe(Effect.flip)).toMatchObject({
          reason: "conflict",
        });
        missingReceipt = true;
        expect(yield* service.activeWorkers(botId).pipe(Effect.flip)).toMatchObject({
          reason: "unavailable",
        });
        missingReceipt = false;
        projectionReadError = true;
        expect(yield* service.activeWorkers(botId).pipe(Effect.flip)).toMatchObject({
          reason: "unavailable",
        });
        projectionReadError = false;
        yield* sql`UPDATE bot_work_workers SET run_id = 'known-run' WHERE command_id = ${missingCommand}`;
        expect(yield* service.activeWorkers(botId).pipe(Effect.flip)).toMatchObject({
          reason: "unavailable",
        });
        yield* sql`DELETE FROM bot_work_workers WHERE command_id = ${missingCommand}`;
        missingThread = null;
        limit = 3;
        launchOutcome = "disabled";
        const rejected = { ...input(0), commandId: CommandId.make("disabled") };
        expect((yield* service.dispatch(rejected).pipe(Effect.result))._tag).toBe("Failure");
        expect(rejectedLaunches).toBe(1);
        expect(
          yield* sql`SELECT state FROM bot_work_workers WHERE command_id = ${rejected.commandId}`,
        ).toEqual([{ state: "failed" }]);
        launchOutcome = "success";
        const attemptsAfterRejection = launchAttempts;
        expect((yield* service.dispatch(rejected).pipe(Effect.result))._tag).toBe("Failure");
        expect(rejectedLaunches).toBe(1);
        const rejectedWorker = (yield* service.get(work[0]!.id)).workers[0]!;
        expect(
          (yield* service
            .instruct({
              workId: work[0]!.id,
              threadId: rejectedWorker.threadId,
              commandId: CommandId.make("rejected-instruction"),
              text: "Resume",
            })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        yield* service.reconcile();
        expect(launchAttempts).toBe(attemptsAfterRejection);
        expect(yield* service.activeWorkers(botId)).toEqual([]);

        const otherWork = yield* service.create({
          commandId: CommandId.make("other-create"),
          botId: BotId.make("other"),
          projectId: ProjectId.make("other-project"),
          title: "Other",
          acceptance: "Done",
          source: null,
        });
        yield* sql`INSERT INTO bot_work_workers (command_id, work_id, thread_id, message_id, state, request) VALUES ('other-worker', ${otherWork.id}, 'other-thread', 'other-message', 'pending', '{}')`;
        deviceLimit = 1;
        const deferred = { ...input(0), commandId: CommandId.make("automatic-deferred") };
        expect(yield* admission.withPermit(service.dispatchAutomaticLocked(deferred))).toBeNull();
        const { mode: _mode, ...isolatedDeferred } = deferred;
        expect(
          yield* admission.withPermit(service.dispatchAutomaticLocked(isolatedDeferred)),
        ).toBeNull();
        expect(workspaceChecks).toBe(0);
        expect(
          yield* admission
            .withPermit(
              service.dispatchAutomaticLocked({
                ...deferred,
                expectedRuntimeMode: "approval-required",
              }),
            )
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "conflict" });
        expect(yield* service.dispatch(deferred).pipe(Effect.flip)).toMatchObject({
          reason: "conflict",
          detail: "Device worker limit reached.",
        });
        expect(
          yield* sql`SELECT command_id FROM bot_work_workers WHERE command_id = ${deferred.commandId}`,
        ).toEqual([]);
        yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES ('other-thread', 'running', '{"userMessageId":"other-message"}'), ('other-thread', 'queued', '{"userMessageId":"second-message"}')`;
        deviceLimit = 2;
        yield* sql`INSERT INTO bot_action_store (receipt, thread_id, provider_session_id, request_sha256, request, created_at, run_id, queued_work_id) VALUES ('queued-auto', 'source', 'session', 'hash', '{}', 1, 'run', ${work[0]!.id})`;
        const automatic = yield* admission.withPermit(service.dispatchAutomaticLocked(deferred));
        expect(automatic).not.toBeNull();
        expect(yield* admission.withPermit(service.dispatchAutomaticLocked(deferred))).toEqual(
          automatic,
        );
        yield* sql`UPDATE bot_action_store SET completed_at = 2 WHERE receipt = 'queued-auto'`;
        const afterRelease = { ...input(1), commandId: CommandId.make("automatic-release") };
        expect(
          yield* admission.withPermit(service.dispatchAutomaticLocked(afterRelease)),
        ).toBeNull();
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'`;
        yield* sql`INSERT INTO bot_worker_instructions (command_id, work_id, thread_id, message_id, text) VALUES ('other-instruction', ${otherWork.id}, 'other-thread', 'other-instruction-message', 'Continue')`;
        expect(
          yield* admission.withPermit(service.dispatchAutomaticLocked(afterRelease)),
        ).toBeNull();
        yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES ('other-thread', 'completed', '{"userMessageId":"other-instruction-message"}')`;
        const released = yield* admission.withPermit(service.dispatchAutomaticLocked(afterRelease));
        expect(released).not.toBeNull();
        runs.get(automatic!.threadId)![0]!.status = "completed";
        runs.get(released!.threadId)![0]!.status = "completed";
        deviceLimit = 16;

        launchOutcome = "uncertain";
        const uncertain = { ...input(0), commandId: CommandId.make("uncertain") };
        expect((yield* service.dispatch(uncertain).pipe(Effect.result))._tag).toBe("Failure");
        expect(yield* service.activeWorkers(botId)).toHaveLength(1);
        launchOutcome = "disabled";
        const reservationsBeforeUncertainReplay = reservationCalls;
        expect((yield* service.dispatch(uncertain).pipe(Effect.result))._tag).toBe("Failure");
        expect(reservationCalls).toBe(reservationsBeforeUncertainReplay);
        expect(
          yield* sql`SELECT state FROM bot_work_workers WHERE command_id = ${uncertain.commandId}`,
        ).toEqual([{ state: "pending" }]);
        expect(yield* service.activeWorkers(botId)).toHaveLength(1);
        yield* sql`UPDATE bot_work_workers SET model_selection = NULL, runtime_mode = NULL WHERE command_id = ${uncertain.commandId}`;
        expect((yield* service.dispatch(uncertain).pipe(Effect.result))._tag).toBe("Failure");
        expect(
          yield* sql`SELECT state FROM bot_work_workers WHERE command_id = ${uncertain.commandId}`,
        ).toEqual([{ state: "pending" }]);
        launchOutcome = "success";
        const resumed = yield* service.dispatch(uncertain);
        const reservationsBeforeReplay = reservationCalls;
        expect(yield* service.dispatch(uncertain)).toEqual(resumed);
        expect(reservationCalls).toBe(reservationsBeforeReplay);
        runs.get(resumed.threadId)![0]!.status = "completed";
        policyLimit = 1;
        policyModel = { instanceId: ProviderInstanceId.make("policy"), model: "policy" };
        const auto = yield* admission.withPermit(
          service.dispatchLocked({ ...input(0), commandId: CommandId.make("auto") }),
        );
        expect(selectedModel).toEqual(policyModel);
        expect((yield* service.dispatch(input(1)).pipe(Effect.result))._tag).toBe("Failure");
        runs.get(auto.threadId)![0]!.status = "completed";
        policyLimit = null;
        const first = yield* service.dispatch(input(0));
        expect(selectedModel).toEqual(bot.modelSelection);
        yield* service.dispatch(input(1));
        yield* service.dispatch(input(2));
        expect(
          (yield* service
            .update(
              {
                commandId: CommandId.make("done-work"),
                workId: work[0]!.id,
                status: "done",
                waitingReason: null,
                comment: "",
              },
              true,
            )
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        expect((yield* service.dispatch(input(3)).pipe(Effect.result))._tag).toBe("Failure");
        expect(yield* service.dispatch(input(0))).toEqual(first);
        const projection = runs.get(first.threadId)!;
        runs.set(first.threadId, []);
        expect((yield* service.dispatch(input(3)).pipe(Effect.result))._tag).toBe("Failure");
        runs.set(first.threadId, projection);
        yield* service.stop({
          workId: work[0]!.id,
          threadId: first.threadId,
          runId: first.runId!,
          commandId: CommandId.make("stop"),
        });
        expect((yield* service.dispatch(input(3)).pipe(Effect.result))._tag).toBe("Failure");
        limit = 4;
        const fourth = yield* service.dispatch(input(3));
        limit = 3;
        runs.get(first.threadId)![0]!.status = "completed";
        const instruction = {
          workId: work[0]!.id,
          threadId: first.threadId,
          commandId: CommandId.make("instruction"),
          text: "Continue",
        };
        expect((yield* service.instruct(instruction).pipe(Effect.result))._tag).toBe("Failure");
        const active = yield* service.activeWorkers(botId);
        runs.get(active.find((w) => w.threadId !== first.threadId)!.threadId)![0]!.status =
          "completed";
        failSend = true;
        expect((yield* service.instruct(instruction).pipe(Effect.exit))._tag).toBe("Failure");
        expect(
          (yield* service
            .dispatch({ ...input(0), commandId: CommandId.make("another") })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
        failSend = false;
        yield* service.instruct(instruction);
        yield* service.instruct(instruction);
        expect(sends).toBe(3);
        expect(
          (yield* service.instruct({ ...instruction, text: "Different" }).pipe(Effect.result))._tag,
        ).toBe("Failure");
        runs.get(first.threadId)![1]!.status = "completed";
        runs.get(first.threadId)![2]!.status = "completed";
        runs.get(fourth.threadId)![0]!.status = "completed";
        yield* service.dispatch({ ...input(0), commandId: CommandId.make("terminal-release") });
        failReads = true;
        expect(
          (yield* service
            .dispatch({ ...input(0), commandId: CommandId.make("read-failure") })
            .pipe(Effect.exit))._tag,
        ).toBe("Failure");
      }).pipe(Effect.provide(layer));
    }),
);
