import {
  BotError,
  type BotId,
  type CommandId,
  type MessageId,
  type ProjectId,
  type RunId,
  type ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/** The application supplies BotProfiles without making it depend on the scheduler. */
export class BotsForSchedule extends Context.Reference<{
  readonly requireActive: (botId: BotId) => Effect.Effect<void, BotError>;
  readonly openHome: (botId: BotId, commandId: CommandId) => Effect.Effect<ThreadId, BotError>;
  readonly proposeMemory?: (input: {
    readonly automatic?: boolean;
    readonly taskId: ScheduledTaskId;
    readonly occurrenceId: string;
    readonly botId: BotId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<void, BotError>;
  readonly classifyTarget: (
    threadId: ThreadId | null,
    projectId: ProjectId | null,
  ) => Effect.Effect<boolean, BotError>;
  readonly findRun: (
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<
    {
      readonly runId: RunId;
      readonly state: "pending" | "completed" | "failed" | "stopped";
      readonly reply: string | null;
    } | null,
    BotError
  >;
  readonly hasReceipt: (commandId: CommandId) => Effect.Effect<boolean, BotError>;
  readonly sendResult: (input: {
    readonly threadId: ThreadId;
    readonly sourceThreadId: ThreadId;
    readonly commandId: CommandId;
    readonly messageId: MessageId;
    readonly text: string;
  }) => Effect.Effect<void, BotError>;
  readonly withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}>("work-hub/bots/BotsForSchedule", {
  defaultValue: () => ({
    requireActive: () =>
      Effect.fail(
        new BotError({ reason: "unavailable", detail: "Bot scheduling is unavailable." }),
      ),
    openHome: () =>
      Effect.fail(
        new BotError({ reason: "unavailable", detail: "Bot scheduling is unavailable." }),
      ),
    classifyTarget: () =>
      Effect.fail(
        new BotError({ reason: "unavailable", detail: "Bot scheduling is unavailable." }),
      ),
    findRun: () =>
      Effect.fail(
        new BotError({ reason: "unavailable", detail: "Bot scheduling is unavailable." }),
      ),
    hasReceipt: () =>
      Effect.fail(
        new BotError({ reason: "unavailable", detail: "Bot scheduling is unavailable." }),
      ),
    sendResult: () =>
      Effect.fail(
        new BotError({ reason: "unavailable", detail: "Bot scheduling is unavailable." }),
      ),
    withAdmission: (effect) => effect,
  }),
}) {}
