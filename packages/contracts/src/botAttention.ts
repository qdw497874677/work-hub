import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "./baseSchemas.ts";
import { BotDraft, BotHandle, BotId, BotPostId, BotRoomId } from "./bot.ts";
import { BotWorkId } from "./botWork.ts";
import { ScheduledTaskBotTarget, ScheduledTaskUpsertSchedule } from "./scheduledTask.ts";

export const BotAttentionFailure = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("work"),
    botId: BotId,
    workId: BotWorkId,
    title: Schema.String,
    threadId: ThreadId,
    reason: Schema.Literals(["dispatch", "run", "stopped", "no-result", "delivery"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("schedule"),
    botId: BotId,
    taskId: ScheduledTaskId,
    messageId: MessageId,
    sourceThreadId: ThreadId,
    reason: Schema.Literals(["unavailable", "run", "no-result", "delivery"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("action"),
    id: Schema.String,
    botId: Schema.NullOr(BotId),
    sourceThreadId: ThreadId,
    runId: RunId,
    detail: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("answer"),
    id: Schema.String,
    botId: BotId,
    workId: BotWorkId,
    title: Schema.String,
    detail: Schema.String,
  }),
]);
export type BotAttentionFailure = typeof BotAttentionFailure.Type;

const offerIdentity = {
  receipt: Schema.String.check(Schema.isMaxLength(128)),
  sourceThreadId: ThreadId,
};
const offerFields = { ...offerIdentity, runId: RunId, expiresAt: Schema.Int };

export const BotOffer = Schema.Union([
  Schema.Struct({
    ...offerFields,
    type: Schema.Literal("ask_bot"),
    botId: BotId,
    handle: BotHandle,
    text: Schema.String.check(Schema.isMaxLength(24_000)),
  }),
  Schema.Struct({
    ...offerFields,
    type: Schema.Literal("propose_bot"),
    handle: BotHandle,
    displayName: BotDraft.fields.displayName,
    purpose: BotDraft.fields.purpose,
  }),
  Schema.Struct({
    ...offerFields,
    type: Schema.Literal("create_schedule"),
    botId: BotId,
    target: ScheduledTaskBotTarget.fields.target,
    resultTarget: ScheduledTaskBotTarget.fields.resultTarget,
    handle: BotHandle,
    runtimeMode: BotDraft.fields.runtimeMode,
    modelSelection: BotDraft.fields.modelSelection,
    title: Schema.String.check(Schema.isMaxLength(4_000)),
    prompt: Schema.String.check(Schema.isMaxLength(24_000)),
    enabled: Schema.Boolean,
    schedule: ScheduledTaskUpsertSchedule,
    source: Schema.optionalKey(Schema.Literal("template_import")),
  }),
  Schema.Struct({
    ...offerFields,
    type: Schema.Literal("propose_memory"),
    botId: BotId,
    handle: BotHandle,
    text: Schema.String.check(Schema.isMaxLength(4_000)),
    revision: Schema.String,
  }),
]);
export type BotOffer = typeof BotOffer.Type;

// These reviews originate at the scheduler, not in a provider turn with an owner message.
const scheduleReviewFields = {
  ...offerIdentity,
  taskId: ScheduledTaskId,
  botId: BotId,
  title: Schema.String,
  expiresAt: Schema.Int,
};
export const BotScheduleReview = Schema.Union([
  Schema.Struct({
    ...scheduleReviewFields,
    type: Schema.Literal("missed_run"),
    slotAt: IsoDateTime,
    prompt: Schema.String,
    action: Schema.optionalKey(Schema.Literal("propose_memory")),
    resultThreadId: Schema.NullOr(ThreadId),
  }),
  Schema.Struct({
    ...scheduleReviewFields,
    type: Schema.Literal("memory_draft"),
    text: Schema.String.check(Schema.isMaxLength(4_000)),
  }),
]);
export type BotScheduleReview = typeof BotScheduleReview.Type;

export const BotOfferDecision = Schema.Union([
  Schema.Struct({ ...offerIdentity, decision: Schema.Literal("reject") }),
  Schema.Struct({ ...offerIdentity, decision: Schema.Literal("send"), botId: BotId }),
  Schema.Struct({ ...offerIdentity, decision: Schema.Literal("create"), profile: BotDraft }),
  Schema.Struct({ ...offerIdentity, decision: Schema.Literal("schedule"), botId: BotId }),
  Schema.Struct({ ...offerIdentity, decision: Schema.Literal("remember"), botId: BotId }),
  Schema.Struct({
    ...offerIdentity,
    decision: Schema.Literals(["run_missed", "skip_missed", "save_draft", "discard_draft"]),
    botId: BotId,
  }),
]);
export type BotOfferDecision = typeof BotOfferDecision.Type;

export const BotOfferResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("rejected") }),
  Schema.Struct({ status: Schema.Literal("sent"), threadId: ThreadId }),
  Schema.Struct({ status: Schema.Literal("created"), botId: BotId }),
  Schema.Struct({ status: Schema.Literal("scheduled"), botId: BotId }),
  Schema.Struct({ status: Schema.Literal("remembered"), botId: BotId }),
  Schema.Struct({ status: Schema.Literal("queued"), botId: BotId }),
]);
export type BotOfferResult = typeof BotOfferResult.Type;

export const BotInspection = Schema.Struct({
  botId: BotId,
  projectId: ProjectId,
  workId: BotWorkId,
  title: Schema.String,
  reason: Schema.Literals(["idle", "failure", "review"]),
  evidence: Schema.String,
});
export type BotInspection = typeof BotInspection.Type;
export const BotDismissInspectionInput = Schema.Struct({
  botId: BotId,
  evidence: Schema.String.check(Schema.isMaxLength(128)),
  dismissed: Schema.Boolean,
});
export type BotDismissInspectionInput = typeof BotDismissInspectionInput.Type;
export const BotAttentionSnapshot = Schema.Struct({
  tidy: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        botId: BotId,
        batchId: Schema.String,
        createdAt: Schema.optionalKey(IsoDateTime),
        count: Schema.Int,
        conflicts: Schema.Int,
      }),
    ),
  ),
  scheduleReviews: Schema.optionalKey(Schema.Array(BotScheduleReview)),
  inspections: Schema.optionalKey(Schema.Array(BotInspection)),
  reviews: Schema.optionalKey(
    Schema.Array(Schema.Struct({ workId: BotWorkId, botId: BotId, title: Schema.String })),
  ),
  offers: Schema.optionalKey(Schema.Array(BotOffer)),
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
