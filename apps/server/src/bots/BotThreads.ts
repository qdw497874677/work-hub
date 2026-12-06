import {
  BotError,
  CommandId,
  ProjectId,
  type BotProfile,
  type MessageId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";

import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

const unavailable = (operation: string) => (cause: unknown) =>
  new BotError({
    reason: "unavailable",
    detail: `${operation}: ${cause instanceof Error ? cause.message : String(cause)}`,
  });

export const makeBotThreads = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const paths = yield* WorkspacePaths.WorkspacePaths;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const digest = yield* Digest.Digest;

  const shellOf = Effect.fn("BotThreads.shellOf")(function* (threadId: ThreadId) {
    const shell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(unavailable("Read thread")));
    if (shell === null || shell.deletedAt !== null) {
      return yield* new BotError({ reason: "not-found", detail: "Thread not found." });
    }
    return shell;
  });

  const homeProjectId = Effect.fn("BotThreads.homeProjectId")(function* (botId: BotProfile["id"]) {
    const hash = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(botId))
      .pipe(Effect.mapError(unavailable("Derive home project ID")));
    return ProjectId.make(`bot-home:${Hex.encode(hash)}`);
  });
  return {
    homeProjectId,
    ensureHomeProject: Effect.fn("BotThreads.ensureHomeProject")(function* (
      bot: BotProfile,
      cwd: string,
    ) {
      const projectId = yield* homeProjectId(bot.id);
      const root = yield* paths
        .normalizeWorkspaceRoot(cwd)
        .pipe(Effect.mapError(unavailable("Resolve home")));
      const read = projects
        .getById(projectId, { includeDeleted: true })
        .pipe(Effect.mapError(unavailable("Read home project")));
      let existing = yield* read;
      if (Option.isNone(existing)) {
        const created = yield* projects
          .create({
            projectId,
            commandId: CommandId.make(projectId),
            title: `${bot.displayName} Home`,
            workspaceRoot: root,
          })
          .pipe(Effect.result);
        if (created._tag === "Failure") {
          existing = yield* read;
          if (Option.isNone(existing))
            return yield* unavailable("Create home project")(created.failure);
        } else {
          existing = Option.some(created.success);
        }
      }
      if (
        Option.isNone(existing) ||
        existing.value.deletedAt !== null ||
        normalizeProjectPathForComparison(existing.value.workspaceRoot) !==
          normalizeProjectPathForComparison(root)
      ) {
        return yield* new BotError({
          reason: "conflict",
          detail: "Home project identity or workspace does not match.",
        });
      }
      return projectId;
    }),
    openChat: Effect.fn("BotThreads.openChat")(function* (input: {
      readonly bot: BotProfile;
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly commandId: CommandId;
      readonly title: string;
    }) {
      const launched = yield* launches
        .launch({
          commandId: input.commandId,
          threadId: input.threadId,
          projectId: input.projectId,
          title: input.title,
          titleRenamed: true,
          modelSelection: input.bot.modelSelection,
          runtimeMode: input.bot.runtimeMode,
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(Effect.mapError(unavailable("Open bot chat")));
      return launched.threadId;
    }),
    send: Effect.fn("BotThreads.send")(function* (input: {
      readonly threadId: ThreadId;
      readonly commandId: CommandId;
      readonly messageId: MessageId;
      readonly text: string;
      readonly attachments: ThreadManagement.ThreadManagementSendInput["attachments"];
      readonly senderThreadId?: ThreadId;
      readonly createdBy: "user" | "agent" | "system";
    }) {
      const shell = yield* shellOf(input.threadId);
      const result = yield* threads
        .sendToThread({
          ...input,
          projectId: shell.projectId,
          mode: "queue",
          creationSource: "server",
        })
        .pipe(Effect.mapError(unavailable("Send to bot chat")));
      return result.run.id;
    }),
    findRun: Effect.fn("BotThreads.findRun")(function* (threadId: ThreadId, messageId: MessageId) {
      const { runs } = yield* threads
        .getThreadRecords(threadId, ["runs"])
        .pipe(Effect.mapError(unavailable("Read bot runs")));
      const run = runs.find((candidate) => candidate.userMessageId === messageId);
      if (run === undefined) return null;
      const state: "completed" | "failed" | "stopped" | "pending" =
        run.status === "completed"
          ? "completed"
          : run.status === "failed"
            ? "failed"
            : run.status === "cancelled" ||
                run.status === "interrupted" ||
                run.status === "rolled_back"
              ? "stopped"
              : "pending";
      if (state !== "completed") return { runId: run.id, state, reply: null };
      const records = yield* threads
        .getThreadRecords(threadId, ["turnItems", "messages", "providerTurns"], {
          turnItemRunId: run.id,
          turnItemTypes: ["assistant_message"],
          messageRoles: ["assistant"],
          messageRunIds: [run.id],
          providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
        })
        .pipe(Effect.mapError(unavailable("Read bot reply")));
      const root = records.providerTurns.filter(
        (candidate) =>
          candidate.status === "completed" &&
          candidate.runAttemptId === run.activeAttemptId &&
          candidate.providerThreadId === run.providerThreadId,
      );
      const terminal = root.length === 1 ? root[0] : undefined;
      const matching = records.turnItems.filter(
        (candidate) =>
          candidate.type === "assistant_message" &&
          candidate.runId === run.id &&
          terminal?.resultMessageId !== undefined &&
          candidate.providerTurnId === terminal.id &&
          candidate.delivery !== "async" &&
          candidate.status === "completed" &&
          !candidate.streaming &&
          candidate.messageId === terminal.resultMessageId,
      );
      const item = matching.length === 1 ? matching[0] : undefined;
      const reply =
        item?.type === "assistant_message"
          ? item.textOmitted
            ? (records.messages.find(
                (message) =>
                  message.id === item.messageId &&
                  message.runId === run.id &&
                  message.role === "assistant",
              )?.text ?? null)
            : item.text
          : null;
      return { runId: run.id, state, reply };
    }),
    cancel: Effect.fn("BotThreads.cancel")(function* (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly commandId: CommandId;
    }) {
      const shell = yield* shellOf(input.threadId);
      yield* threads
        .interruptThread({ ...input, projectId: shell.projectId })
        .pipe(Effect.mapError(unavailable("Cancel bot run")));
    }),
    hasReceipt: (commandId: CommandId) => threads.hasReceipt(commandId),
  };
});
