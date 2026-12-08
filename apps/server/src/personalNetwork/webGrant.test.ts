// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "vite-plus/test";
import {
  approveWebRequest,
  checkWebApproval,
  checkWebCall,
  checkWebResult,
  createWebRequest,
  signWebCall,
  signWebResult,
  webCallGrantId,
  webRequestInfo,
} from "./webGrant.ts";

const now = 1_700_000_000_000;
function setup() {
  const request = createWebRequest("entry", "target", now);
  const grant = approveWebRequest(request.request, "target", now + 1);
  return { request, grant };
}
const list = { type: "list", cursor: 0 } as const;
const data = { ok: true, projects: [{ id: "p", title: "Project" }], nextCursor: null, error: null };

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
    .join(",")}}`;
}

describe("web grant", () => {
  it("keeps the previously approved v1 operation scope closed at signing and verification", () => {
    const { request, grant } = setup();
    const approved = [
      list,
      { type: "read", projectId: "p" },
      { type: "rename", projectId: "p", title: "New title", commandId: "c" },
    ] as const;
    const rejected = [
      ...approved.map((op) => ({ ...op, extra: "value" })),
      { type: "transcript", projectId: "p" },
      { type: "file", projectId: "p" },
      { type: "terminal", projectId: "p" },
      { type: "sessions.list", projectId: "p" },
      { type: "files.read", projectId: "p", relativePath: "a" },
      { type: "terminals.list", projectId: "p" },
    ];
    const seed = signWebCall(request.request, grant.approval, request.privateKey, list, now + 2);
    const original = JSON.parse(Buffer.from(seed, "base64url").toString());
    const key = NodeCrypto.createPrivateKey({
      key: Buffer.from(request.privateKey, "base64url"),
      format: "der",
      type: "pkcs8",
    });
    function signedPacket(op: unknown): string {
      const body = { ...original.body, op };
      const sig = NodeCrypto.sign(
        null,
        Buffer.from(`work-hub personal network web grant v1\0${canonical(body)}`),
        key,
      ).toString("base64url");
      return Buffer.from(canonical({ body, sig })).toString("base64url");
    }
    for (const op of approved) {
      const packet = signWebCall(request.request, grant.approval, request.privateKey, op, now + 2);
      expect(
        checkWebCall(packet, request.request, grant.approval, "entry", "target", now + 2).op,
      ).toEqual(op);
      expect(
        checkWebCall(signedPacket(op), request.request, grant.approval, "entry", "target", now + 2)
          .op,
      ).toEqual(op);
    }
    for (const op of rejected) {
      expect(() =>
        Reflect.apply(signWebCall, undefined, [
          request.request,
          grant.approval,
          request.privateKey,
          op,
          now + 2,
        ]),
      ).toThrow();
      expect(() =>
        checkWebCall(signedPacket(op), request.request, grant.approval, "entry", "target", now + 2),
      ).toThrow();
    }
  });
  it("binds a request, approved key, caller, target, nonce and signed response", () => {
    const { request, grant } = setup();
    expect(webRequestInfo(request.request)).toEqual({
      id: request.id,
      entryId: "entry",
      targetId: "target",
      expiresAt: now + 600_000,
      managed: false,
    });
    expect(grant.request).toBe(request.request);
    expect(checkWebApproval(request.request, grant.approval, now + 2)).toEqual({
      expiresAt: grant.expiresAt,
    });
    const packet = signWebCall(request.request, grant.approval, request.privateKey, list, now + 2);
    const call = checkWebCall(packet, request.request, grant.approval, "entry", "target", now + 2);
    expect(call).toEqual({
      id: request.id,
      op: list,
      nonce: expect.any(String),
      expiresAt: now + 30_002,
    });
    expect(webCallGrantId(packet)).toBe(request.id);
    // Replay prevention is stateful and belongs to the consumer; the nonce is stable on replay.
    expect(
      checkWebCall(packet, request.request, grant.approval, "entry", "target", now + 2).nonce,
    ).toBe(call.nonce);
    const packet2 = signWebCall(request.request, grant.approval, request.privateKey, list, now + 2);
    expect(
      checkWebCall(packet2, request.request, grant.approval, "entry", "target", now + 2).nonce,
    ).not.toBe(call.nonce);
    const response = signWebResult(packet, grant.privateKey, data);
    expect(checkWebResult(packet, response, grant.approval)).toEqual(data);
    expect(() => checkWebResult(packet2, response, grant.approval)).toThrow();
    expect(() =>
      checkWebCall(packet, request.request, grant.approval, "other", "target", now + 2),
    ).toThrow();
    expect(() =>
      checkWebCall(packet, request.request, grant.approval, "entry", "other", now + 2),
    ).toThrow();
    expect(() =>
      checkWebCall(packet, request.request, grant.approval, "entry", "target", now + 30_002),
    ).toThrow();
  });
  it("rejects substitution, forged responses and tampering", () => {
    const { request, grant } = setup();
    const other = setup();
    const otherApproval = approveWebRequest(request.request, "target", now + 1);
    const packet = signWebCall(request.request, grant.approval, request.privateKey, list, now + 2);
    expect(() => approveWebRequest(request.request, "other", now + 1)).toThrow();
    expect(() => checkWebApproval(other.request.request, grant.approval, now + 2)).toThrow();
    expect(() =>
      signWebCall(request.request, grant.approval, other.request.privateKey, list, now + 2),
    ).toThrow();
    expect(() =>
      checkWebCall(packet, request.request, otherApproval.approval, "entry", "target", now + 2),
    ).toThrow();
    const forged = signWebResult(packet, other.grant.privateKey, data);
    expect(() => checkWebResult(packet, forged, grant.approval)).toThrow();
    const tampered = JSON.parse(Buffer.from(packet, "base64url").toString());
    tampered.body.op.cursor = 42;
    const modified = Buffer.from(JSON.stringify(tampered)).toString("base64url");
    expect(() =>
      checkWebCall(modified, request.request, grant.approval, "entry", "target", now + 2),
    ).toThrow();
    const canonicalTamper = Buffer.from(
      Buffer.from(packet, "base64url").toString().replace('"cursor":0', '"cursor":1'),
    ).toString("base64url");
    expect(() =>
      checkWebCall(canonicalTamper, request.request, grant.approval, "entry", "target", now + 2),
    ).toThrow();
    expect(() => webCallGrantId(`${packet}=`)).toThrow();
    expect(() => checkWebResult(packet, `${forged}A`, grant.approval)).toThrow();
  });
  it("enforces request, grant, and proof validity windows", () => {
    const { request, grant } = setup();
    expect(() => approveWebRequest(request.request, "target", now + 600_000)).toThrow();
    expect(() => approveWebRequest(request.request, "target", now - 1)).toThrow();
    const later = now + 600_000;
    const packet = signWebCall(request.request, grant.approval, request.privateKey, list, later);
    expect(
      checkWebCall(packet, request.request, grant.approval, "entry", "target", later).op,
    ).toEqual(list);
    expect(() =>
      checkWebCall(packet, request.request, grant.approval, "entry", "target", later - 1),
    ).toThrow();
    expect(() => checkWebApproval(request.request, grant.approval, grant.expiresAt)).toThrow();
    expect(() =>
      signWebCall(request.request, grant.approval, request.privateKey, list, grant.expiresAt),
    ).toThrow();
  });
  it("rejects oversized and malformed operations, replies and encodings", () => {
    const { request, grant } = setup();
    expect(() => createWebRequest("x".repeat(129), "target", now)).toThrow();
    expect(() =>
      signWebCall(
        request.request,
        grant.approval,
        request.privateKey,
        { type: "rename", projectId: "p", title: "x".repeat(257), commandId: "c" },
        now + 2,
      ),
    ).toThrow();
    expect(() =>
      signWebCall(
        request.request,
        grant.approval,
        request.privateKey,
        { type: "list", cursor: -1 },
        now + 2,
      ),
    ).toThrow();
    const packet = signWebCall(request.request, grant.approval, request.privateKey, list, now + 2);
    expect(() =>
      signWebResult(packet, grant.privateKey, {
        ...data,
        projects: Array.from({ length: 9 }, () => ({ id: "p", title: "t" })),
      }),
    ).toThrow();
    expect(() => webCallGrantId("A".repeat(8193))).toThrow();
    const value = JSON.parse(Buffer.from(packet, "base64url").toString());
    const noncanonical = Buffer.from(JSON.stringify(value, null, 2)).toString("base64url");
    expect(() => webCallGrantId(noncanonical)).toThrow();
    expect(() =>
      webCallGrantId(Buffer.from(NodeCrypto.randomBytes(40)).toString("base64url")),
    ).toThrow();
  });
  it("binds managed approvals to a closed project and permission subset, including reconstructed packets", () => {
    const request = createWebRequest("entry", "target", now, true);
    const policy = { projectId: "p", permissions: ["sessions.list", "files.read"] } as const;
    expect(webRequestInfo(request.request).managed).toBe(true);
    expect(() => approveWebRequest(request.request, "target", now + 1)).toThrow();
    for (const bad of [
      { projectId: "p", permissions: [] },
      { projectId: "p", permissions: ["sessions.list", "sessions.list"] },
      { projectId: "p", permissions: ["rename"] },
      { projectId: "x".repeat(129), permissions: ["sessions.list"] },
    ]) {
      expect(() =>
        Reflect.apply(approveWebRequest, undefined, [request.request, "target", now + 1, bad]),
      ).toThrow();
    }
    const legacy = setup();
    expect(() => approveWebRequest(legacy.request.request, "target", now + 1, policy)).toThrow();
    const grant = approveWebRequest(request.request, "target", now + 1, policy);
    expect(checkWebApproval(request.request, grant.approval, now + 2)).toEqual({
      expiresAt: grant.expiresAt,
      policy,
    });
    const valid = [
      { type: "sessions.list", projectId: "p" },
      { type: "files.read", projectId: "p", relativePath: "notes.txt" },
    ] as const;
    const invalid = [
      list,
      { type: "read", projectId: "p" },
      { type: "rename", projectId: "p", title: "New", commandId: "c" },
      { type: "terminals.list", projectId: "p" },
      { type: "sessions.list", projectId: "other" },
      { type: "files.read", projectId: "other", relativePath: "notes.txt" },
      { type: "files.read", projectId: "p", relativePath: "é".repeat(128) },
      { type: "sessions.list", projectId: "p", extra: true },
    ];
    const seed = signWebCall(
      request.request,
      grant.approval,
      request.privateKey,
      valid[0],
      now + 2,
    );
    const original = JSON.parse(Buffer.from(seed, "base64url").toString());
    const key = NodeCrypto.createPrivateKey({
      key: Buffer.from(request.privateKey, "base64url"),
      format: "der",
      type: "pkcs8",
    });
    function reconstructed(op: unknown, v = 2) {
      const body = { ...original.body, v, op };
      const sig = NodeCrypto.sign(
        null,
        Buffer.from(`work-hub personal network web grant v1\0${canonical(body)}`),
        key,
      ).toString("base64url");
      return Buffer.from(canonical({ body, sig })).toString("base64url");
    }
    for (const op of valid) {
      const packet = signWebCall(request.request, grant.approval, request.privateKey, op, now + 2);
      expect(
        checkWebCall(packet, request.request, grant.approval, "entry", "target", now + 2).op,
      ).toEqual(op);
    }
    for (const op of invalid) {
      expect(() =>
        Reflect.apply(signWebCall, undefined, [
          request.request,
          grant.approval,
          request.privateKey,
          op,
          now + 2,
        ]),
      ).toThrow();
      expect(() =>
        checkWebCall(
          reconstructed(op),
          request.request,
          grant.approval,
          "entry",
          "target",
          now + 2,
        ),
      ).toThrow();
    }
    expect(() =>
      checkWebCall(
        reconstructed(list, 1),
        request.request,
        grant.approval,
        "entry",
        "target",
        now + 2,
      ),
    ).toThrow();
    expect(() =>
      signWebCall(
        legacy.request.request,
        legacy.grant.approval,
        legacy.request.privateKey,
        valid[0],
        now + 2,
      ),
    ).toThrow();
    const tampered = JSON.parse(Buffer.from(grant.approval, "base64url").toString());
    tampered.body.policy.projectId = "other";
    expect(() =>
      checkWebApproval(
        request.request,
        Buffer.from(canonical(tampered)).toString("base64url"),
        now + 2,
      ),
    ).toThrow();
    expect(() => checkWebApproval(legacy.request.request, grant.approval, now + 2)).toThrow();
  });
  it("keeps managed and legacy result shapes and versions disjoint", () => {
    const request = createWebRequest("entry", "target", now, true);
    const grant = approveWebRequest(request.request, "target", now + 1, {
      projectId: "p",
      permissions: ["files.read"],
    });
    const packet = signWebCall(
      request.request,
      grant.approval,
      request.privateKey,
      { type: "files.read", projectId: "p", relativePath: "a" },
      now + 2,
    );
    const result = {
      ok: true,
      projects: [],
      nextCursor: null,
      error: null,
      text: "first\nsecond",
      truncated: false,
    };
    const response = signWebResult(packet, grant.privateKey, result);
    expect(checkWebResult(packet, response, grant.approval)).toEqual(result);
    expect(() => signWebResult(packet, grant.privateKey, data)).toThrow();
    expect(() =>
      signWebResult(packet, grant.privateKey, {
        ...result,
        entries: Array.from({ length: 9 }, () => ({ id: "p", label: "t" })),
      }),
    ).toThrow();
    expect(() =>
      signWebResult(packet, grant.privateKey, { ...result, text: "é".repeat(513) }),
    ).toThrow();
    const boundary = { ...result, text: "é".repeat(512) };
    expect(
      checkWebResult(packet, signWebResult(packet, grant.privateKey, boundary), grant.approval),
    ).toEqual(boundary);
    const emptyLabel = { ...result, entries: [{ id: "entry", label: "" }] };
    expect(
      checkWebResult(packet, signWebResult(packet, grant.privateKey, emptyLabel), grant.approval),
    ).toEqual(emptyLabel);
    expect(() =>
      signWebResult(packet, grant.privateKey, {
        ...emptyLabel,
        entries: [{ id: "", label: "valid" }],
      }),
    ).toThrow();
    expect(() =>
      Reflect.apply(signWebResult, undefined, [
        packet,
        grant.privateKey,
        { ...result, extra: true },
      ]),
    ).toThrow();
    expect(() =>
      Reflect.apply(signWebResult, undefined, [
        packet,
        grant.privateKey,
        { ...result, entries: undefined },
      ]),
    ).toThrow();
    expect(() =>
      signWebResult(packet, grant.privateKey, {
        ...result,
        entries: Array.from({ length: 8 }, () => ({ id: "i".repeat(128), label: '"'.repeat(256) })),
        text: '"'.repeat(1024),
      }),
    ).toThrow("Envelope too large");
    const legacy = setup();
    const legacyPacket = signWebCall(
      legacy.request.request,
      legacy.grant.approval,
      legacy.request.privateKey,
      list,
      now + 2,
    );
    expect(() => signWebResult(legacyPacket, legacy.grant.privateKey, result)).toThrow();
    expect(() => checkWebResult(legacyPacket, response, legacy.grant.approval)).toThrow();
    const tampered = JSON.parse(Buffer.from(response, "base64url").toString());
    tampered.body.data.text = "changed";
    expect(() =>
      checkWebResult(
        packet,
        Buffer.from(canonical(tampered)).toString("base64url"),
        grant.approval,
      ),
    ).toThrow();
    const original = JSON.parse(Buffer.from(response, "base64url").toString());
    const key = NodeCrypto.createPrivateKey({
      key: Buffer.from(grant.privateKey, "base64url"),
      format: "der",
      type: "pkcs8",
    });
    for (const body of [
      { ...original.body, v: 1, data },
      { ...original.body, data },
    ]) {
      const sig = NodeCrypto.sign(
        null,
        Buffer.from(`work-hub personal network web grant v1\0${canonical(body)}`),
        key,
      ).toString("base64url");
      const forged = Buffer.from(canonical({ body, sig })).toString("base64url");
      expect(() => checkWebResult(packet, forged, grant.approval)).toThrow();
    }
  });
});
