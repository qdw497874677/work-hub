// oxlint-disable effecttsgo/node-builtin-import -- Validate network address literals without resolving them and create enrollment exchange IDs.
import * as NodeNet from "node:net";
import * as NodeCrypto from "node:crypto";
import { PersonalClusterJoinFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  bundleDigest,
  certificatePin,
  structuralCertificatePin,
  signBundle,
  verifyBundle,
} from "./enrollmentCrypto.ts";

const Id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/));
const Pin = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/));
const Digest = Pin;
const Cert = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8192));
const Bundle = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16384));
const Endpoint = Schema.Struct({
  host: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9:.-]{1,253}$/)),
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
});
const Role = Schema.Literals(["gateway", "member"]);
const Dialer = Schema.Literals(["gateway", "member"]);
const Time = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const Peer = Schema.Struct({
  id: Id,
  role: Role,
  pin: Pin,
  cert: Cert,
  dial: Schema.optionalKey(Endpoint),
});
const Invitation = Schema.Struct({
  exchangeId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
  gatewayId: Id,
  gatewayRole: Schema.Literal("gateway"),
  gatewayPin: Pin,
  memberId: Id,
  memberRole: Schema.Literal("member"),
  dialer: Dialer,
  endpoint: Endpoint,
  issuedAt: Time,
  expiresAt: Time,
});
const Request = Schema.Struct({
  ...Invitation.fields,
  memberPin: Pin,
  inviteDigest: Digest,
  requestId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
});
const Approval = Schema.Struct({ ...Request.fields, requestDigest: Digest });
const Pending = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("invite"), memberId: Id, bundle: Bundle, expiresAt: Time }),
  Schema.Struct({
    kind: Schema.Literal("request"),
    gatewayId: Id,
    gatewayCert: Cert,
    gatewayPin: Pin,
    inviteDigest: Digest,
    bundle: Bundle,
    expiresAt: Time,
  }),
]);
const Completed = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("approved"),
    peerId: Id,
    inviteDigest: Digest,
    requestDigest: Digest,
    inviteBundle: Bundle,
    bundle: Bundle,
    expiresAt: Time,
  }),
  Schema.Struct({
    kind: Schema.Literal("finished"),
    peerId: Id,
    inviteDigest: Digest,
    approvalDigest: Digest,
    requestBundle: Bundle,
    expiresAt: Time,
  }),
]);
export const EnrollmentRoster = Schema.Struct({
  version: Schema.Literal(2),
  id: Id,
  cert: Cert,
  role: Role,
  enabled: Schema.Boolean,
  listen: Schema.optionalKey(Endpoint),
  peers: Schema.Array(Peer).check(Schema.isMaxLength(64)),
  pending: Schema.Array(Pending).check(Schema.isMaxLength(8)),
  completed: Schema.Array(Completed).check(Schema.isMaxLength(32)),
});
export type EnrollmentRoster = typeof EnrollmentRoster.Type;
export const EnrollmentAction = Schema.Union([
  Schema.Struct({ type: Schema.Literal("listen"), listen: Endpoint }),
  Schema.Struct({ type: Schema.Literal("init"), role: Role, listen: Schema.optionalKey(Endpoint) }),
  Schema.Struct({
    type: Schema.Literal("invite"),
    memberId: Id,
    dialer: Dialer,
    endpoint: Endpoint,
  }),
  Schema.Struct({ type: Schema.Literal("request"), bundle: Bundle, expectedPeerPin: Pin }),
  Schema.Struct({ type: Schema.Literal("approve"), bundle: Bundle, expectedPeerPin: Pin }),
  Schema.Struct({ type: Schema.Literal("finish"), bundle: Bundle }),
  Schema.Struct({ type: Schema.Literal("discard"), inviteDigest: Digest }),
  Schema.Struct({ type: Schema.Literal("remove"), peerId: Id }),
  Schema.Struct({ type: Schema.Literal("retire-gateway") }),
]);
export type EnrollmentAction = typeof EnrollmentAction.Type;

const strict = { onExcessProperty: "error" } as const;
const decodeRoster = Schema.decodeUnknownSync(EnrollmentRoster);
const decodeAction = Schema.decodeUnknownSync(EnrollmentAction);
const decodeInvite = Schema.decodeUnknownSync(Invitation);
const decodeRequest = Schema.decodeUnknownSync(Request);
const decodeApproval = Schema.decodeUnknownSync(Approval);
const decodeBundle = Schema.decodeSync(Bundle);
const decodeId = Schema.decodeSync(Id);
const decodeCert = Schema.decodeSync(Cert);
const decodeTime = Schema.decodeSync(Time);
const TTL = 10 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 30_000;
const MAX_ROSTER_BYTES = 512 * 1024;

export class NetworkEnrollmentError extends Schema.TaggedError<NetworkEnrollmentError>()(
  "NetworkEnrollmentError",
  { message: Schema.String, reason: Schema.optionalKey(PersonalClusterJoinFailure) },
) {}
export const isEnrollmentError = Schema.is(NetworkEnrollmentError);

function invalid(message: string): never {
  throw new NetworkEnrollmentError({ message: `Enrollment: ${message}` });
}
function validateEndpoint(endpoint: typeof Endpoint.Type) {
  const host = endpoint.host;
  if (NodeNet.isIP(host)) return;
  if (
    /^[0-9.]+$/.test(host) ||
    !host.split(".").every((part) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(part))
  )
    invalid("invalid host");
}
function validateRoster(state: EnrollmentRoster): EnrollmentRoster {
  const localPin = structuralCertificatePin(state.cert);
  const ids = new Set([state.id]);
  const pins = new Set([localPin]);
  if (state.listen) validateEndpoint(state.listen);
  if (state.role === "member" && state.peers.length > 1)
    invalid("member can have only one gateway");
  for (const peer of state.peers) {
    if (peer.dial) validateEndpoint(peer.dial);
    if (
      ids.has(peer.id) ||
      pins.has(peer.pin) ||
      structuralCertificatePin(peer.cert) !== peer.pin ||
      peer.role === state.role
    )
      invalid("invalid peer identity");
    if (!peer.dial && !state.listen) invalid("peer requires a listener or dial address");
    ids.add(peer.id);
    pins.add(peer.pin);
  }
  if (Buffer.byteLength(JSON.stringify(state)) > MAX_ROSTER_BYTES) invalid("roster too large");
  return state;
}
export function decodeEnrollmentRoster(raw: string): EnrollmentRoster {
  if (Buffer.byteLength(raw) > MAX_ROSTER_BYTES) invalid("roster too large");
  return validateRoster(decodeRoster(JSON.parse(raw), strict));
}
export function checkInvitationTime(
  { issuedAt, expiresAt }: { issuedAt: number; expiresAt: number },
  now: number,
) {
  if (expiresAt <= issuedAt || expiresAt - issuedAt > TTL) invalid("invalid invitation duration");
  // The center also issues a fresh signed bundle at redemption. Only its start can be ahead.
  if (issuedAt - now > MAX_CLOCK_SKEW_MS)
    throw new NetworkEnrollmentError({
      message: "Enrollment: check device clocks",
      reason: "clock-skew",
    });
  if (now >= expiresAt)
    throw new NetworkEnrollmentError({
      message: "Enrollment: invitation expired",
      reason: "expired",
    });
}
function checkedTime(payload: typeof Invitation.Type, now: number) {
  validateEndpoint(payload.endpoint);
  checkInvitationTime(payload, now);
  if (payload.gatewayId === payload.memberId) invalid("duplicate identity");
}
function sign(
  kind: "invite" | "request" | "approval",
  payload: object,
  local: { cert: string; key: string },
): string {
  const bundle = signBundle(kind, payload, local.cert, local.key);
  decodeBundle(bundle);
  return bundle;
}
function output(state: EnrollmentRoster, restart: boolean, bundle?: string) {
  return {
    state: validateRoster(decodeRoster(state, strict)),
    ...(bundle === undefined ? {} : { bundle }),
    restart,
  };
}

export function applyEnrollment(
  input: EnrollmentRoster | null,
  local: { id: string; cert: string; key: string },
  inputAction: EnrollmentAction,
  now: number,
): { state: EnrollmentRoster; bundle?: string; restart: boolean } {
  const action = decodeAction(inputAction, strict);
  decodeId(local.id);
  decodeCert(local.cert);
  decodeTime(now);
  const localPin =
    action.type === "remove" || action.type === "discard" || action.type === "retire-gateway"
      ? structuralCertificatePin(local.cert)
      : certificatePin(local.cert);
  if (action.type === "init") {
    if (input !== null) {
      const previous = validateRoster(decodeRoster(input, strict));
      if (
        action.role !== "gateway" ||
        previous.role !== "member" ||
        previous.enabled ||
        previous.peers.length ||
        previous.pending.some((item) => item.expiresAt > now) ||
        previous.id !== local.id ||
        previous.cert !== local.cert
      )
        invalid("roster already exists");
    }
    return output(
      {
        version: 2,
        id: local.id,
        cert: local.cert,
        role: action.role,
        enabled: false,
        ...(action.listen && { listen: action.listen }),
        peers: [],
        pending: [],
        completed: [],
      },
      false,
    );
  }
  if (input === null) invalid("roster not initialized");
  const state = validateRoster(decodeRoster(input, strict));
  if (state.id !== local.id || state.cert !== local.cert) invalid("local identity mismatch");
  const pending = state.pending.filter((item) => item.expiresAt > now);
  const completed = state.completed.filter((item) => item.expiresAt > now);
  if (action.type === "retire-gateway") {
    if (state.role !== "gateway" || state.peers.length || pending.length || completed.length)
      invalid("gateway must have no peers or active enrollments before retiring");
    return output(
      {
        version: 2,
        id: state.id,
        cert: state.cert,
        role: "member",
        enabled: false,
        peers: [],
        pending: [],
        completed: [],
      },
      true,
    );
  }
  if (action.type === "discard") {
    return output(
      {
        ...state,
        pending: pending.filter(
          (item) =>
            (item.kind === "invite" ? bundleDigest(item.bundle) : item.inviteDigest) !==
            action.inviteDigest,
        ),
        completed,
      },
      false,
    );
  }
  if (action.type === "listen") {
    if (state.role !== "gateway") invalid("only gateway can change listener");
    validateEndpoint(action.listen);
    if (state.listen?.host === action.listen.host && state.listen.port === action.listen.port)
      return output(state, false);
    return output({ ...state, listen: action.listen, pending: [], completed: [] }, true);
  }
  if (action.type === "remove") {
    if (!state.peers.some((p) => p.id === action.peerId)) invalid("peer not found");
    return output(
      {
        ...state,
        peers: state.peers.filter((p) => p.id !== action.peerId),
        completed: completed.filter((c) => c.peerId !== action.peerId),
        pending: pending.filter(
          (p) => (p.kind === "invite" ? p.memberId : p.gatewayId) !== action.peerId,
        ),
        enabled: state.role === "member" ? false : state.enabled,
      },
      true,
    );
  }
  if (action.type === "invite") {
    validateEndpoint(action.endpoint);
    if (state.role !== "gateway") invalid("only gateway can invite");
    if (action.memberId === state.id) invalid("duplicate identity");
    if (state.peers.some((p) => p.id === action.memberId)) {
      const done = completed.findLast((c) => c.kind === "approved" && c.peerId === action.memberId);
      if (!done || done.kind !== "approved") invalid("duplicate identity");
      const invitation = decodeInvite(verifyBundle("invite", done.inviteBundle).payload, strict);
      if (
        invitation.dialer !== action.dialer ||
        invitation.endpoint.host !== action.endpoint.host ||
        invitation.endpoint.port !== action.endpoint.port
      )
        invalid("approved invitation differs");
      return output({ ...state, pending, completed }, false, done.inviteBundle);
    }
    if (action.dialer === "member" && !state.listen) invalid("gateway has no listener");
    const existing = pending.find((p) => p.kind === "invite" && p.memberId === action.memberId);
    if (existing) {
      const invitation = decodeInvite(verifyBundle("invite", existing.bundle).payload, strict);
      if (
        invitation.dialer !== action.dialer ||
        invitation.endpoint.host !== action.endpoint.host ||
        invitation.endpoint.port !== action.endpoint.port
      )
        invalid("pending invitation differs");
      return output({ ...state, pending, completed }, false, existing.bundle);
    }
    if (pending.length >= 8 || completed.length >= 32) invalid("enrollment capacity reached");
    const payload = {
      exchangeId: NodeCrypto.randomBytes(16).toString("hex"),
      gatewayId: state.id,
      gatewayRole: "gateway" as const,
      gatewayPin: localPin,
      memberId: action.memberId,
      memberRole: "member" as const,
      dialer: action.dialer,
      endpoint: action.endpoint,
      issuedAt: now,
      expiresAt: now + TTL,
    };
    const bundle = sign("invite", payload, local);
    if (completed.some((c) => c.inviteDigest === bundleDigest(bundle)))
      invalid("invitation already used");
    return output(
      {
        ...state,
        completed,
        pending: [
          ...pending,
          { kind: "invite", memberId: action.memberId, bundle, expiresAt: payload.expiresAt },
        ],
      },
      false,
      bundle,
    );
  }
  if (action.type === "request") {
    if (state.role !== "member") invalid("only member can request");
    const signed = verifyBundle("invite", action.bundle);
    const invite = decodeInvite(signed.payload, strict);
    validateEndpoint(invite.endpoint);
    if (
      signed.pin !== action.expectedPeerPin ||
      signed.pin !== invite.gatewayPin ||
      invite.memberId !== state.id ||
      invite.gatewayId === state.id ||
      signed.pin === localPin
    )
      invalid("invitation identity mismatch");
    if (invite.dialer === "gateway" && !state.listen) invalid("member has no listener");
    const inviteDigest = bundleDigest(action.bundle);
    checkedTime(invite, now);
    const done = completed.find((c) => c.kind === "finished" && c.inviteDigest === inviteDigest);
    if (done && done.kind === "finished") {
      if (
        !state.peers.some(
          (p) => p.id === done.peerId && p.cert === signed.cert && p.pin === signed.pin,
        )
      )
        invalid("membership has been removed");
      return output({ ...state, pending, completed }, false, done.requestBundle);
    }
    if (completed.some((c) => c.inviteDigest === inviteDigest)) invalid("invitation already used");
    const existing = pending.find((p) => p.kind === "request");
    if (existing) {
      if (
        existing.kind !== "request" ||
        existing.inviteDigest !== inviteDigest ||
        existing.gatewayCert !== signed.cert
      )
        invalid("another request is pending");
      return output({ ...state, pending, completed }, false, existing.bundle);
    }
    if (state.peers.length || pending.length >= 8 || completed.length >= 32)
      invalid("enrollment capacity reached");
    const bundle = sign(
      "request",
      {
        ...invite,
        memberPin: localPin,
        inviteDigest,
        requestId: NodeCrypto.randomBytes(16).toString("hex"),
      },
      local,
    );
    return output(
      {
        ...state,
        completed,
        pending: [
          ...pending,
          {
            kind: "request",
            gatewayId: invite.gatewayId,
            gatewayCert: signed.cert,
            gatewayPin: signed.pin,
            inviteDigest,
            bundle,
            expiresAt: invite.expiresAt,
          },
        ],
      },
      false,
      bundle,
    );
  }
  if (action.type === "approve") {
    if (state.role !== "gateway") invalid("only gateway can approve");
    const signed = verifyBundle("request", action.bundle);
    const request = decodeRequest(signed.payload, strict);
    if (
      signed.pin !== action.expectedPeerPin ||
      signed.pin !== request.memberPin ||
      request.gatewayId !== state.id ||
      request.gatewayPin !== localPin ||
      signed.pin === localPin ||
      request.memberId === state.id
    )
      invalid("request identity mismatch");
    const requestDigest = bundleDigest(action.bundle);
    checkedTime(request, now);
    const done = completed.find((c) => c.kind === "approved" && c.requestDigest === requestDigest);
    if (done && done.kind === "approved") {
      if (!state.peers.some((p) => p.id === done.peerId && p.pin === signed.pin))
        invalid("approval has been removed");
      return output({ ...state, pending, completed }, false, done.bundle);
    }
    if (completed.some((c) => c.inviteDigest === request.inviteDigest))
      invalid("invitation already used");
    const original = pending.find(
      (p) => p.kind === "invite" && bundleDigest(p.bundle) === request.inviteDigest,
    );
    if (!original || original.kind !== "invite") invalid("invitation not pending");
    const invitation = decodeInvite(verifyBundle("invite", original.bundle).payload, strict);
    const {
      memberPin: _memberPin,
      inviteDigest: _inviteDigest,
      requestId: _requestId,
      ...requestInvitation
    } = request;
    if (JSON.stringify(invitation) !== JSON.stringify(requestInvitation))
      invalid("request differs from invitation");
    if (
      state.peers.some((p) => p.id === request.memberId || p.pin === signed.pin) ||
      state.peers.length >= 64 ||
      completed.length >= 32
    )
      invalid("peer already exists or capacity reached");
    const bundle = sign("approval", { ...request, requestDigest }, local);
    const peer = {
      id: request.memberId,
      role: "member" as const,
      pin: signed.pin,
      cert: signed.cert,
      ...(request.dialer === "gateway" && { dial: request.endpoint }),
    };
    return output(
      {
        ...state,
        peers: [...state.peers, peer],
        pending: pending.filter((p) => p !== original),
        completed: [
          ...completed,
          {
            kind: "approved",
            peerId: peer.id,
            inviteDigest: request.inviteDigest,
            requestDigest,
            inviteBundle: original.bundle,
            bundle,
            expiresAt: request.expiresAt,
          },
        ],
      },
      true,
      bundle,
    );
  }
  if (state.role !== "member") invalid("only member can finish");
  const signed = verifyBundle("approval", action.bundle);
  const approval = decodeApproval(signed.payload, strict);
  const approvalDigest = bundleDigest(action.bundle);
  checkedTime(approval, now);
  const done = completed.find((c) => c.kind === "finished" && c.approvalDigest === approvalDigest);
  if (done) {
    if (
      !state.peers.some(
        (p) => p.id === done.peerId && p.pin === signed.pin && p.cert === signed.cert,
      )
    )
      invalid("membership has been removed");
    return output({ ...state, pending, completed }, false);
  }
  const original = pending.find(
    (p) => p.kind === "request" && p.inviteDigest === approval.inviteDigest,
  );
  if (
    !original ||
    original.kind !== "request" ||
    original.gatewayId !== approval.gatewayId ||
    original.gatewayCert !== signed.cert ||
    original.gatewayPin !== signed.pin ||
    signed.pin !== approval.gatewayPin ||
    approval.memberId !== state.id ||
    approval.memberPin !== localPin ||
    bundleDigest(original.bundle) !== approval.requestDigest
  )
    invalid("approval does not match request");
  const requested = decodeRequest(verifyBundle("request", original.bundle).payload, strict);
  const { requestDigest: _requestDigest, ...approvedRequest } = approval;
  if (
    JSON.stringify(requested) !== JSON.stringify(approvedRequest) ||
    state.peers.length ||
    completed.length >= 32
  )
    invalid("approval differs from request");
  const peer = {
    id: approval.gatewayId,
    role: "gateway" as const,
    pin: signed.pin,
    cert: signed.cert,
    ...(approval.dialer === "member" && { dial: approval.endpoint }),
  };
  return output(
    {
      ...state,
      peers: [peer],
      pending: pending.filter((p) => p !== original),
      completed: [
        ...completed,
        {
          kind: "finished",
          peerId: peer.id,
          inviteDigest: approval.inviteDigest,
          approvalDigest,
          requestBundle: original.bundle,
          expiresAt: approval.expiresAt,
        },
      ],
    },
    true,
  );
}
