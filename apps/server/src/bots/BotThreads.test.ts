import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  BotId,
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type BotProfile,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { makeBotThreads } from "./BotThreads.ts";

const threadId = ThreadId.make("bot-thread");
const messageId = MessageId.make("bot-message");
const runId = RunId.make("bot-run");
const otherRun = RunId.make("other-run");
const projectId = ProjectId.make("bot-project");

it.effect("reads only the exact native result and cancels that run", () =>
  Effect.gen(function* () {
    let cancelled: unknown;
    const providerThreadId = ProviderThreadId.make("native-thread");
    const providerTurnId = ProviderTurnId.make("native-turn");
    const activeAttemptId = RunAttemptId.make("attempt");
    const answerId = MessageId.make("answer");
    let sourceMessageId = messageId;
    let hasNativeResult = true;
    let imItems: unknown[] | undefined;
    const threads = {
      getThreadShell: () => Effect.succeed({ projectId, deletedAt: null }),
      getThreadRecords: (_threadId: ThreadId, fields: ReadonlyArray<string>) =>
        Effect.succeed(
          fields.includes("runs")
            ? {
                runs: [
                  {
                    id: otherRun,
                    userMessageId: MessageId.make("other-message"),
                    status: "completed",
                  },
                  {
                    id: runId,
                    userMessageId: sourceMessageId,
                    status: "completed",
                    activeAttemptId,
                    providerThreadId,
                  },
                ],
              }
            : {
                messages: [],
                providerTurns: [
                  {
                    id: providerTurnId,
                    runAttemptId: activeAttemptId,
                    providerThreadId,
                    status: "completed",
                    ...(hasNativeResult ? { resultMessageId: answerId } : {}),
                  },
                ],
                turnItems: imItems ?? [
                  {
                    type: "assistant_message",
                    runId,
                    providerTurnId,
                    messageId: answerId,
                    status: "completed",
                    ordinal: 1,
                    streaming: false,
                    text: "answer",
                  },
                  {
                    type: "assistant_message",
                    runId,
                    providerTurnId,
                    messageId: MessageId.make("report"),
                    phase: "final_answer",
                    status: "completed",
                    ordinal: 2,
                    streaming: false,
                    text: "display heuristic, not certified",
                  },
                  {
                    type: "assistant_message",
                    runId: otherRun,
                    providerTurnId,
                    messageId: answerId,
                    phase: "final_answer",
                    status: "completed",
                    ordinal: 3,
                    streaming: false,
                    text: "foreign",
                  },
                ],
              },
        ),
      interruptThread: (input: unknown) => {
        cancelled = input;
        return Effect.succeed({ type: "interrupt_requested" });
      },
    } as unknown as ThreadManagement.ThreadManagementServiceShape;
    const layer = Layer.mergeAll(
      Layer.succeed(ThreadManagement.ThreadManagementService, threads),
      Layer.succeed(
        ThreadLaunch.ThreadLaunchService,
        {} as ThreadLaunch.ThreadLaunchService["Service"],
      ),
      Layer.succeed(ProjectService.ProjectService, {} as ProjectService.ProjectService["Service"]),
      Layer.succeed(WorkspacePaths.WorkspacePaths, {} as WorkspacePaths.WorkspacePaths["Service"]),
      NodeCrypto.layerDigest,
    );
    const bots = yield* makeBotThreads.pipe(Effect.provide(layer));
    expect(yield* bots.findRun(threadId, messageId)).toEqual({
      runId,
      state: "completed",
      reply: "answer",
    });
    hasNativeResult = false;
    expect(yield* bots.findRun(threadId, messageId)).toEqual({
      runId,
      state: "completed",
      reply: "display heuristic, not certified",
    });
    const imThread = ThreadId.make("bot-im:test");
    const item = {
      type: "assistant_message",
      runId,
      providerTurnId,
      messageId: answerId,
      status: "completed",
      ordinal: 1,
      streaming: false,
      text: "answer",
    };
    imItems = [
      { ...item, phase: "final_answer" },
      { ...item, messageId: MessageId.make("other"), phase: "commentary" },
    ];
    hasNativeResult = true;
    expect((yield* bots.findRun(imThread, messageId))?.reply).toBe("answer");
    hasNativeResult = false;
    imItems = [item, { ...item, messageId: MessageId.make("other"), phase: "commentary" }];
    expect((yield* bots.findRun(imThread, messageId))?.reply).toBeNull();
    imItems = [item];
    expect((yield* bots.findRun(imThread, messageId))?.reply).toBe("answer");
    imItems = [{ ...item, phase: null }];
    expect((yield* bots.findRun(imThread, messageId))?.reply).toBe("answer");
    imItems = [{ ...item, phase: "commentary" }];
    expect((yield* bots.findRun(imThread, messageId))?.reply).toBeNull();
    imItems = [
      { ...item, phase: "commentary" },
      { ...item, messageId: MessageId.make("final"), phase: "final_answer", text: "final" },
    ];
    expect((yield* bots.findRun(imThread, messageId))?.reply).toBe("final");
    imItems.push({ ...item, messageId: MessageId.make("final-2"), phase: "final_answer" });
    expect((yield* bots.findRun(imThread, messageId))?.reply).toBeNull();
    imItems = [
      { ...item, phase: "commentary" },
      { ...item, delivery: "async" },
    ];
    expect((yield* bots.findRun(imThread, messageId))?.reply).toBeNull();
    sourceMessageId = MessageId.make("bot-im:home-message");
    imItems = [
      { ...item, phase: "commentary" },
      { ...item, messageId: MessageId.make("final"), phase: "final_answer", text: "final" },
    ];
    hasNativeResult = true;
    expect((yield* bots.findRun(threadId, sourceMessageId))?.reply).toBeNull();
    imItems = [item, { ...item, messageId: MessageId.make("other"), phase: "commentary" }];
    expect((yield* bots.findRun(threadId, sourceMessageId))?.reply).toBeNull();
    imItems = [{ ...item, phase: "final_answer" }];
    expect((yield* bots.findRun(threadId, sourceMessageId))?.reply).toBe("answer");
    hasNativeResult = false;
    imItems = [item, { ...item, messageId: MessageId.make("other"), phase: "commentary" }];
    expect((yield* bots.findRun(threadId, sourceMessageId))?.reply).toBeNull();
    imItems = [{ ...item, phase: "commentary" }];
    expect((yield* bots.findRun(threadId, sourceMessageId))?.reply).toBeNull();
    imItems = [item];
    expect((yield* bots.findRun(threadId, sourceMessageId))?.reply).toBe("answer");
    expect(yield* bots.findRun(threadId, MessageId.make("missing"))).toBeNull();
    const commandId = CommandId.make("cancel");
    yield* bots.cancel({ threadId, runId, commandId });
    expect(cancelled).toEqual({ threadId, runId, commandId, projectId });
  }),
);

it.effect("creates one deterministic project and refuses a changed home path", () =>
  Effect.gen(function* () {
    const bot = {
      id: BotId.make("bot-a"),
      displayName: "A",
      handle: "bot-a",
      avatar: "",
      purpose: "",
      modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
      runtimeMode: "full-access",
      paused: false,
      homeThreadId: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    } satisfies BotProfile;
    let project: { id: ProjectId; workspaceRoot: string; deletedAt: null } | undefined;
    let creates = 0;
    const projects = {
      getById: () => Effect.succeed(Option.fromNullishOr(project)),
      create: (input: { projectId: ProjectId; workspaceRoot: string }) => {
        creates++;
        project = { id: input.projectId, workspaceRoot: input.workspaceRoot, deletedAt: null };
        return Effect.succeed(project);
      },
    } as unknown as ProjectService.ProjectService["Service"];
    const layer = Layer.mergeAll(
      Layer.succeed(
        ThreadManagement.ThreadManagementService,
        {} as ThreadManagement.ThreadManagementServiceShape,
      ),
      Layer.succeed(
        ThreadLaunch.ThreadLaunchService,
        {} as ThreadLaunch.ThreadLaunchService["Service"],
      ),
      Layer.succeed(ProjectService.ProjectService, projects),
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (cwd: string) => Effect.succeed(cwd),
      }),
      NodeCrypto.layerDigest,
    );
    const bots = yield* makeBotThreads.pipe(Effect.provide(layer));
    const id = yield* bots.ensureHomeProject(bot, "/home/a");
    expect(yield* bots.ensureHomeProject(bot, "/home/a")).toBe(id);
    expect(creates).toBe(1);
    const refused = yield* bots.ensureHomeProject(bot, "/home/b").pipe(Effect.result);
    expect(refused._tag).toBe("Failure");
    if (refused._tag === "Failure") expect(refused.failure.reason).toBe("conflict");
  }),
);

it.effect("queues sends with native provenance and preserves the returned run identity", () =>
  Effect.gen(function* () {
    let sent: unknown;
    const threads = {
      getThreadShell: () => Effect.succeed({ projectId, deletedAt: null }),
      sendToThread: (input: unknown) => {
        sent = input;
        return Effect.succeed({ run: { id: runId } });
      },
      hasReceipt: (id: CommandId) => Effect.succeed(id === CommandId.make("sent")),
    } as unknown as ThreadManagement.ThreadManagementServiceShape;
    const layer = Layer.mergeAll(
      Layer.succeed(ThreadManagement.ThreadManagementService, threads),
      Layer.succeed(
        ThreadLaunch.ThreadLaunchService,
        {} as ThreadLaunch.ThreadLaunchService["Service"],
      ),
      Layer.succeed(ProjectService.ProjectService, {} as ProjectService.ProjectService["Service"]),
      Layer.succeed(WorkspacePaths.WorkspacePaths, {} as WorkspacePaths.WorkspacePaths["Service"]),
      NodeCrypto.layerDigest,
    );
    const bots = yield* makeBotThreads.pipe(Effect.provide(layer));
    const input = {
      threadId,
      messageId,
      commandId: CommandId.make("sent"),
      text: "hello",
      attachments: [],
      modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "selected" },
      senderThreadId: ThreadId.make("sender"),
      createdBy: "agent" as const,
    };
    expect(yield* bots.send(input)).toBe(runId);
    expect(sent).toEqual({ ...input, projectId, mode: "queue", creationSource: "server" });
    expect(yield* bots.hasReceipt(input.commandId)).toBe(true);
  }),
);
