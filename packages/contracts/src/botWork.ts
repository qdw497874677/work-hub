import * as Schema from "effect/Schema";
import {
  CommandId,
  IsoDateTime,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { BotId, BotPostId, BotRoomId } from "./bot.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { ThreadPullRequestLink } from "./threadPullRequest.ts";

export const BotWorkId = TrimmedNonEmptyString.pipe(Schema.brand("BotWorkId"));
export type BotWorkId = typeof BotWorkId.Type;
export const BotWorkSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("thread"), threadId: ThreadId }),
  Schema.Struct({ kind: Schema.Literal("room"), roomId: BotRoomId, rootId: BotPostId }),
]);
export type BotWorkSource = typeof BotWorkSource.Type;
export const BotWorkStatus = Schema.Literals([
  "open",
  "waiting-owner",
  "waiting-external",
  "done",
  "cancelled",
]);
export type BotWorkStatus = typeof BotWorkStatus.Type;
export const BotWorkProof = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  revision: TrimmedNonEmptyString,
});
export type BotWorkProof = typeof BotWorkProof.Type;
export const BotWorkAcceptInput = Schema.Struct({
  commandId: CommandId,
  workId: BotWorkId,
  proof: BotWorkProof,
  comment: Schema.String.check(Schema.isMaxLength(4_000)),
});
export type BotWorkAcceptInput = typeof BotWorkAcceptInput.Type;
export const BotWork = Schema.Struct({
  id: BotWorkId,
  botId: BotId,
  projectId: ProjectId,
  title: Schema.String,
  acceptance: Schema.String,
  status: BotWorkStatus,
  waitingReason: Schema.NullOr(Schema.String),
  source: Schema.NullOr(BotWorkSource),
  createdAt: IsoDateTime,
  accepted: Schema.optionalKey(BotWorkProof),
  queuedWorkers: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});
export type BotWork = typeof BotWork.Type;
export const BotWorkCreateInput = Schema.Struct({
  commandId: CommandId,
  botId: BotId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  acceptance: TrimmedNonEmptyString,
  source: Schema.NullOr(BotWorkSource),
});
export type BotWorkCreateInput = typeof BotWorkCreateInput.Type;
export const BotWorkLookupInput = Schema.Struct({ workId: BotWorkId });
export type BotWorkLookupInput = typeof BotWorkLookupInput.Type;
export const BotActiveWorkersInput = Schema.Struct({
  botId: BotId,
  projectId: Schema.optionalKey(ProjectId),
});
export type BotActiveWorkersInput = typeof BotActiveWorkersInput.Type;
export const BotActiveWorker = Schema.Struct({
  workId: BotWorkId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
});
export type BotActiveWorker = typeof BotActiveWorker.Type;
export const BotWorkUpdateInput = Schema.Struct({
  commandId: CommandId,
  workId: BotWorkId,
  status: BotWorkStatus,
  waitingReason: Schema.NullOr(Schema.String),
  comment: Schema.String,
});
export type BotWorkUpdateInput = typeof BotWorkUpdateInput.Type;
export const BotWorkDispatchInput = Schema.Struct({
  commandId: CommandId,
  workId: BotWorkId,
  text: TrimmedNonEmptyString,
  mode: Schema.optionalKey(Schema.Literals(["worktree", "direct"])),
  baseRef: Schema.optionalKey(TrimmedNonEmptyString),
  modelSelection: Schema.optionalKey(ModelSelection),
  expectedRuntimeMode: Schema.optionalKey(RuntimeMode),
});
export type BotWorkDispatchInput = typeof BotWorkDispatchInput.Type;
export const BotWorkInstructInput = Schema.Struct({
  commandId: CommandId,
  workId: BotWorkId,
  threadId: ThreadId,
  text: TrimmedNonEmptyString,
});
export type BotWorkInstructInput = typeof BotWorkInstructInput.Type;
export const BotWorkStopInput = Schema.Struct({
  commandId: CommandId,
  workId: BotWorkId,
  threadId: ThreadId,
  runId: RunId,
});
export type BotWorkStopInput = typeof BotWorkStopInput.Type;
export const BotWorkEvent = Schema.Struct({
  commandId: CommandId,
  kind: Schema.Literals(["update", "result"]),
  text: Schema.String,
  createdAt: IsoDateTime,
});
export type BotWorkEvent = typeof BotWorkEvent.Type;
export const BotWorker = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  runId: Schema.NullOr(RunId),
  state: Schema.Literals(["pending", "completed", "failed", "stopped"]),
  resultInvalidated: Schema.optionalKey(Schema.Boolean),
  result: Schema.NullOr(Schema.String),
  deliveryError: Schema.NullOr(Schema.String),
  pullRequests: Schema.Array(ThreadPullRequestLink),
});
export type BotWorker = typeof BotWorker.Type;
export const BotWorkDetail = Schema.Struct({
  work: BotWork,
  review: Schema.optionalKey(Schema.Struct({ proof: BotWorkProof, result: Schema.String })),
  events: Schema.Array(BotWorkEvent),
  workers: Schema.Array(BotWorker),
});
export type BotWorkDetail = typeof BotWorkDetail.Type;
