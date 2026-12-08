import * as Schema from "effect/Schema";
import {
  AuthFilesystemReadScope,
  AuthTerminalReadScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  type AuthEnvironmentScope,
} from "./auth.ts";

export const PersonalNetworkStatus = Schema.Struct({
  configured: Schema.Boolean,
  enabled: Schema.Boolean,
  running: Schema.Boolean,
  role: Schema.NullOr(Schema.Literals(["member", "gateway"])),
  environmentId: Schema.NullOr(Schema.String),
  connectedPeerIds: Schema.Array(Schema.String),
  peerIds: Schema.Array(Schema.String),
  problem: Schema.NullOr(Schema.String),
});
export type PersonalNetworkStatus = typeof PersonalNetworkStatus.Type;

export const PersonalNetworkSetEnabledInput = Schema.Struct({ enabled: Schema.Boolean });
export type PersonalNetworkSetEnabledInput = typeof PersonalNetworkSetEnabledInput.Type;

const Role = Schema.Literals(["member", "gateway"]);
const Id = Schema.String.check(Schema.isMaxLength(256));
const Pin = Schema.String.check(Schema.isMaxLength(256));
const Bundle = Schema.String.check(
  Schema.isMaxLength(24 * 1024),
  Schema.makeFilter((value) => new TextEncoder().encode(value).byteLength <= 24 * 1024),
);
const Endpoint = Schema.Struct({
  host: Schema.String.check(Schema.isMaxLength(253)),
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
});

const JoinCapsule = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16 * 1024));
export const PersonalNetworkJoinAction = Schema.Union([
  Schema.Struct({ type: Schema.Literal("create"), advertisedHost: Endpoint.fields.host }),
  Schema.Struct({ type: Schema.Literal("inspect"), capsule: JoinCapsule }),
  Schema.Struct({ type: Schema.Literal("join"), capsule: JoinCapsule, expectedGatewayPin: Pin }),
  Schema.Struct({ type: Schema.Literal("approve"), requestDigest: Pin, expectedMemberPin: Pin }),
  Schema.Struct({ type: Schema.Literal("deny"), requestDigest: Pin }),
  Schema.Struct({ type: Schema.Literal("cancel") }),
]);
export type PersonalNetworkJoinAction = typeof PersonalNetworkJoinAction.Type;
export const PersonalNetworkJoinResult = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.NullOr(Schema.String),
  capsule: Schema.NullOr(JoinCapsule),
  gateway: Schema.NullOr(Schema.Struct({ id: Id, pin: Pin, host: Endpoint.fields.host })),
});
export type PersonalNetworkJoinResult = typeof PersonalNetworkJoinResult.Type;

export const PersonalNetworkMembers = Schema.Struct({
  httpAccessAllowed: Schema.optionalKey(Schema.Boolean),
  members: Schema.Array(
    Schema.Struct({
      id: Id,
      role: Role,
      connected: Schema.Boolean,
      nativeRoute: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  pending: Schema.Array(
    Schema.Struct({
      memberId: Id,
      memberPin: Pin,
      requestDigest: Pin,
      expiresAt: Schema.Number,
    }),
  ),
  joining: Schema.NullOr(
    Schema.Struct({
      gatewayId: Id,
      memberPin: Pin,
      state: Schema.Literals(["waiting", "failed"]),
      message: Schema.NullOr(Schema.String),
    }),
  ),
  running: Schema.Boolean,
});
export type PersonalNetworkMembers = typeof PersonalNetworkMembers.Type;

export const PersonalNetworkIdentity = Schema.Struct({
  id: Id,
  pin: Pin,
  role: Role,
  enabled: Schema.Boolean,
  peerIds: Schema.Array(Id),
});
export type PersonalNetworkIdentity = typeof PersonalNetworkIdentity.Type;

export const PersonalNetworkEnrollmentAction = Schema.Union([
  Schema.Struct({ type: Schema.Literal("init"), role: Role, listen: Schema.optionalKey(Endpoint) }),
  Schema.Struct({ type: Schema.Literal("invite"), memberId: Id, dialer: Role, endpoint: Endpoint }),
  Schema.Struct({ type: Schema.Literal("request"), bundle: Bundle, expectedPeerPin: Pin }),
  Schema.Struct({ type: Schema.Literal("approve"), bundle: Bundle, expectedPeerPin: Pin }),
  Schema.Struct({ type: Schema.Literal("finish"), bundle: Bundle }),
  Schema.Struct({ type: Schema.Literal("remove"), peerId: Id }),
]);
export type PersonalNetworkEnrollmentAction = typeof PersonalNetworkEnrollmentAction.Type;

export const PersonalNetworkEnrollmentResult = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.NullOr(Schema.String),
  identity: Schema.NullOr(PersonalNetworkIdentity),
  bundle: Schema.NullOr(Bundle),
});
export type PersonalNetworkEnrollmentResult = typeof PersonalNetworkEnrollmentResult.Type;

const WebId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));
const WebBundle = Schema.String.check(
  Schema.isMaxLength(8 * 1024),
  Schema.makeFilter((value) => new TextEncoder().encode(value).byteLength <= 8 * 1024),
);
const WebCursor = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const PersonalNetworkProxyPermission = Schema.Literals([
  "sessions.list",
  "files.read",
  "terminals.list",
]);
export type PersonalNetworkProxyPermission = typeof PersonalNetworkProxyPermission.Type;
const ProxyProjectId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
export const PersonalNetworkProxyPolicy = Schema.Struct({
  projectId: ProxyProjectId,
  permissions: Schema.Array(PersonalNetworkProxyPermission).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(3),
    Schema.makeFilter((xs) => new Set(xs).size === xs.length),
  ),
});
export type PersonalNetworkProxyPolicy = typeof PersonalNetworkProxyPolicy.Type;
export const PersonalNetworkProxyOperation = Schema.Union([
  Schema.Struct({ type: Schema.Literal("sessions.list"), projectId: ProxyProjectId }),
  Schema.Struct({
    type: Schema.Literal("files.read"),
    projectId: ProxyProjectId,
    relativePath: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  }),
  Schema.Struct({ type: Schema.Literal("terminals.list"), projectId: ProxyProjectId }),
]);
export type PersonalNetworkProxyOperation = typeof PersonalNetworkProxyOperation.Type;
export function permitsPersonalNetworkProxyOperation(
  policy: PersonalNetworkProxyPolicy,
  operation: PersonalNetworkProxyOperation,
) {
  return policy.projectId === operation.projectId && policy.permissions.includes(operation.type);
}

export const PersonalNetworkWebAccessInput = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("request"),
    targetId: WebId,
    managed: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("approve"),
    request: WebBundle,
    expectedEntryId: WebId,
    policy: Schema.optionalKey(PersonalNetworkProxyPolicy),
  }),
  Schema.Struct({ type: Schema.Literal("activate"), requestId: WebId, approval: WebBundle }),
  Schema.Struct({ type: Schema.Literal("revoke"), grantId: WebId }),
  Schema.Struct({ type: Schema.Literal("list") }),
]);
export type PersonalNetworkWebAccessInput = typeof PersonalNetworkWebAccessInput.Type;

export const PersonalNetworkWebAccessResult = Schema.Struct({
  ok: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  bundle: Schema.NullOr(WebBundle),
  grants: Schema.Array(
    Schema.Struct({
      id: WebId,
      entryId: WebId,
      targetId: WebId,
      state: Schema.Literals(["pending", "active", "approved"]),
      expiresAt: Schema.Number,
      managed: Schema.optionalKey(Schema.Boolean),
      policy: Schema.optionalKey(PersonalNetworkProxyPolicy),
    }),
  ),
});
export type PersonalNetworkWebAccessResult = typeof PersonalNetworkWebAccessResult.Type;

export const PersonalNetworkWebProjectsInput = Schema.Struct({
  grantId: WebId,
  operation: Schema.Union([
    PersonalNetworkProxyOperation,
    Schema.Struct({ type: Schema.Literal("list"), cursor: WebCursor }),
    Schema.Struct({ type: Schema.Literal("read"), projectId: WebId }),
    Schema.Struct({
      type: Schema.Literal("rename"),
      projectId: WebId,
      title: Schema.String,
      commandId: WebId,
    }),
  ]),
});
export type PersonalNetworkWebProjectsInput = typeof PersonalNetworkWebProjectsInput.Type;

export function personalNetworkOperationScopes(
  operation: PersonalNetworkWebProjectsInput["operation"],
): readonly AuthEnvironmentScope[] {
  switch (operation.type) {
    case "rename":
      return [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    case "files.read":
      return [AuthOrchestrationReadScope, AuthFilesystemReadScope];
    case "terminals.list":
      return [AuthOrchestrationReadScope, AuthTerminalReadScope];
    case "sessions.list":
    case "read":
    case "list":
      return [AuthOrchestrationReadScope];
  }
}

export const PersonalNetworkWebProjectsResult = Schema.Struct({
  ok: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  projects: Schema.Array(Schema.Struct({ id: WebId, title: Schema.String })).check(
    Schema.isMaxLength(8),
  ),
  nextCursor: Schema.NullOr(WebCursor),
  entries: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ id: WebId, label: Schema.String.check(Schema.isMaxLength(256)) }),
    ).check(Schema.isMaxLength(8)),
  ),
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024))),
  truncated: Schema.optionalKey(Schema.Boolean),
});
export type PersonalNetworkWebProjectsResult = typeof PersonalNetworkWebProjectsResult.Type;
