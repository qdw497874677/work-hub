import * as Schema from "effect/Schema";
import {
  CommandId,
  IsoDateTime,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { BotId } from "./bot.ts";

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
  operation: Operation,
  text: Text,
  acceptance: Schema.NullOr(Criteria),
};
export const BotRemotePayload = Schema.Struct(RequestFields);
export type BotRemotePayload = typeof BotRemotePayload.Type;
const State = Schema.Literals([
  "pending",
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
  canRetry: Schema.Boolean,
  state: Schema.Union([State, Schema.Literals(["queued", "uncertain", "stopping", "accepted"])]),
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
    decision: Schema.Literals(["deny", "once", "always"]),
  }),
  Schema.Struct({
    type: Schema.Literal("send"),
    ...Peer,
    commandId: CommandId,
    sourceBotId: BotId,
    publicationId: Token,
    operation: Operation,
    text: Text,
    acceptance: Schema.NullOr(Criteria),
    queueIfOffline: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literals(["stop", "accept", "retry"]), ...RequestRef }),
]);
export type BotRemoteAction = typeof BotRemoteAction.Type;
