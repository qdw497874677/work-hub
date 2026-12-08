import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AssetCreateUrlResult, AttachmentCreateUploadUrlResult } from "./assets.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import {
  PersonalNetworkSetEnabledInput,
  PersonalNetworkEnrollmentAction,
  PersonalNetworkWebAccessInput,
  PersonalNetworkWebProjectsInput,
  PersonalNetworkWebProjectsResult,
} from "./personalNetwork.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

const decodePersonalNetworkSetEnabled = Schema.decodeUnknownExit(PersonalNetworkSetEnabledInput);

describe("WebSocket RPC contracts", () => {
  it("bounds personal network web inputs and projections", () => {
    const access = Schema.decodeUnknownExit(PersonalNetworkWebAccessInput);
    const projects = Schema.decodeUnknownExit(PersonalNetworkWebProjectsInput);
    const result = Schema.decodeUnknownExit(PersonalNetworkWebProjectsResult);
    expect(Exit.isFailure(access({ type: "approve", request: "x" }))).toBe(true);
    expect(Exit.isFailure(access({ type: "approve", request: "x", expectedEntryId: "" }))).toBe(
      true,
    );
    expect(
      Exit.isSuccess(
        access({ type: "approve", request: "é".repeat(4096), expectedEntryId: "entry" }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        access({ type: "approve", request: "é".repeat(4097), expectedEntryId: "entry" }),
      ),
    ).toBe(true);
    expect(Exit.isFailure(access({ type: "request", targetId: "x".repeat(257) }))).toBe(true);
    expect(Exit.isSuccess(access({ type: "request", targetId: "C", managed: true }))).toBe(true);
    for (const permissions of [[], ["sessions.list", "sessions.list"], ["terminals.operate"]]) {
      expect(
        Exit.isFailure(
          access({
            type: "approve",
            request: "r",
            expectedEntryId: "B",
            policy: { projectId: "p", permissions },
          }),
        ),
      ).toBe(true);
    }
    expect(
      Exit.isSuccess(
        access({
          type: "approve",
          request: "r",
          expectedEntryId: "B",
          policy: {
            projectId: "p",
            permissions: ["sessions.list", "files.read", "terminals.list"],
          },
        }),
      ),
    ).toBe(true);
    for (const operation of [
      { type: "sessions.list", projectId: "p" },
      { type: "files.read", projectId: "p", relativePath: "readme.txt" },
      { type: "terminals.list", projectId: "p" },
    ])
      expect(Exit.isSuccess(projects({ grantId: "g", operation }))).toBe(true);
    expect(
      Exit.isFailure(
        projects({ grantId: "g", operation: { type: "terminals.operate", projectId: "p" } }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(projects({ grantId: "g", operation: { type: "list", cursor: -1 } })),
    ).toBe(true);
    expect(
      Exit.isFailure(
        result({
          ok: true,
          error: null,
          projects: Array.from({ length: 9 }, () => ({ id: "p", title: "P" })),
          nextCursor: null,
        }),
      ),
    ).toBe(true);
    expect(WsRpcGroup.requests.has(WS_METHODS.personalNetworkWebAccess)).toBe(true);
    expect(WsRpcGroup.requests.has(WS_METHODS.personalNetworkWebProjects)).toBe(true);
  });
  it("serializes personal network status without extra private fields", () => {
    const rpc = WsRpcGroup.requests.get(WS_METHODS.personalNetworkStatus);
    if (rpc === undefined) throw new Error("personalNetwork.status is not registered");
    const encode = Schema.encodeSync(Schema.toCodecJson(rpc.successSchema));
    const wire = JSON.parse(
      JSON.stringify(
        encode({
          configured: true,
          enabled: true,
          running: true,
          role: "member",
          environmentId: "env",
          connectedPeerIds: ["peer"],
          peerIds: ["peer"],
          problem: null,
          address: "secret-address",
          secret: "secret-key",
        }),
      ),
    );
    expect(wire).toEqual({
      configured: true,
      enabled: true,
      running: true,
      role: "member",
      environmentId: "env",
      connectedPeerIds: ["peer"],
      peerIds: ["peer"],
      problem: null,
    });
    expect(Exit.isFailure(decodePersonalNetworkSetEnabled({ enabled: "true" }))).toBe(true);
  });
  it("bounds enrollment inputs and serializes only public identity fields", () => {
    const decode = Schema.decodeUnknownExit(PersonalNetworkEnrollmentAction);
    expect(Exit.isSuccess(decode({ type: "finish", bundle: "a".repeat(24 * 1024) }))).toBe(true);
    expect(Exit.isFailure(decode({ type: "finish", bundle: "é".repeat(12 * 1024 + 1) }))).toBe(
      true,
    );
    expect(
      Exit.isFailure(
        decode({
          type: "invite",
          memberId: "a".repeat(257),
          dialer: "member",
          endpoint: { host: "x", port: 1 },
        }),
      ),
    ).toBe(true);
    const rpc = WsRpcGroup.requests.get(WS_METHODS.personalNetworkEnroll);
    if (rpc === undefined) throw new Error("personalNetwork.enroll is not registered");
    const encode = Schema.encodeSync(Schema.toCodecJson(rpc.successSchema));
    expect(
      encode({
        ok: true,
        message: null,
        bundle: null,
        identity: {
          id: "id",
          pin: "pin",
          role: "member",
          enabled: false,
          peerIds: [],
          key: "private",
          cert: "private",
        },
        private: "secret",
      }),
    ).toEqual({
      ok: true,
      message: null,
      bundle: null,
      identity: { id: "id", pin: "pin", role: "member", enabled: false, peerIds: [] },
    });
  });
  it("only accepts asset and upload URLs on their own server routes", () => {
    const decodeAsset = Schema.decodeUnknownExit(AssetCreateUrlResult);
    const decodeUpload = Schema.decodeUnknownExit(AttachmentCreateUploadUrlResult);
    const expiresAt = 10_000;

    expect(
      Exit.isSuccess(
        decodeAsset({ relativeUrl: "/api/assets/token.sig/my%20file.png", expiresAt }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeUpload({
          relativeUrl: "/api/attachments/upload/token.sig",
          expiresAt,
          attachmentId: "attachment",
        }),
      ),
    ).toBe(true);

    for (const relativeUrl of [
      "data:text/plain,hello",
      "file:///tmp/document",
      "https://other.example/document",
      "//other.example/document",
      "/api/assets/token/../../../other",
    ]) {
      expect(Exit.isFailure(decodeAsset({ relativeUrl, expiresAt }))).toBe(true);
      expect(
        Exit.isFailure(decodeUpload({ relativeUrl, expiresAt, attachmentId: "attachment" })),
      ).toBe(true);
    }
  });

  it("rejects server-internal commands sent to dispatchCommand", () => {
    const dispatchCommand = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatchCommand === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatchCommand.payloadSchema);

    expect(
      Exit.isFailure(
        decode({
          type: "checkpoint.rollback.fail",
          commandId: "forged-rollback-failure",
          threadId: "thread-1",
          requestId: "rollback-1",
          message: "Forged failure.",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          type: "checkpoint.rollback",
          commandId: "rollback-1",
          threadId: "thread-1",
          scopeId: "scope-1",
          checkpointId: "checkpoint-1",
        }),
      ),
    ).toBe(true);
  });

  it("lets the server pick a new worktree's folder", () => {
    const createWorktree = WsRpcGroup.requests.get(WS_METHODS.vcsCreateWorktree);
    if (createWorktree === undefined) throw new Error("vcs.createWorktree is not registered");
    const decode = Schema.decodeUnknownExit(createWorktree.payloadSchema);
    const request = { cwd: "/repo", refName: "main", newRefName: "feature/x" };

    expect(Exit.isSuccess(decode({ ...request, path: null }))).toBe(true);
    expect(Exit.isFailure(decode({ ...request, path: "/repo/.git/hooks" }))).toBe(true);
  });
});
