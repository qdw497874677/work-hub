import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  BotId,
  CommandId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type BotGrantMode,
  type BotProfile,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import migration from "../persistence/Migrations/133_BotWork.ts";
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
      let deliveryAttempts = 0;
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
                            status: completed ? "completed" : "running",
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
        const admission = yield* Semaphore.make(1);
        let admissionCalls = 0;
        const withAdmission: typeof admission.withPermit = (effect) => {
          admissionCalls++;
          return admission.withPermit(effect);
        };
        const service = yield* makeBotWork({
          requireEnabled: Effect.void,
          requireActive: () => Effect.succeed(bot),
          getGrant: () => Effect.sync(() => grant),
          withAdmission,
          deliverResult: () =>
            Effect.sync(() => {
              deliveryAttempts++;
              return deliveryAttempts === 1
                ? { ok: false as const, reason: "offline" }
                : { ok: true as const };
            }),
        });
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
      });
      yield* exercise.pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
