import * as Schema from "effect/Schema";
import { MessageId, ScheduledTaskId, ThreadId } from "./baseSchemas.ts";
import { BotId, BotPostId, BotRoomId } from "./bot.ts";
import { BotWorkId } from "./botWork.ts";

export const BotAttentionFailure = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("work"),
    botId: BotId,
    workId: BotWorkId,
    title: Schema.String,
    threadId: ThreadId,
    reason: Schema.Literals(["dispatch", "run", "no-result", "delivery"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("schedule"),
    botId: BotId,
    taskId: ScheduledTaskId,
    messageId: MessageId,
    sourceThreadId: ThreadId,
    reason: Schema.Literals(["unavailable", "run", "no-result", "delivery"]),
  }),
]);
export type BotAttentionFailure = typeof BotAttentionFailure.Type;

export const BotAttentionSnapshot = Schema.Struct({
  failures: Schema.Array(BotAttentionFailure),
  rootParticipants: Schema.Array(Schema.Struct({ rootId: BotPostId, botId: BotId })),
  waitingItems: Schema.Array(
    Schema.Struct({
      id: BotWorkId,
      botId: BotId,
      title: Schema.String,
      waitingReason: Schema.NullOr(Schema.String),
    }),
  ),
  pausedRoots: Schema.Array(
    Schema.Struct({
      id: BotPostId,
      roomId: BotRoomId,
      roomName: Schema.String,
      groupName: Schema.String,
      reason: Schema.NullOr(Schema.String),
    }),
  ),
});
export type BotAttentionSnapshot = typeof BotAttentionSnapshot.Type;
