import * as Schema from "effect/Schema";
import {
  CommandId,
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { BotId } from "./bot.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { TextGeneratorKind } from "./settings.ts";

const Id = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const Entry = TrimmedNonEmptyString.check(Schema.isMaxLength(1000));
const Mode = Schema.Literals(["manual", "review", "auto"]);
export const BotTidyEndpoint = Schema.Struct({
  instanceId: ProviderInstanceId,
  kind: TextGeneratorKind,
  baseUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
});
export type BotTidyEndpoint = typeof BotTidyEndpoint.Type;
const schedule = {
  mode: Mode,
  time: Schema.String.check(Schema.isPattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/)),
  weekday: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }))),
};
export const BotTidyDirectPlan = Schema.Struct({
  ...schedule,
  ...BotTidyEndpoint.fields,
  model: Id,
});
export const BotTidyAgentPlan = Schema.Struct({
  ...schedule,
  kind: Schema.Literals(["bot", "agent"]),
  selection: ModelSelection,
});
export const BotTidyPlan = Schema.Union([BotTidyDirectPlan, BotTidyAgentPlan]);
export type BotTidyPlan = typeof BotTidyPlan.Type;

const Bot = { botId: BotId };
const Revision = { ...Bot, expectedRevision: NonNegativeInt };
export const BotTidyInput = Schema.Union([
  Schema.Struct({
    ...Bot,
    action: Schema.Literal("read"),
    sourceId: Schema.optionalKey(Id),
    before: Schema.optionalKey(NonNegativeInt),
  }),
  Schema.Struct({
    ...Revision,
    action: Schema.Literal("configure"),
    plan: Schema.NullOr(BotTidyPlan),
  }),
  Schema.Struct({ ...Revision, action: Schema.Literal("run"), commandId: CommandId }),
  Schema.Struct({
    ...Bot,
    action: Schema.Literal("decide"),
    decisions: Schema.Array(
      Schema.Struct({
        id: Id,
        decision: Schema.Literals(["apply", "ignore", "keep", "undo"]),
        text: Schema.optionalKey(Entry),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(25)),
  }),
  Schema.Struct({
    ...Bot,
    action: Schema.Literals(["lock", "unlock", "forget"]),
    text: Entry,
    revision: Id,
  }),
]);
export type BotTidyInput = typeof BotTidyInput.Type;

export const BotTidyItem = Schema.Struct({
  id: Id,
  batchId: Id,
  createdAt: IsoDateTime,
  mode: Mode,
  kind: Schema.Literals(["add", "update", "merge", "archive", "forget", "undo"]),
  status: Schema.Literals([
    "pending",
    "applied",
    "ignored",
    "kept",
    "stale",
    "skipped",
    "undone",
    "uncertain",
  ]),
  before: Schema.NullOr(Schema.String),
  after: Schema.NullOr(Schema.String),
  hasSource: Schema.Boolean,
});
export type BotTidyItem = typeof BotTidyItem.Type;
export const BotTidyBatch = Schema.Struct({
  id: Id,
  at: IsoDateTime,
  mode: Mode,
  status: Schema.Literals(["running", "complete", "unchanged", "failed", "uncertain", "cancelled"]),
  more: Schema.Boolean,
  count: NonNegativeInt,
});
export type BotTidyBatch = typeof BotTidyBatch.Type;
export const BotTidySnapshot = Schema.Struct({
  ...Bot,
  revision: NonNegativeInt,
  plan: Schema.NullOr(BotTidyPlan),
  authorized: Schema.Boolean,
  botModelSelection: Schema.optionalKey(ModelSelection),
  agentInstanceIds: Schema.optionalKey(Schema.Array(ProviderInstanceId)),
  endpoints: Schema.Array(Schema.Struct({ ...BotTidyEndpoint.fields, label: Schema.String })),
  zone: Schema.String,
  nextAt: Schema.NullOr(IsoDateTime),
  latest: Schema.NullOr(BotTidyBatch),
  memory: Schema.Struct({
    content: Schema.String,
    revision: Schema.String,
    editable: Schema.NullOr(Schema.Array(Entry)),
  }),
  locked: Schema.Array(Schema.String),
  pending: Schema.Array(BotTidyItem),
  history: Schema.Array(BotTidyItem),
  nextBefore: Schema.NullOr(NonNegativeInt),
  source: Schema.NullOr(Schema.Struct({ threadId: ThreadId, text: Schema.String })),
});
export type BotTidySnapshot = typeof BotTidySnapshot.Type;
