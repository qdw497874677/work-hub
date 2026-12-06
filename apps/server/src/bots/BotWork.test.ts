import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  BotError,
  BotId,
  CommandId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type BotGrantMode,
  type BotProfile,
  type BotWork,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import migration from "../persistence/Migrations/133_BotWork.ts";
import answerMigration from "../persistence/Migrations/137_BotWorkOwnerAnswers.ts";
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
      let supported = true;
      let messageId = "";
      let completed = false;
      let stopped = false;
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
            Effect.succeed(supported ? workspaceStrategy : { type: "root" as const }),
          checkWorktreeBase: () => Effect.void,
          launch: (input) =>
            Effect.sync(() => {
              launched++;
              expect(input.workspaceStrategy.type).toBe("worktree");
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
                            userMessageId: messageId,
                            status: stopped ? "cancelled" : completed ? "completed" : "running",
                            activeAttemptId: "attempt",
                            providerThreadId: "provider-thread",
                          },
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
                        runId,
                        phase: "final_answer",
                        status: "completed",
                        ordinal: 1,
                        streaming: false,
                        text: "finished",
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
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(WorkspacePaths.WorkspacePaths)({}),
        NodeCrypto.layerDigest,
        NodeSqliteClient.layer({ filename: ":memory:" }),
      );
      const exercise = Effect.gen(function* () {
        yield* migration;
        yield* answerMigration;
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
        expect(yield* service.update(updateInput)).toEqual(work);
        expect(admissionCalls).toBe(4);
        expect((yield* withAdmission(service.get(work.id))).work).toEqual(work);
        expect(admissionCalls).toBe(5);
        const input = { workId: work.id, commandId: CommandId.make("dispatch"), text: "Implement" };
        expect((yield* service.dispatch(input).pipe(Effect.result))._tag).toBe("Failure");
        grant = "worktree";
        expect(
          (yield* service.dispatch({ ...input, mode: "direct" }).pipe(Effect.result))._tag,
        ).toBe("Failure");
        supported = false;
        expect((yield* service.dispatch(input).pipe(Effect.result))._tag).toBe("Failure");
        expect(launched).toBe(0);
        supported = true;
        const beforeDispatch = admissionCalls;
        const dispatched = yield* withAdmission(service.dispatchLocked(input));
        expect(admissionCalls).toBe(beforeDispatch + 1);
        grant = null;
        expect(yield* service.dispatch(input)).toEqual(dispatched);
        expect(admissionCalls).toBe(beforeDispatch + 2);
        expect(launched).toBe(1);
        completed = true;
        yield* service.reconcile();
        let detail = yield* service.get(work.id);
        expect(detail.work.status).toBe("open");
        expect(detail.events.map((event) => event.text)).toEqual(["Checked", "finished"]);
        expect(detail.workers[0]?.deliveryError).toBe("offline");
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
        yield* service.update(answer);
        yield* service.update(answer);
        yield* withAdmission(
          service.updateLocked({ ...waiting, commandId: CommandId.make("wait-again") }),
        );
        yield* service.update(answer);
        yield* service.update({
          ...answer,
          commandId: CommandId.make("blank-answer"),
          comment: "  ",
        });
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
          ...input,
          workId: second.id,
          commandId: CommandId.make("dispatch-stopped"),
        });
        stopped = true;
        yield* service.reconcile();
        const stoppedDetail = yield* service.get(second.id);
        expect(stoppedDetail.workers[0]?.state).toBe("stopped");
        expect(stoppedDetail.workers[0]?.deliveryError).toBe(
          "Worker run was stopped or cancelled.",
        );
        expect(stoppedDetail.events).toHaveLength(0);
        expect(deliveryAttempts).toBe(2);
      });
      yield* exercise.pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
