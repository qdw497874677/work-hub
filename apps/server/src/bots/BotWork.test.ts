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
  ThreadId,
  type BotGrantMode,
  type BotProfile,
  type BotWork,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import migration from "../persistence/Migrations/134_BotWork.ts";
import answerMigration from "../persistence/Migrations/138_BotWorkOwnerAnswers.ts";
import reservationMigration from "../persistence/Migrations/148_BotWorkerReservations.ts";
import operationsMigration from "../persistence/Migrations/152_BotOperations.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { makeBotWork } from "./BotWork.ts";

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
      let projectLive = true;
      let projectArchived = false;
      let reply = "finished";
      let deliveryAttempts = 0;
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
            Effect.succeed(nonGit ? { type: "root" as const } : workspaceStrategy),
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
          hasReceipt: () => Effect.succeed(launched > 0),
          getThreadRecords: (_threadId, fields) =>
            Effect.succeed(
              (fields.some((field) => field === "runs")
                ? {
                    runs: messageId
                      ? [
                          {
                            id: runId,
                            ordinal: 1,
                            requestedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
                            userMessageId: messageId,
                            status: stopped ? "cancelled" : completed ? "completed" : "running",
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
                                  requestedAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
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
                                  requestedAt: DateTime.makeUnsafe("2025-01-01T00:00:00.000Z"),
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
        const db = yield* SqlClient.SqlClient;
        yield* operationsMigration;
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
          deliverResult: () =>
            Effect.sync(() => {
              deliveryAttempts++;
              return deliveryAttempts === 1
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
        yield* db`INSERT INTO bot_worker_instructions (command_id, work_id, thread_id, message_id, text) VALUES ('followup', ${work.id}, ${dispatched.threadId}, 'followup-message', 'Continue')`;
        expect((yield* service.get(work.id)).review).toBeUndefined();
        superseded = true;
        followup = true;
        expect((yield* service.get(work.id)).review?.proof.runId).toBe("newer");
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
        const accepted = yield* service.accept(acceptInput);
        expect(accepted.accepted).toEqual(acceptInput.proof);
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
        yield* service.reconcile();
        yield* service.reconcile();
        detail = yield* service.get(work.id);
        expect(detail.workers[0]?.deliveryError).toBeNull();
        expect(deliveryAttempts).toBe(2);
        expect(launched).toBe(1);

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
        expect(deliveryAttempts).toBe(2);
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
      let policyLimit: number | null = null;
      let policyModel: BotProfile["modelSelection"] | null = null;
      let selectedModel: BotProfile["modelSelection"] | undefined;
      let sends = 0;
      let launchOutcome: "success" | "disabled" | "uncertain" = "success";
      let launchAttempts = 0;
      const layer = Layer.mergeAll(
        Layer.mock(ThreadLaunch.ThreadLaunchService)({
          launch: (input) =>
            Effect.gen(function* () {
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
              : Effect.succeed({
                  runs: (runs.get(id) ?? []).map((run, index) => ({
                    ...run,
                    ordinal: index + 1,
                    requestedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
                  })),
                } as never),
          hasReceipt: () => Effect.succeed(false),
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
        const admission = yield* Semaphore.make(1);
        const service = yield* makeBotWork({
          requireEnabled: Effect.void,
          requireActive: () =>
            Effect.succeed({
              ...bot,
              policy: { workerLimit: policyLimit, workerModel: policyModel, inspections: false },
            }),
          getGrant: () => Effect.succeed("direct" as const),
          withAdmission: admission.withPermit,
          workerLimit: () => Effect.succeed(limit),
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
        launchOutcome = "disabled";
        const rejected = { ...input(0), commandId: CommandId.make("disabled") };
        expect((yield* service.dispatch(rejected).pipe(Effect.result))._tag).toBe("Failure");
        const sql = yield* SqlClient.SqlClient;
        expect(
          yield* sql`SELECT state FROM bot_work_workers WHERE command_id = ${rejected.commandId}`,
        ).toEqual([{ state: "failed" }]);
        launchOutcome = "success";
        const attemptsAfterRejection = launchAttempts;
        expect((yield* service.dispatch(rejected).pipe(Effect.result))._tag).toBe("Failure");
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

        launchOutcome = "uncertain";
        const uncertain = { ...input(0), commandId: CommandId.make("uncertain") };
        expect((yield* service.dispatch(uncertain).pipe(Effect.result))._tag).toBe("Failure");
        expect(yield* service.activeWorkers(botId)).toHaveLength(1);
        launchOutcome = "disabled";
        expect((yield* service.dispatch(uncertain).pipe(Effect.result))._tag).toBe("Failure");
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
