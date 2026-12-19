import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BotId } from "./bot.ts";
import { BotTidyEndpoint } from "./botTidy.ts";

const Id = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const Platform = Schema.Literals(["feishu", "dingtalk", "weixin"]);
export const BotMessagingModel = Schema.Struct({ ...BotTidyEndpoint.fields, model: Id });
export type BotMessagingModel = typeof BotMessagingModel.Type;
const Target = { channelId: Id, revision: NonNegativeInt };
const Duration = Schema.Literals(["once", "day", "week", "always"]);
export const BotMessagingAccess = Schema.Struct({
  id: Id,
  revision: NonNegativeInt,
  kind: Schema.Literals(["group", "member", "dm"]),
  chatId: Id,
  senderId: Schema.NullOr(Id),
  state: Schema.Literals(["pending", "allowed", "denied", "blocked", "expired"]),
  duration: Schema.NullOr(Duration),
  remaining: NonNegativeInt,
  threadId: Schema.NullOr(ThreadId),
});
export type BotMessagingAccess = typeof BotMessagingAccess.Type;
export const BotMessagingInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal("read") }),
  Schema.Struct({
    action: Schema.Literal("begin"),
    platform: Platform,
    botId: BotId,
    appId: Schema.optionalKey(Id),
    secret: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  }),
  Schema.Struct({ action: Schema.Literals(["cancel", "reset"]), setupId: Id }),
  Schema.Struct({ action: Schema.Literal("confirm"), setupId: Id, code: Id }),
  Schema.Struct({
    action: Schema.Literals(["enable", "disable", "remove", "reconnect", "test"]),
    ...Target,
  }),
  Schema.Struct({
    action: Schema.Literal("configure"),
    ...Target,
    model: Schema.NullOr(BotMessagingModel),
  }),
  Schema.Struct({ action: Schema.Literal("resend"), ...Target, deliveryId: Id }),
  Schema.Struct({
    action: Schema.Literal("access"),
    ...Target,
    accessId: Id,
    accessRevision: NonNegativeInt,
    decision: Schema.Literals(["once", "day", "week", "always", "deny", "block", "unblock"]),
    dailyLimit: NonNegativeInt.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  }),
  Schema.Struct({
    action: Schema.Literal("media"),
    ...Target,
    expectedEnabled: Schema.Boolean,
    enabled: Schema.Boolean,
  }),
]);
export type BotMessagingInput = typeof BotMessagingInput.Type;

export const BotMessagingSetup = Schema.Struct({
  id: Id,
  botId: BotId,
  platform: Platform,
  appId: Schema.NullOr(Id),
  status: Schema.Literals([
    "authorizing",
    "connecting",
    "waiting",
    "confirm",
    "expired",
    "conflict",
    "failed",
  ]),
  url: Schema.NullOr(Schema.String),
  expiresAt: IsoDateTime,
  challenge: Id,
  sender: Schema.NullOr(Id),
  channelId: Schema.NullOr(Id),
});
export type BotMessagingSetup = typeof BotMessagingSetup.Type;

export const BotMessagingChannel = Schema.Struct({
  id: Id,
  revision: NonNegativeInt,
  botId: BotId,
  platform: Platform,
  appId: Id,
  sender: Id,
  status: Schema.Literals(["connecting", "online", "failed", "disabled", "paused"]),
  verifiedAt: IsoDateTime,
  model: Schema.NullOr(BotMessagingModel),
  threadId: Schema.NullOr(ThreadId),
  access: Schema.Array(BotMessagingAccess),
  media: Schema.Boolean,
  activity: Schema.Array(
    Schema.Struct({
      id: Id,
      at: IsoDateTime,
      direction: Schema.Literals(["in", "out"]),
      state: Schema.Literals([
        "received",
        "running",
        "completed",
        "stopped",
        "failed",
        "sent",
        "uncertain",
        "expired",
      ]),
      retryable: Schema.Boolean,
    }),
  ),
});
export type BotMessagingChannel = typeof BotMessagingChannel.Type;

export const BotMessagingSnapshot = Schema.Struct({
  setup: Schema.NullOr(BotMessagingSetup),
  channels: Schema.Array(BotMessagingChannel),
  endpoints: Schema.Array(BotTidyEndpoint),
});
export type BotMessagingSnapshot = typeof BotMessagingSnapshot.Type;
