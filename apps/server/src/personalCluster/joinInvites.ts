// oxlint-disable effecttsgo/node-builtin-import -- Rendezvous credentials require cryptographic randomness.
import * as NodeCrypto from "node:crypto";

import { checkInvitationTime, NetworkEnrollmentError } from "./enrollment.ts";
import { bundleDigest, structuralCertificatePin, verifyBundle } from "./enrollmentCrypto.ts";

const TTL = 600_000;
const MAX_INVITES = 8;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;
const pinPattern = /^[A-Za-z0-9_-]{43}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

type JoinCapsule = {
  version: 1;
  gatewayLabel?: string;
  bootstrapUrl: string;
  gatewayId: string;
  gatewayPin: string;
  gatewayCert: string;
  token: string;
  issuedAt: number;
  expiresAt: number;
};

function invalid(): never {
  throw new NetworkEnrollmentError({
    message: "Invalid or expired join invitation",
    reason: "invalid",
  });
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return Object.fromEntries(Object.entries(value));
}

function validateCapsule(value: unknown): JoinCapsule {
  const data = object(value);
  const { gatewayLabel, ...required } = data;
  if (
    (gatewayLabel !== undefined &&
      (typeof gatewayLabel !== "string" || gatewayLabel.length > 256)) ||
    Object.keys(required).sort().join(",") !==
      "bootstrapUrl,expiresAt,gatewayCert,gatewayId,gatewayPin,issuedAt,token,version" ||
    data.version !== 1 ||
    typeof data.bootstrapUrl !== "string" ||
    data.bootstrapUrl.length > 2048 ||
    typeof data.gatewayId !== "string" ||
    !idPattern.test(data.gatewayId) ||
    typeof data.gatewayPin !== "string" ||
    !pinPattern.test(data.gatewayPin) ||
    typeof data.gatewayCert !== "string" ||
    data.gatewayCert.length > 8192 ||
    typeof data.token !== "string" ||
    !tokenPattern.test(data.token) ||
    !Number.isSafeInteger(data.issuedAt) ||
    !Number.isSafeInteger(data.expiresAt) ||
    typeof data.issuedAt !== "number" ||
    typeof data.expiresAt !== "number" ||
    data.issuedAt < 0 ||
    data.expiresAt - data.issuedAt !== TTL
  )
    return invalid();
  try {
    if (structuralCertificatePin(data.gatewayCert) !== data.gatewayPin) return invalid();
  } catch {
    return invalid();
  }
  let url: URL;
  try {
    url = new URL(data.bootstrapUrl);
  } catch {
    return invalid();
  }
  const port = Number(data.bootstrapUrl.match(/:(\d+)\/?$/)?.[1]);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !/^https:\/\/(?:\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9.-]+):(?:[1-9][0-9]{0,4})\/?$/.test(
      data.bootstrapUrl,
    )
  )
    return invalid();
  return {
    version: 1,
    ...(gatewayLabel && { gatewayLabel }),
    bootstrapUrl: data.bootstrapUrl,
    gatewayId: data.gatewayId,
    gatewayPin: data.gatewayPin,
    gatewayCert: data.gatewayCert,
    token: data.token,
    issuedAt: data.issuedAt,
    expiresAt: data.expiresAt,
  };
}

export function encodeJoinCapsule(capsule: JoinCapsule): string {
  const encoded = Buffer.from(JSON.stringify(validateCapsule(capsule))).toString("base64url");
  if (encoded.length > 16 * 1024) return invalid();
  return encoded;
}

export function decodeJoinCapsule(encoded: string, now: number): JoinCapsule {
  if (
    typeof encoded !== "string" ||
    encoded.length > 16 * 1024 ||
    !/^[A-Za-z0-9_-]+$/.test(encoded)
  )
    return invalid();
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded) return invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return invalid();
  }
  const capsule = validateCapsule(parsed);
  if (!Number.isSafeInteger(now) || now < 0) return invalid();
  checkInvitationTime(capsule, now);
  return capsule;
}

type Entry = {
  expiresAt: number;
  memberId?: string;
  memberLabel?: string;
  memberPin?: string;
  invite?: string;
  request?: string;
  requestDigest?: string;
  approval?: string;
  approvalStarted?: boolean;
  denied?: boolean;
};

// Transport must authenticate possession of the candidate certificate key on every call.
// Admin must compare the pin out of band. The approve adapter must invoke applyEnrollment
// on the current persisted roster even for retries, so removal revokes replay. Both
// adapters must check isActive inside their atomic commit immediately before writing.
export function createJoinInviteCoordinator(options: {
  gatewayId: string;
  gatewayPin: string;
  gatewayCert: string;
  bootstrapUrl: string;
  now: () => number;
  invite: (memberId: string, isActive: () => boolean) => Promise<string>;
  discard: (inviteDigest: string, isActive: () => boolean) => Promise<void>;
  approve: (request: string, verifiedMemberPin: string, isActive: () => boolean) => Promise<string>;
}) {
  const entries = new Map<string, Entry>();
  let generation = 0;
  let tail = Promise.resolve();
  function locked<T>(operation: () => Promise<T>): Promise<T> {
    const result = tail.then(operation);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  function prune() {
    const now = options.now();
    for (const [key, entry] of entries) if (now >= entry.expiresAt) entries.delete(key);
  }
  function lookup(token: string) {
    prune();
    const entry = entries.get(token);
    if (!entry || entry.denied) return invalid();
    return entry;
  }
  function claimant(entry: Entry, pin: string) {
    if (!pinPattern.test(pin) || entry.memberPin !== pin) invalid();
  }
  function byRequest(digest: string) {
    prune();
    const entry = [...entries.values()].find(
      (item) => item.requestDigest === digest && !item.denied,
    );
    if (!entry) return invalid();
    return entry;
  }
  function guard(entry: Entry) {
    const current = generation;
    return () => current === generation && !entry.denied && options.now() < entry.expiresAt;
  }
  async function discard(entry: Entry) {
    if (entry.approvalStarted || !entry.invite) return invalid();
    await options.discard(bundleDigest(entry.invite), guard(entry));
    entry.denied = true;
  }
  return {
    create(gatewayLabel?: string) {
      prune();
      if (entries.size >= MAX_INVITES) return invalid();
      const issuedAt = options.now();
      const token = NodeCrypto.randomBytes(32).toString("base64url");
      const capsule = encodeJoinCapsule({
        version: 1,
        bootstrapUrl: options.bootstrapUrl,
        gatewayId: options.gatewayId,
        ...(gatewayLabel && { gatewayLabel }),
        gatewayPin: options.gatewayPin,
        gatewayCert: options.gatewayCert,
        token,
        issuedAt,
        expiresAt: issuedAt + TTL,
      });
      entries.set(token, { expiresAt: issuedAt + TTL });
      return capsule;
    },
    redeem(token: string, memberId: string, authenticatedPin: string, memberLabel?: string) {
      return locked(async () => {
        const entry = lookup(token);
        if (
          !idPattern.test(memberId) ||
          !pinPattern.test(authenticatedPin) ||
          memberId === options.gatewayId ||
          authenticatedPin === options.gatewayPin
        )
          return invalid();
        if (entry.memberId !== undefined) {
          if (entry.memberId !== memberId || entry.memberPin !== authenticatedPin) return invalid();
          if (entry.invite) return entry.invite;
        }
        if (
          [...entries.values()].some(
            (other) =>
              other !== entry &&
              !other.denied &&
              (other.memberId === memberId || other.memberPin === authenticatedPin),
          )
        )
          return invalid();
        // Bind before invoking the adapter: a failed or uncertain write must not switch claimant.
        entry.memberId = memberId;
        if (memberLabel) entry.memberLabel = memberLabel;
        entry.memberPin = authenticatedPin;
        const invite = await options.invite(memberId, guard(entry));
        const signed = verifyBundle("invite", invite);
        const payload = object(signed.payload);
        if (
          signed.pin !== options.gatewayPin ||
          payload.gatewayPin !== options.gatewayPin ||
          payload.gatewayId !== options.gatewayId ||
          payload.memberId !== memberId ||
          typeof payload.expiresAt !== "number" ||
          payload.expiresAt < entry.expiresAt
        )
          return invalid();
        lookup(token);
        entry.invite = invite;
        return invite;
      });
    },
    submit(token: string, authenticatedPin: string, request: string) {
      return locked(async () => {
        const entry = lookup(token);
        claimant(entry, authenticatedPin);
        if (!entry.invite) return invalid();
        const signed = verifyBundle("request", request);
        const payload = object(signed.payload);
        const invitation = object(verifyBundle("invite", entry.invite).payload);
        const { memberPin, inviteDigest, requestId, ...repeated } = payload;
        if (
          signed.pin !== authenticatedPin ||
          memberPin !== authenticatedPin ||
          inviteDigest !== bundleDigest(entry.invite) ||
          typeof requestId !== "string" ||
          !/^[0-9a-f]{32}$/.test(requestId) ||
          JSON.stringify(repeated) !== JSON.stringify(invitation)
        )
          return invalid();
        if (entry.request && entry.request !== request) return invalid();
        entry.request = request;
        entry.requestDigest = signed.digest;
      });
    },
    pending() {
      prune();
      return [...entries.values()].flatMap((e) =>
        e.requestDigest && e.memberId && e.memberPin && !e.approval && !e.denied
          ? [
              {
                memberId: e.memberId,
                ...(e.memberLabel && { memberLabel: e.memberLabel }),
                memberPin: e.memberPin,
                requestDigest: e.requestDigest,
                expiresAt: e.expiresAt,
              },
            ]
          : [],
      );
    },
    approve(requestDigest: string, independentlyVerifiedPin: string) {
      return locked(async () => {
        const entry = byRequest(requestDigest);
        claimant(entry, independentlyVerifiedPin);
        if (!entry.request) return invalid();
        if (entry.approval) {
          const replay = await options.approve(
            entry.request,
            independentlyVerifiedPin,
            guard(entry),
          );
          byRequest(requestDigest);
          if (replay !== entry.approval) return invalid();
          return entry.approval;
        }
        entry.approvalStarted = true;
        const approval = await options.approve(
          entry.request,
          independentlyVerifiedPin,
          guard(entry),
        );
        const signed = verifyBundle("approval", approval);
        const payload = object(signed.payload);
        const { requestDigest: digest, ...repeated } = payload;
        if (
          signed.pin !== options.gatewayPin ||
          digest !== entry.requestDigest ||
          JSON.stringify(repeated) !==
            JSON.stringify(object(verifyBundle("request", entry.request).payload))
        )
          return invalid();
        entry.approval = approval;
        byRequest(requestDigest);
        return approval;
      });
    },
    withdraw(token: string, authenticatedPin: string) {
      return locked(async () => {
        const entry = lookup(token);
        claimant(entry, authenticatedPin);
        await discard(entry);
      });
    },
    deny(requestDigest: string) {
      return locked(async () => discard(byRequest(requestDigest)));
    },
    result(token: string, authenticatedPin: string) {
      return locked(async () => {
        const entry = lookup(token);
        claimant(entry, authenticatedPin);
        if (!entry.request || !entry.approval) return null;
        const replay = await options.approve(entry.request, authenticatedPin, guard(entry));
        lookup(token);
        if (replay !== entry.approval) return invalid();
        return entry.approval;
      });
    },
    reset() {
      generation++;
      entries.clear();
    },
  };
}
