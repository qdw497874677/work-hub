import * as Schema from "effect/Schema";

import {
  CommandId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";

export const BotId = TrimmedNonEmptyString.pipe(Schema.brand("BotId"));
export type BotId = typeof BotId.Type;

export const BotThreadBindingsInput = Schema.Struct({
  threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(200)),
});
export type BotThreadBindingsInput = typeof BotThreadBindingsInput.Type;

export const BotThreadBinding = Schema.Struct({
  botId: BotId,
  threadId: ThreadId,
  role: Schema.optionalKey(Schema.Literals(["coordinator", "worker"])),
});
export type BotThreadBinding = typeof BotThreadBinding.Type;

export const BotCoordinationLookup = Schema.Struct({ threadId: ThreadId });
export type BotCoordinationLookup = typeof BotCoordinationLookup.Type;
export const BotCoordination = Schema.Struct({
  threadId: ThreadId,
  botId: Schema.NullOr(BotId),
  revision: NonNegativeInt,
  eligibleBotIds: Schema.optionalKey(Schema.Array(BotId)),
  remote: Schema.optionalKey(
    Schema.Struct({
      peerId: TrimmedNonEmptyString,
      botId: BotId,
      label: TrimmedNonEmptyString,
      publicationId: TrimmedNonEmptyString,
      requestId: TrimmedNonEmptyString,
    }),
  ),
});
export type BotCoordination = typeof BotCoordination.Type;
export const BotCoordinateInput = Schema.Struct({
  threadId: ThreadId,
  botId: Schema.NullOr(BotId),
  expectedRevision: NonNegativeInt,
});
export type BotCoordinateInput = typeof BotCoordinateInput.Type;

export const BotHandle = Schema.String.check(
  Schema.isPattern(/^(?!everyone$)[a-z][a-z0-9_-]{1,31}$/),
);
export type BotHandle = typeof BotHandle.Type;

const BotDisplayName = TrimmedNonEmptyString.check(Schema.isMaxLength(80));
const BotAvatar = Schema.String.check(Schema.isMaxLength(64));
const BotPurpose = Schema.String.check(Schema.isMaxLength(4_000));
const BotIdentityFields = {
  displayName: BotDisplayName,
  avatar: BotAvatar,
  purpose: BotPurpose,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
};

export const BotPolicy = Schema.Struct({
  workerLimit: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 }))),
  workerModel: Schema.NullOr(ModelSelection),
  inspections: Schema.Boolean,
});
export type BotPolicy = typeof BotPolicy.Type;
export const BotPolicyInput = Schema.Struct({
  botId: BotId,
  expectedRevision: NonNegativeInt,
  policy: BotPolicy,
});
export type BotPolicyInput = typeof BotPolicyInput.Type;

export const BotEmergencyStopInput = Schema.Struct({ botId: BotId, commandId: CommandId });
export type BotEmergencyStopInput = typeof BotEmergencyStopInput.Type;
export const BotEmergencyStopResult = Schema.Struct({
  botId: BotId,
  runs: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      runId: Schema.NullOr(RunId),
      status: Schema.Literals(["requested", "terminal", "failed", "unresolved"]),
    }),
  ),
});
export type BotEmergencyStopResult = typeof BotEmergencyStopResult.Type;

export const BotProfile = Schema.Struct({
  id: BotId,
  handle: BotHandle,
  ...BotIdentityFields,
  paused: Schema.Boolean,
  policy: Schema.optionalKey(BotPolicy),
  policyRevision: Schema.optionalKey(NonNegativeInt),
  archivedAt: Schema.optionalKey(IsoDateTime),
  homeThreadId: Schema.NullOr(ThreadId),
  createdAt: IsoDateTime,
});
export type BotProfile = typeof BotProfile.Type;

export const BotDraft = Schema.Struct({
  handle: BotHandle,
  ...BotIdentityFields,
});
export const BotCreateInput = Schema.Struct({
  commandId: CommandId,
  ...BotDraft.fields,
});
export type BotCreateInput = typeof BotCreateInput.Type;

export const BotUpdateInput = Schema.Struct({
  botId: BotId,
  displayName: Schema.optionalKey(BotDisplayName),
  avatar: Schema.optionalKey(BotAvatar),
  purpose: Schema.optionalKey(BotPurpose),
  modelSelection: Schema.optionalKey(ModelSelection),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  paused: Schema.optionalKey(Schema.Boolean),
});
export type BotUpdateInput = typeof BotUpdateInput.Type;

export const BotLookupInput = Schema.Struct({ botId: BotId });
export type BotLookupInput = typeof BotLookupInput.Type;
export const BotArchiveInput = Schema.Struct({ botId: BotId, archived: Schema.Boolean });
export type BotArchiveInput = typeof BotArchiveInput.Type;

export const BotChatInput = Schema.Struct({
  botId: BotId,
  commandId: CommandId,
  target: Schema.Literals(["home", "restart-home", "new-chat"]),
});
export type BotChatInput = typeof BotChatInput.Type;

export const BotChat = Schema.Struct({
  threadId: ThreadId,
  kind: Schema.Literals(["home", "chat"]),
  createdAt: IsoDateTime,
});
export type BotChat = typeof BotChat.Type;

export const BotHomeFileName = Schema.Literals(["SOUL.md", "MEMORY.md"]);
export type BotHomeFileName = typeof BotHomeFileName.Type;

export const BotMemoryScope = Schema.Union([
  Schema.Struct({ type: Schema.Literal("personal") }),
  Schema.Struct({ type: Schema.Literal("project"), projectId: ProjectId }),
]);
export type BotMemoryScope = typeof BotMemoryScope.Type;

export const BotHomeReadInput = Schema.Struct({
  botId: BotId,
  file: BotHomeFileName,
  scope: Schema.optionalKey(BotMemoryScope),
});
export type BotHomeReadInput = typeof BotHomeReadInput.Type;

const BotHomeRevision = Schema.Struct({
  content: Schema.String,
  revision: Schema.String,
});
export const BotHomeFile = Schema.Struct({
  ...BotHomeRevision.fields,
  previous: Schema.optionalKey(BotHomeRevision),
});
export type BotHomeFile = typeof BotHomeFile.Type;

export const BotHomeSaveInput = Schema.Struct({
  ...BotHomeReadInput.fields,
  ...BotHomeRevision.fields,
});
export type BotHomeSaveInput = typeof BotHomeSaveInput.Type;

export const BotGrantMode = Schema.Literals(["worktree", "direct"]);
export type BotGrantMode = typeof BotGrantMode.Type;

export const BotProjectGrant = Schema.Struct({
  projectId: ProjectId,
  mode: BotGrantMode,
});
export type BotProjectGrant = typeof BotProjectGrant.Type;

export const BotSetGrantInput = Schema.Struct({
  botId: BotId,
  projectId: ProjectId,
  mode: Schema.NullOr(BotGrantMode),
});
export type BotSetGrantInput = typeof BotSetGrantInput.Type;

export const BotDetail = Schema.Struct({
  bot: BotProfile,
  homeProjectId: ProjectId,
  chats: Schema.Array(BotChat),
  grants: Schema.Array(BotProjectGrant),
  tidyStatus: Schema.optionalKey(
    Schema.Literals(["off", "manual", "review", "auto", "paused", "expired"]),
  ),
});
export type BotDetail = typeof BotDetail.Type;

export const BotGroupId = TrimmedNonEmptyString.pipe(Schema.brand("BotGroupId"));
export type BotGroupId = typeof BotGroupId.Type;
export const BotRoomId = TrimmedNonEmptyString.pipe(Schema.brand("BotRoomId"));
export type BotRoomId = typeof BotRoomId.Type;
export const BotPostId = TrimmedNonEmptyString.pipe(Schema.brand("BotPostId"));
export type BotPostId = typeof BotPostId.Type;

const BotGroupName = TrimmedNonEmptyString.check(Schema.isMaxLength(80));
export const BotRoomReply = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("mention-only") }),
  Schema.Struct({ mode: Schema.Literal("everyone") }),
  Schema.Struct({ mode: Schema.Literal("designated"), botId: BotId }),
]);
export type BotRoomReply = typeof BotRoomReply.Type;

const BotGroupSettings = {
  name: BotGroupName,
  botIds: Schema.Array(BotId).check(Schema.isMaxLength(20)),
  defaultReply: BotRoomReply,
  maxRounds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })),
  maxReplies: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })),
};
export const BotGroup = Schema.Struct({
  id: BotGroupId,
  ...BotGroupSettings,
});
export type BotGroup = typeof BotGroup.Type;

export const BotGroupSaveInput = Schema.Struct({
  commandId: CommandId,
  groupId: Schema.optionalKey(BotGroupId),
  ...BotGroupSettings,
});
export type BotGroupSaveInput = typeof BotGroupSaveInput.Type;

export const BotRoom = Schema.Struct({
  id: BotRoomId,
  groupId: BotGroupId,
  name: BotGroupName,
});
export type BotRoom = typeof BotRoom.Type;

export const BotRoomCreateInput = Schema.Struct({
  commandId: CommandId,
  groupId: BotGroupId,
  name: BotGroupName,
});
export type BotRoomCreateInput = typeof BotRoomCreateInput.Type;

export const BotRoomPost = Schema.Struct({
  id: BotPostId,
  rootId: BotPostId,
  author: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("owner") }),
    Schema.Struct({
      kind: Schema.Literal("remote"),
      name: TrimmedNonEmptyString,
      botId: BotId,
      peerId: TrimmedNonEmptyString,
      publicationId: TrimmedNonEmptyString,
      requestId: TrimmedNonEmptyString,
    }),
    Schema.Struct({
      kind: Schema.Literal("bot"),
      botId: BotId,
      name: BotDisplayName,
      threadId: ThreadId,
    }),
  ]),
  text: Schema.String,
  attachments: Schema.Array(ChatAttachment),
  unresolvedMentions: Schema.Array(Schema.String),
  createdAt: IsoDateTime,
});
export type BotRoomPost = typeof BotRoomPost.Type;

export const BotRoomRoot = Schema.Struct({
  id: BotPostId,
  status: Schema.Literals(["active", "paused", "ended", "stopped"]),
  reason: Schema.NullOr(Schema.String),
});
export type BotRoomRoot = typeof BotRoomRoot.Type;

export const BotRoomsSnapshot = Schema.Struct({
  groups: Schema.Array(BotGroup),
  rooms: Schema.Array(BotRoom),
});
export type BotRoomsSnapshot = typeof BotRoomsSnapshot.Type;

export const BotRoomLookupInput = Schema.Struct({
  roomId: BotRoomId,
  before: Schema.optionalKey(BotPostId),
  after: Schema.optionalKey(BotPostId),
  rootId: Schema.optionalKey(BotPostId),
});
export type BotRoomLookupInput = typeof BotRoomLookupInput.Type;
export const BotRoomDetail = Schema.Struct({
  room: BotRoom,
  posts: Schema.Array(BotRoomPost),
  roots: Schema.Array(BotRoomRoot),
  pausedRoots: Schema.Array(BotRoomRoot),
  nextCursor: Schema.NullOr(BotPostId),
});
export type BotRoomDetail = typeof BotRoomDetail.Type;

export const BotRoomPostInput = Schema.Struct({
  roomId: BotRoomId,
  commandId: CommandId,
  text: Schema.String.check(Schema.isMaxLength(50_000)),
  attachments: Schema.Array(ChatAttachment),
});
export type BotRoomPostInput = typeof BotRoomPostInput.Type;

export const BotRoomRootInput = Schema.Struct({
  roomId: BotRoomId,
  rootId: BotPostId,
  action: Schema.Literals(["continue", "end"]),
});
export type BotRoomRootInput = typeof BotRoomRootInput.Type;

export class BotError extends Schema.TaggedError<BotError>()("BotError", {
  reason: Schema.Literals([
    "disabled",
    "not-found",
    "paused",
    "forbidden",
    "invalid",
    "conflict",
    "unavailable",
  ]),
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}
