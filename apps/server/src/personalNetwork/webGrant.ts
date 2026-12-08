// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import {
  permitsPersonalNetworkProxyOperation,
  type PersonalNetworkProxyPolicy,
} from "@t3tools/contracts";
import type { ZodType, output as ZodOutput } from "zod";

// The standalone CLI ships zod on disk alongside the executable.
const requireZod = NodeModule.createRequire(import.meta.url);
const { z } = requireZod("zod") as typeof import("zod");

export type WebProjectOperation =
  | { type: "list"; cursor: number }
  | { type: "read"; projectId: string }
  | { type: "rename"; projectId: string; title: string; commandId: string };
export type WebProxyOperation =
  | { type: "sessions.list"; projectId: string }
  | { type: "terminals.list"; projectId: string }
  | { type: "files.read"; projectId: string; relativePath: string };
export type WebOperation = WebProjectOperation | WebProxyOperation;
export type WebReply = {
  ok: boolean;
  projects: readonly { id: string; title: string }[];
  nextCursor: number | null;
  error: string | null;
  entries?: readonly { id: string; label: string }[];
  text?: string;
  truncated?: boolean;
};

const MAX_TOKEN = 8 * 1024;
const REQUEST_TTL = 10 * 60_000;
const GRANT_TTL = 24 * 60 * 60_000;
const CALL_TTL = 30_000;
const domain = "work-hub personal network web grant v1\0";
const bounded = (max: number) =>
  z
    .string()
    .min(1)
    .refine((s) => Buffer.byteLength(s) <= max && !/[\u0000-\u001f\u007f]/.test(s));
const identifier = bounded(128);
const title = bounded(256);
const label = z
  .string()
  .refine((s) => Buffer.byteLength(s) <= 256 && !/[\u0000-\u001f\u007f]/.test(s));
const time = z.number().int().nonnegative().safe();
const digest = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const challenge = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const publicKey = z.string().regex(/^[A-Za-z0-9_-]{59}$/);
const projectOperation = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("list"), cursor: time }),
  z.strictObject({ type: z.literal("read"), projectId: identifier }),
  z.strictObject({
    type: z.literal("rename"),
    projectId: identifier,
    title,
    commandId: identifier,
  }),
]);
const proxyOperation = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("sessions.list"), projectId: identifier }),
  z.strictObject({ type: z.literal("terminals.list"), projectId: identifier }),
  z.strictObject({
    type: z.literal("files.read"),
    projectId: identifier,
    relativePath: bounded(255),
  }),
]);
const policy = z.strictObject({
  projectId: identifier,
  permissions: z
    .array(z.enum(["sessions.list", "files.read", "terminals.list"]))
    .min(1)
    .max(3)
    .refine((permissions) => new Set(permissions).size === permissions.length),
});
const reply = z.strictObject({
  ok: z.boolean(),
  projects: z.array(z.strictObject({ id: identifier, title })).max(8),
  nextCursor: time.nullable(),
  error: bounded(256).nullable(),
});
const managedReply = z
  .strictObject({
    ok: z.boolean(),
    projects: z.array(z.strictObject({ id: identifier, title })).max(0),
    nextCursor: z.null(),
    error: bounded(256).nullable(),
    entries: z
      .array(z.strictObject({ id: identifier, label }))
      .max(8)
      .optional(),
    text: z
      .string()
      .refine(
        (s) =>
          Buffer.byteLength(s) <= 1024 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s),
      )
      .optional(),
    truncated: z.boolean().optional(),
  })
  .refine((data) =>
    (["entries", "text", "truncated"] as const).every(
      (key) => !Object.hasOwn(data, key) || data[key] !== undefined,
    ),
  );
const requestFields = {
  kind: z.literal("request"),
  id: challenge,
  entryId: identifier,
  targetId: identifier,
  createdAt: time,
  expiresAt: time,
  key: publicKey,
};
const requestSchema = z.discriminatedUnion("v", [
  z.strictObject({ v: z.literal(1), ...requestFields }),
  z.strictObject({ v: z.literal(2), ...requestFields }),
]);
const approvalFields = {
  kind: z.literal("approval"),
  id: challenge,
  requestDigest: digest,
  createdAt: time,
  expiresAt: time,
  key: publicKey,
};
const approvalSchema = z.discriminatedUnion("v", [
  z.strictObject({ v: z.literal(1), ...approvalFields }),
  z.strictObject({ v: z.literal(2), ...approvalFields, policy }),
]);
const callFields = {
  kind: z.literal("call"),
  id: challenge,
  requestDigest: digest,
  approvalDigest: digest,
  sourceId: identifier,
  targetId: identifier,
  nonce: challenge,
  createdAt: time,
  expiresAt: time,
};
const callSchema = z.discriminatedUnion("v", [
  z.strictObject({ v: z.literal(1), ...callFields, op: projectOperation }),
  z.strictObject({ v: z.literal(2), ...callFields, op: proxyOperation }),
]);
const resultFields = {
  kind: z.literal("result"),
  packetDigest: digest,
};
const resultSchema = z.discriminatedUnion("v", [
  z.strictObject({ v: z.literal(1), ...resultFields, data: reply }),
  z.strictObject({ v: z.literal(2), ...resultFields, data: managedReply }),
]);
const envelope = z.strictObject({
  body: z.unknown(),
  sig: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
});

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
    .join(",")}}`;
}
function decode(value: string, max = MAX_TOKEN): Buffer {
  if (
    typeof value !== "string" ||
    !value.length ||
    value.length > max ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  )
    throw new Error("Invalid encoding");
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) throw new Error("Noncanonical encoding");
  return bytes;
}
function keyPair() {
  const pair = NodeCrypto.generateKeyPairSync("ed25519");
  return {
    privateKey: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
    publicKey: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
  };
}
function readPublic(key: string) {
  const bytes = decode(publicKey.parse(key), 59);
  const parsed = NodeCrypto.createPublicKey({ key: bytes, format: "der", type: "spki" });
  if (
    parsed.asymmetricKeyType !== "ed25519" ||
    !parsed.export({ type: "spki", format: "der" }).equals(bytes)
  )
    throw new Error("Invalid public key");
  return parsed;
}
function readPrivate(key: string) {
  const bytes = decode(key, 128);
  const parsed = NodeCrypto.createPrivateKey({ key: bytes, format: "der", type: "pkcs8" });
  if (
    parsed.asymmetricKeyType !== "ed25519" ||
    !parsed.export({ type: "pkcs8", format: "der" }).equals(bytes)
  )
    throw new Error("Invalid private key");
  return parsed;
}
function hash(value: string): string {
  return NodeCrypto.createHash("sha256").update(value, "ascii").digest("base64url");
}
function nonce(): string {
  return NodeCrypto.randomBytes(16).toString("base64url");
}
function encode(body: object, privateKey: string): string {
  const sig = NodeCrypto.sign(
    null,
    Buffer.from(domain + canonical(body)),
    readPrivate(privateKey),
  ).toString("base64url");
  const token = Buffer.from(canonical({ body, sig })).toString("base64url");
  if (token.length > MAX_TOKEN) throw new Error("Envelope too large");
  return token;
}
function parse<S extends ZodType>(token: string, schema: S): { body: ZodOutput<S>; sig: string } {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(decode(token));
  const parsed = envelope.parse(JSON.parse(text));
  if (canonical(parsed) !== text) throw new Error("Noncanonical envelope");
  const body = schema.parse(parsed.body);
  decode(parsed.sig, 86);
  return { body, sig: parsed.sig };
}
function verify(body: object, sig: string, key: string): void {
  if (
    !NodeCrypto.verify(
      null,
      Buffer.from(domain + canonical(body)),
      readPublic(key),
      decode(sig, 86),
    )
  )
    throw new Error("Invalid signature");
}
function checkNow(now: number) {
  return time.parse(now);
}
function lifetime(createdAt: number, expiresAt: number, max: number): void {
  if (expiresAt <= createdAt || expiresAt - createdAt > max) throw new Error("Invalid lifetime");
}
function current(createdAt: number, expiresAt: number, now: number): void {
  checkNow(now);
  if (now < createdAt || now >= expiresAt) throw new Error("Expired or premature envelope");
}
function requestBody(request: string) {
  const { body, sig } = parse(request, requestSchema);
  lifetime(body.createdAt, body.expiresAt, REQUEST_TTL);
  verify(body, sig, body.key);
  return body;
}
function approvalBody(request: string, approval: string) {
  const req = requestBody(request);
  const { body, sig } = parse(approval, approvalSchema);
  lifetime(body.createdAt, body.expiresAt, GRANT_TTL);
  if (
    body.v !== req.v ||
    body.id !== req.id ||
    body.requestDigest !== hash(request) ||
    body.createdAt < req.createdAt ||
    body.createdAt >= req.expiresAt
  )
    throw new Error("Approval does not match request");
  verify(body, sig, body.key);
  return { req, grant: body };
}
function matchesPrivate(privateKey: string, publicKey: string): void {
  const actual = NodeCrypto.createPublicKey(readPrivate(privateKey))
    .export({ type: "spki", format: "der" })
    .toString("base64url");
  if (actual !== publicKey) throw new Error("Wrong private key");
}
export function createWebRequest(
  entryId: string,
  targetId: string,
  now: number,
  managed = false,
): { request: string; privateKey: string; id: string } {
  const pair = keyPair();
  const body = requestSchema.parse({
    v: managed ? 2 : 1,
    kind: "request",
    id: nonce(),
    entryId,
    targetId,
    createdAt: checkNow(now),
    expiresAt: now + REQUEST_TTL,
    key: pair.publicKey,
  });
  return { request: encode(body, pair.privateKey), privateKey: pair.privateKey, id: body.id };
}
export function webRequestInfo(request: string): {
  id: string;
  entryId: string;
  targetId: string;
  expiresAt: number;
  managed: boolean;
} {
  const { id, entryId, targetId, expiresAt, v } = requestBody(request);
  return { id, entryId, targetId, expiresAt, managed: v === 2 };
}
export function approveWebRequest(
  request: string,
  targetId: string,
  now: number,
  requestedPolicy?: PersonalNetworkProxyPolicy,
): {
  approval: string;
  privateKey: string;
  id: string;
  entryId: string;
  request: string;
  expiresAt: number;
} {
  const req = requestBody(request);
  current(req.createdAt, req.expiresAt, now);
  if (req.targetId !== targetId) throw new Error("Wrong target");
  if (req.v === 1 && requestedPolicy !== undefined)
    throw new Error("Legacy request cannot be upgraded");
  const pair = keyPair();
  const body = approvalSchema.parse({
    v: req.v,
    kind: "approval",
    id: req.id,
    requestDigest: hash(request),
    createdAt: now,
    expiresAt: now + GRANT_TTL,
    key: pair.publicKey,
    ...(req.v === 2 ? { policy: requestedPolicy } : {}),
  });
  return {
    approval: encode(body, pair.privateKey),
    privateKey: pair.privateKey,
    id: req.id,
    entryId: req.entryId,
    request,
    expiresAt: body.expiresAt,
  };
}
export function checkWebApproval(
  request: string,
  approval: string,
  now: number,
): { expiresAt: number; policy?: PersonalNetworkProxyPolicy } {
  const { grant } = approvalBody(request, approval);
  current(grant.createdAt, grant.expiresAt, now);
  return grant.v === 2
    ? { expiresAt: grant.expiresAt, policy: grant.policy }
    : { expiresAt: grant.expiresAt };
}
export function signWebCall(
  request: string,
  approval: string,
  privateKey: string,
  op: WebOperation,
  now: number,
): string {
  const { req, grant } = approvalBody(request, approval);
  current(grant.createdAt, grant.expiresAt, now);
  matchesPrivate(privateKey, req.key);
  const body = callSchema.parse({
    v: req.v,
    kind: "call",
    id: req.id,
    requestDigest: hash(request),
    approvalDigest: hash(approval),
    sourceId: req.entryId,
    targetId: req.targetId,
    nonce: nonce(),
    createdAt: now,
    expiresAt: Math.min(now + CALL_TTL, grant.expiresAt),
    op,
  });
  if (
    body.v === 2 &&
    (grant.v !== 2 || !permitsPersonalNetworkProxyOperation(grant.policy, body.op))
  )
    throw new Error("Operation not permitted");
  return encode(body, privateKey);
}
export function checkWebCall(
  packet: string,
  request: string,
  approval: string,
  sourceId: string,
  targetId: string,
  now: number,
): { op: WebOperation; id: string; nonce: string; expiresAt: number } {
  const { req, grant } = approvalBody(request, approval);
  current(grant.createdAt, grant.expiresAt, now);
  const { body, sig } = parse(packet, callSchema);
  lifetime(body.createdAt, body.expiresAt, CALL_TTL);
  current(body.createdAt, body.expiresAt, now);
  if (
    body.v !== req.v ||
    body.id !== req.id ||
    body.requestDigest !== hash(request) ||
    body.approvalDigest !== hash(approval) ||
    body.sourceId !== sourceId ||
    body.sourceId !== req.entryId ||
    body.targetId !== targetId ||
    body.targetId !== req.targetId ||
    body.createdAt < grant.createdAt ||
    body.expiresAt > grant.expiresAt
  )
    throw new Error("Call does not match grant or peer");
  verify(body, sig, req.key);
  if (
    body.v === 2 &&
    (grant.v !== 2 || !permitsPersonalNetworkProxyOperation(grant.policy, body.op))
  )
    throw new Error("Operation not permitted");
  return { op: body.op, id: body.id, nonce: body.nonce, expiresAt: body.expiresAt };
}
export function webCallGrantId(packet: string): string {
  return parse(packet, callSchema).body.id;
}
export function signWebResult(packet: string, privateKey: string, data: WebReply): string {
  const call = parse(packet, callSchema).body;
  return encode(
    resultSchema.parse({ v: call.v, kind: "result", packetDigest: hash(packet), data }),
    privateKey,
  );
}
export function checkWebResult(packet: string, response: string, approval: string): WebReply {
  const call = parse(packet, callSchema).body;
  const { body: grant, sig: grantSig } = parse(approval, approvalSchema);
  lifetime(grant.createdAt, grant.expiresAt, GRANT_TTL);
  verify(grant, grantSig, grant.key);
  if (
    call.v !== grant.v ||
    call.id !== grant.id ||
    call.approvalDigest !== hash(approval) ||
    call.requestDigest !== grant.requestDigest
  )
    throw new Error("Result grant mismatch");
  if (
    call.v === 2 &&
    (grant.v !== 2 || !permitsPersonalNetworkProxyOperation(grant.policy, call.op))
  )
    throw new Error("Operation not permitted");
  const { body, sig } = parse(response, resultSchema);
  if (body.v !== call.v || body.packetDigest !== hash(packet))
    throw new Error("Result packet mismatch");
  verify(body, sig, grant.key);
  if (body.v === 1) return body.data;
  const { ok, projects, nextCursor, error, entries, text, truncated } = body.data;
  return {
    ok,
    projects,
    nextCursor,
    error,
    ...(entries !== undefined ? { entries } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(truncated !== undefined ? { truncated } : {}),
  };
}
