import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BotDraft, BotId } from "./bot.ts";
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
const Hour = NonNegativeInt.check(Schema.isBetween({ minimum: 0, maximum: 23 }));
export const BotMessagingAlerts = Schema.Struct({
  enabled: Schema.Boolean,
  success: Schema.Boolean,
  failure: Schema.Boolean,
  decision: Schema.Boolean,
  daily: Schema.Boolean,
  inspection: Schema.Boolean,
  hour: Hour,
  quietStart: Schema.NullOr(Hour),
  quietEnd: Schema.NullOr(Hour),
});
export type BotMessagingAlerts = typeof BotMessagingAlerts.Type;
const PublicRole = TrimmedNonEmptyString.check(Schema.isMaxLength(250));
const OwnerTarget = { ...Target, ownerRevision: NonNegativeInt };
export const BotMessagingOwner = Schema.Struct({
  revision: NonNegativeInt,
  human: Schema.Boolean,
  selected: Schema.NullOr(BotId),
  assistants: Schema.Array(
    Schema.Struct({
      botId: BotId,
      handle: Id,
      role: PublicRole,
      threadId: Schema.NullOr(ThreadId),
    }),
  ),
  draft: Schema.NullOr(
    Schema.Struct({ id: Id, handle: Id, displayName: Id, purpose: TrimmedNonEmptyString }),
  ),
  entries: Schema.Array(
    Schema.Struct({
      id: Id,
      kind: Schema.Literals(["received", "note", "reply"]),
      text: Schema.String,
      at: IsoDateTime,
    }),
  ),
  deviceRequest: Schema.NullOr(Id),
  alerts: BotMessagingAlerts,
});
export type BotMessagingOwner = typeof BotMessagingOwner.Type;
export const BotMessagingInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal("read") }),
  Schema.Struct({
    action: Schema.Literal("begin"),
    platform: Platform,
    botId: BotId,
    quickConnect: Schema.optionalKey(Schema.Literal(true)),
    ownerAgent: Schema.optionalKey(Schema.Literal(true)),
    appId: Schema.optionalKey(Id),
    secret: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  }),
  Schema.Struct({ action: Schema.Literals(["cancel", "reset"]), setupId: Id }),
  Schema.Struct({ action: Schema.Literal("confirm"), setupId: Id, code: Id }),
  Schema.Struct({ action: Schema.Literal("authorize-reactions"), ...Target }),
  Schema.Struct({
    action: Schema.Literals(["enable", "disable", "remove", "reconnect", "test"]),
    ...Target,
  }),
  Schema.Struct({
    action: Schema.Literal("configure"),
    ...Target,
    modelRevision: Schema.optionalKey(NonNegativeInt),
    model: Schema.NullOr(BotMessagingModel),
  }),
  Schema.Struct({ action: Schema.Literal("resend"), ...Target, deliveryId: Id }),
  Schema.Struct({ action: Schema.Literal("owner-agent"), ...OwnerTarget, enabled: Schema.Boolean }),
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
  Schema.Struct({ action: Schema.Literal("takeover"), ...OwnerTarget, enabled: Schema.Boolean }),
  Schema.Struct({
    action: Schema.Literal("write"),
    ...OwnerTarget,
    commandId: Id,
    kind: Schema.Literals(["note", "reply"]),
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
  }),
  Schema.Struct({
    action: Schema.Literal("assistant"),
    ...OwnerTarget,
    botId: BotId,
    role: Schema.NullOr(PublicRole),
  }),
  Schema.Struct({ action: Schema.Literal("dismiss-draft"), ...OwnerTarget, draftId: Id }),
  Schema.Struct({
    action: Schema.Literal("approve-draft"),
    ...OwnerTarget,
    draftId: Id,
    profile: BotDraft,
  }),
  Schema.Struct({ action: Schema.Literal("dismiss-device"), ...OwnerTarget, requestId: Id }),
  Schema.Struct({ action: Schema.Literal("alerts"), ...OwnerTarget, alerts: BotMessagingAlerts }),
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
  reactionsOnly: Schema.optionalKey(Schema.Literal(true)),
});
export type BotMessagingSetup = typeof BotMessagingSetup.Type;

export const BotMessagingChannel = Schema.Struct({
  id: Id,
  revision: NonNegativeInt,
  modelRevision: Schema.optionalKey(NonNegativeInt),
  botId: BotId,
  platform: Platform,
  appId: Id,
  sender: Id,
  status: Schema.Literals(["connecting", "online", "failed", "disabled", "paused"]),
  verifiedAt: IsoDateTime,
  awaitingFirstMessage: Schema.optionalKey(Schema.Literal(true)),
  reactionPermissionMissing: Schema.optionalKey(Schema.Literal(true)),
  ownerAgent: Schema.optionalKey(Schema.Literal(true)),
  model: Schema.NullOr(BotMessagingModel),
  threadId: Schema.NullOr(ThreadId),
  access: Schema.Array(BotMessagingAccess),
  media: Schema.Boolean,
  owner: BotMessagingOwner,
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
