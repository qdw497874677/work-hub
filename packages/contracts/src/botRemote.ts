import * as Schema from "effect/Schema";
import {
  CommandId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { BotId, BotRoomId } from "./bot.ts";
import { AgentChatFileAttachment, ChatFileAttachment } from "./chatAttachment.ts";

export const BOT_REMOTE_FILE_BYTES = 256 * 1024;
export const BOT_REMOTE_CHUNK_BYTES = 3072;
const BOT_REMOTE_FILE_EXTENSIONS = ["txt", "md", "json", "csv", "pdf"] as const;
const remoteFileMimeTypes = {
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  pdf: "application/pdf",
};

export function botRemoteFileMimeType(name: string) {
  if (
    name.length > 255 ||
    name !== name.trim() ||
    /[/\\:\p{Cc}\p{Cf}]/u.test(name) ||
    name.lastIndexOf(".") <= 0
  )
    return undefined;
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  const key = BOT_REMOTE_FILE_EXTENSIONS.find((value) => value === extension);
  return key ? remoteFileMimeTypes[key] : undefined;
}
export const BotRemoteFile = Schema.Struct({
  name: AgentChatFileAttachment.fields.name,
  mimeType: AgentChatFileAttachment.fields.mimeType,
  sizeBytes: PositiveInt.check(Schema.isLessThanOrEqualTo(BOT_REMOTE_FILE_BYTES)),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});
export type BotRemoteFile = typeof BotRemoteFile.Type;

const Token = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const Label = TrimmedNonEmptyString.check(Schema.isMaxLength(80));
const Text = TrimmedNonEmptyString.check(Schema.isMaxLength(2000));
const Criteria = TrimmedNonEmptyString.check(Schema.isMaxLength(500));
const Operation = Schema.Literals(["consult", "delegate"]);
const Peer = { peerId: Token, authority: Token };
export const BotRemotePeer = Schema.Struct({
  ...Peer,
  connected: Schema.Boolean,
});
export type BotRemotePeer = typeof BotRemotePeer.Type;
export const BotRemoteListing = Schema.Struct({
  publicationId: Token,
  botId: BotId,
  label: Label,
});
export type BotRemoteListing = typeof BotRemoteListing.Type;
export const BotRemotePublication = Schema.Struct({
  ...Peer,
  ...BotRemoteListing.fields,
  projectId: ProjectId,
});
export type BotRemotePublication = typeof BotRemotePublication.Type;
export const BotRemoteGrant = Schema.Struct({
  ...Peer,
  grantId: Token,
  publicationId: Token,
  sourceBotId: BotId,
  sourceLabel: Label,
  operation: Operation,
});
export type BotRemoteGrant = typeof BotRemoteGrant.Type;

const RequestFields = {
  sourceBotId: BotId,
  sourceLabel: Label,
  publicationId: Token,
  operation: Schema.Literals(["consult", "delegate", "handoff"]),
  text: Text,
  acceptance: Schema.NullOr(Criteria),
  file: Schema.optionalKey(BotRemoteFile),
};
export const BotRemotePayload = Schema.Struct(RequestFields);
export type BotRemotePayload = typeof BotRemotePayload.Type;
const State = Schema.Literals([
  "pending",
  "consented",
  "transferring",
  "running",
  "completed",
  "stopped",
  "failed",
  "denied",
  "revoked-running",
  "revoked",
]);
const RequestRef = { requestId: Token, digest: Token };
export const BotRemotePacket = Schema.Union([
  Schema.Struct({ type: Schema.Literal("directory"), cursor: Schema.NullOr(Token) }),
  Schema.Struct({ type: Schema.Literal("submit"), ...RequestRef, payload: BotRemotePayload }),
  Schema.Struct({
    type: Schema.Literal("chunk"),
    ...RequestRef,
    offset: NonNegativeInt.check(Schema.isLessThan(BOT_REMOTE_FILE_BYTES)),
    data: Schema.String.check(
      Schema.isMinLength(4),
      Schema.isMaxLength((BOT_REMOTE_CHUNK_BYTES * 4) / 3),
    ),
  }),
  Schema.Struct({ type: Schema.Literals(["status", "stop"]), ...RequestRef }),
]);
export type BotRemotePacket = typeof BotRemotePacket.Type;
export const BotRemoteResponse = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("directory"),
    entries: Schema.Array(BotRemoteListing).check(Schema.isMaxLength(16)),
    cursor: Schema.NullOr(Token),
  }),
  Schema.Struct({
    type: Schema.Literal("receipt"),
    ...RequestRef,
    state: Schema.Union([State, Schema.Literal("missing")]),
    nextOffset: Schema.optionalKey(
      NonNegativeInt.check(Schema.isLessThanOrEqualTo(BOT_REMOTE_FILE_BYTES)),
    ),
    reply: Schema.NullOr(Text),
    threadId: Schema.NullOr(ThreadId),
  }),
]);
export type BotRemoteResponse = typeof BotRemoteResponse.Type;

const Entry = {
  ...Peer,
  ...RequestRef,
  ...RequestFields,
  targetBotId: BotId,
  targetLabel: Label,
  createdAt: IsoDateTime,
  threadId: Schema.NullOr(ThreadId),
  reply: Schema.NullOr(Text),
};
export const BotRemoteIncoming = Schema.Struct({
  ...Entry,
  projectId: ProjectId,
  state: State,
});
export type BotRemoteIncoming = typeof BotRemoteIncoming.Type;
export const BotRemoteOutgoing = Schema.Struct({
  ...Entry,
  originThreadId: Schema.optionalKey(ThreadId),
  originRoomId: Schema.optionalKey(BotRoomId),
  canRetry: Schema.Boolean,
  state: Schema.Union([
    State,
    Schema.Literals(["queued", "uncertain", "stopping", "accepted", "transferred"]),
  ]),
});
export type BotRemoteOutgoing = typeof BotRemoteOutgoing.Type;
export const BotRemoteSnapshot = Schema.Struct({
  peers: Schema.Array(BotRemotePeer),
  directory: Schema.Array(Schema.Struct({ ...Peer, ...BotRemoteListing.fields })),
  publications: Schema.Array(BotRemotePublication),
  grants: Schema.Array(BotRemoteGrant),
  incoming: Schema.Array(BotRemoteIncoming),
  outgoing: Schema.Array(BotRemoteOutgoing),
});
export type BotRemoteSnapshot = typeof BotRemoteSnapshot.Type;
const SendFields = {
  ...Peer,
  commandId: CommandId,
  sourceBotId: BotId,
  publicationId: Token,
  text: Text,
  queueIfOffline: Schema.Boolean,
};
export const BotRemoteAction = Schema.Union([
  Schema.Struct({ type: Schema.Literal("read"), pendingOnly: Schema.optional(Schema.Boolean) }),
  Schema.Struct({ type: Schema.Literal("refresh"), ...Peer }),
  Schema.Struct({ type: Schema.Literal("publish"), ...Peer, botId: BotId, projectId: ProjectId }),
  Schema.Struct({ type: Schema.Literal("unpublish"), publicationId: Token }),
  Schema.Struct({ type: Schema.Literal("revoke"), grantId: Token }),
  Schema.Struct({
    type: Schema.Literal("decide"),
    ...Peer,
    ...RequestRef,
    decision: Schema.Literals(["deny", "once", "always", "file-once", "handoff-once"]),
  }),
  Schema.Struct({
    type: Schema.Literals(["send", "send-file"]),
    ...SendFields,
    operation: Operation,
    acceptance: Schema.NullOr(Criteria),
    attachment: Schema.optionalKey(ChatFileAttachment),
  }),
  Schema.Struct({
    type: Schema.Literal("room-consult"),
    ...SendFields,
    roomId: BotRoomId,
    operation: Schema.Literal("consult"),
    acceptance: Schema.Null,
  }),
  Schema.Struct({
    type: Schema.Literal("offer-handoff"),
    ...SendFields,
    threadId: ThreadId,
    expectedProjectId: ProjectId,
    expectedRevision: NonNegativeInt,
    operation: Schema.Literal("handoff"),
    acceptance: Criteria,
  }),
  Schema.Struct({ type: Schema.Literals(["stop", "accept", "retry"]), ...RequestRef }),
]);
export type BotRemoteAction = typeof BotRemoteAction.Type;
