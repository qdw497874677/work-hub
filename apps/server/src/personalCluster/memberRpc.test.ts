// oxlint-disable effecttsgo/global-date -- Real certificates and the connector use the wall clock.
import { describe, expect, it, vi } from "vite-plus/test";
import {
  AuthSessionId,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  CommandId,
  MessageId,
  ThreadId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadLaunchInput,
  AuthStandardClientScopes,
  ORCHESTRATION_V2_WS_METHODS,
  WS_METHODS,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as NetAddress from "effect/net/NetAddress";
import { certificatePin, generateEnrollmentIdentity } from "./enrollmentCrypto.ts";
import {
  createMemberRpcConnector,
  createMemberRpcProofVerifier,
  isMemberRpcAllowed,
  signMemberRpcProof,
} from "./memberRpc.ts";
import type { EnrollmentRoster } from "./enrollment.ts";
import type { MemberRpcOptions } from "./memberRpc.ts";

describe("member RPC admission", () => {
  it("binds the signed proof to live source, target and roster and consumes it once", async () => {
    const [source, target, attacker] = await Promise.all([
      generateEnrollmentIdentity("source"),
      generateEnrollmentIdentity("target"),
      generateEnrollmentIdentity("attacker"),
    ]);
    const roster: EnrollmentRoster = {
      version: 2,
      id: "gateway",
      cert: target.cert,
      role: "gateway",
      enabled: true,
      peers: [
        { id: "source", role: "member", pin: certificatePin(source.cert), cert: source.cert },
      ],
      pending: [],
      completed: [],
    };
    const sourceRoster: EnrollmentRoster = {
      ...roster,
      id: "source",
      cert: source.cert,
      role: "member",
      peers: [
        { id: "gateway", role: "gateway", pin: certificatePin(target.cert), cert: target.cert },
      ],
    };
    // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- Certificate validity is checked against real time, not elapsed time.
    const now = Date.now();
    const session = {
      sessionId: AuthSessionId.make("session-1"),
      subject: "one-time-token",
      method: "browser-session-cookie" as const,
      scopes: [...AuthStandardClientScopes],
      expiresAt: DateTime.makeUnsafe(now + 120_000),
    };
    const sign = (key = source.key, certRoster = sourceRoster) =>
      signMemberRpcProof({
        roster: certRoster,
        key,
        targetId: "gateway",
        session,
        now,
        nonce: "a".repeat(32),
        targetConnected: true,
      });
    const proof = sign();
    const verify = createMemberRpcProofVerifier();
    const input = {
      roster,
      sourceId: "source",
      targetId: "gateway",
      proof,
      now,
      sourceConnected: true,
      trust: "roster" as const,
    };
    expect(() => verify({ ...input, sourceId: "other" })).toThrow();
    expect(() => verify({ ...input, targetId: "other" })).toThrow();
    expect(() => verify({ ...input, sourceConnected: false })).toThrow();
    expect(() => verify({ ...input, now: now + 30_000 })).toThrow();
    expect(() => verify({ ...input, roster: { ...roster, peers: [] } })).toThrow();
    const fakeRoster = { ...sourceRoster, cert: attacker.cert };
    expect(() => verify({ ...input, proof: sign(attacker.key, fakeRoster) })).toThrow();
    expect(() => verify({ ...input, trust: "gateway-attested" })).toThrow();
    expect(verify(input)).toMatchObject({ sessionId: session.sessionId, expiresAt: now + 120_000 });
    expect(() => verify(input)).toThrow();
    expect(() =>
      signMemberRpcProof({
        roster: sourceRoster,
        key: source.key,
        targetId: "gateway",
        session: { ...session, method: "bearer-access-token" },
        now,
        nonce: "b".repeat(32),
        targetConnected: true,
      }),
    ).toThrow();
    expect(() =>
      signMemberRpcProof({
        roster: sourceRoster,
        key: source.key,
        targetId: "gateway",
        session: { ...session, subject: "mcp-client" },
        now,
        nonce: "b".repeat(32),
        targetConnected: true,
      }),
    ).toThrow();
    expect(() =>
      signMemberRpcProof({
        roster: sourceRoster,
        key: source.key,
        targetId: "gateway",
        session: { ...session, scopes: [] },
        now,
        nonce: "b".repeat(32),
        targetConnected: true,
      }),
    ).toThrow();
  });
  it("admits only native text conversation operations and denies capability widening", () => {
    expect(isMemberRpcAllowed(WS_METHODS.serverGetConfig, {})).toBe(true);
    expect(isMemberRpcAllowed(WS_METHODS.personalClusterRouteSession, {})).toBe(true);
    expect(isMemberRpcAllowed(ORCHESTRATION_V2_WS_METHODS.subscribeShell, {})).toBe(true);
    expect(isMemberRpcAllowed(ORCHESTRATION_V2_WS_METHODS.subscribeThread, {})).toBe(true);
    const ids = { commandId: CommandId.make("cmd"), threadId: ThreadId.make("thread") };
    const message = {
      ...ids,
      type: "message.dispatch" as const,
      createdBy: "user" as const,
      creationSource: "web" as const,
      messageId: MessageId.make("msg"),
      text: "hello from B",
      attachments: [],
      dispatchMode: { type: "start_immediately" as const },
    } satisfies OrchestrationV2Command;
    const launch = {
      ...ids,
      projectId: ProjectId.make("project"),
      title: "New thread",
      modelSelection: { instanceId: ProviderInstanceId.make("replay"), model: "replay" },
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      workspaceStrategy: { type: "root" as const },
      initialMessage: { messageId: MessageId.make("msg"), text: "hello", attachments: [] },
    } satisfies OrchestrationV2ThreadLaunchInput;
    expect(isMemberRpcAllowed(ORCHESTRATION_V2_WS_METHODS.launchThread, launch)).toBe(true);
    const group = { id: "review", name: "Review" };
    expect(isMemberRpcAllowed(ORCHESTRATION_V2_WS_METHODS.launchThread, { ...launch, group })).toBe(
      false,
    );
    expect(
      isMemberRpcAllowed(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
        ...ids,
        type: "thread.create",
        branch: null,
        worktreePath: null,
        group,
      }),
    ).toBe(false);
    expect(
      isMemberRpcAllowed(ORCHESTRATION_V2_WS_METHODS.launchThread, {
        ...launch,
        workspaceStrategy: { type: "worktree", baseRef: "main" },
      }),
    ).toBe(false);
    expect(isMemberRpcAllowed(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, message)).toBe(true);
    expect(
      isMemberRpcAllowed(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
        ...message,
        guestMessageId: "guest",
      }),
    ).toBe(false);
    expect(
      isMemberRpcAllowed(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
        ...message,
        attachments: [{}],
      }),
    ).toBe(false);
    const commands: OrchestrationV2Command[] = [
      { ...ids, type: "thread.visit", visitedAt: "2026-01-01T00:00:00.000Z" },
      { ...ids, type: "thread.stop" },
      { ...ids, type: "run.interrupt", runId: RunId.make("run") },
      {
        ...ids,
        type: "runtime-request.respond",
        requestId: RuntimeRequestId.make("request"),
        decision: "accept",
      },
      {
        ...ids,
        type: "runtime-request.respond",
        requestId: RuntimeRequestId.make("question"),
        answers: {},
      },
    ];
    for (const command of commands) {
      expect(isMemberRpcAllowed(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, command)).toBe(true);
    }
    const rename = { type: "thread.metadata.update", commandId: "c", threadId: "t", title: "name" };
    expect(isMemberRpcAllowed(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, rename)).toBe(true);
    expect(
      isMemberRpcAllowed(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
        ...rename,
        branch: "other",
      }),
    ).toBe(false);
    expect(
      isMemberRpcAllowed(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
        ...rename,
        regenerateTitle: true,
      }),
    ).toBe(false);
    for (const tag of [
      WS_METHODS.assetsCreateUrl,
      WS_METHODS.attachmentsCreateUploadUrl,
      WS_METHODS.mcpAppsCallTool,
      WS_METHODS.terminalWrite,
      WS_METHODS.projectsWriteFile,
      WS_METHODS.providerAuthLogout,
      WS_METHODS.peerLinksList,
      ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      "unknown",
    ]) {
      expect(isMemberRpcAllowed(tag, {})).toBe(false);
    }
  });
  it("orders native bursts, bounds admission to the local listener, and revokes on close", async () => {
    const [source, target] = await Promise.all([
      generateEnrollmentIdentity("source"),
      generateEnrollmentIdentity("gateway"),
    ]);
    const sourceRoster: EnrollmentRoster = {
      version: 2,
      id: "source",
      cert: source.cert,
      role: "member",
      enabled: true,
      peers: [
        { id: "gateway", role: "gateway", pin: certificatePin(target.cert), cert: target.cert },
      ],
      pending: [],
      completed: [],
    };
    const roster: EnrollmentRoster = {
      ...sourceRoster,
      id: "gateway",
      cert: target.cert,
      role: "gateway",
      peers: [
        { id: "source", role: "member", pin: certificatePin(source.cert), cert: source.cert },
      ],
    };
    // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- The connector signs against real time, not elapsed time.
    const now = Date.now();
    const proof = signMemberRpcProof({
      roster: sourceRoster,
      key: source.key,
      targetId: "gateway",
      now,
      nonce: "a".repeat(32),
      targetConnected: true,
      session: {
        sessionId: AuthSessionId.make("source-session"),
        subject: "one-time-token",
        method: "browser-session-cookie",
        scopes: [...AuthStandardClientScopes],
        expiresAt: DateTime.makeUnsafe(now + 120_000),
      },
    });
    let socket!: FakeSocket;
    class FakeSocket extends EventTarget {
      static OPEN = 1;
      readyState = 0;
      bufferedAmount = 0;
      binaryType = "blob";
      url: string;
      constructor(url: URL) {
        super();
        this.url = url.toString();
        socket = this;
        queueMicrotask(() => {
          this.readyState = 1;
          this.dispatchEvent(new Event("open"));
        });
      }
      send(_text: string) {}
      close() {
        this.readyState = 3;
      }
    }
    vi.stubGlobal("WebSocket", FakeSocket);
    try {
      const sessionId = AuthSessionId.make("route-session");
      const revoke = vi.fn(() => Effect.succeed(true));
      const issueSession = vi.fn(
        (_input: Parameters<MemberRpcOptions["auth"]["issueSession"]>[0]) =>
          Effect.succeed({
            sessionId,
            token: "secret",
            expiresAt: DateTime.makeUnsafe(now + 100_000),
          }),
      );
      const auth = {
        issueSession,
        issueWebSocketTicket: () =>
          Effect.succeed({
            ticket: Redacted.make("ticket"),
            expiresAt: DateTime.makeUnsafe(now + 1000),
          }),
        revokeSession: revoke,
      } as unknown as MemberRpcOptions["auth"];
      const connector = createMemberRpcConnector({
        roster: () => roster,
        key: () => target.key,
        connected: () => true,
        address: () => NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 5555),
        auth,
      });
      let finish!: () => void;
      const blocked = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const received: string[] = [];
      let delivered!: () => void;
      const both = new Promise<void>((resolve) => {
        delivered = resolve;
      });
      const channel = await connector.acceptEnvironment(
        "source",
        proof,
        {
          message: async (text) => {
            received.push(text);
            if (text === "one") await blocked;
            else delivered();
          },
          closed: () => {},
        },
        new AbortController().signal,
      );
      expect(socket.url).toBe("ws://127.0.0.1:5555/ws?orchestrationProtocol=2&wsTicket=ticket");
      expect(connector.isRouteSession(sessionId)).toBe(true);
      expect(issueSession.mock.calls[0]?.[0]).toMatchObject({
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      });
      socket.dispatchEvent(new MessageEvent("message", { data: "one" }));
      socket.dispatchEvent(new MessageEvent("message", { data: "two" }));
      expect(received).toEqual(["one"]);
      finish();
      await both;
      expect(received).toEqual(["one", "two"]);
      channel.close();
      expect(connector.isRouteSession(sessionId)).toBe(false);
      expect(revoke).toHaveBeenCalledWith(sessionId);
      for (const [bind, expected] of [
        ["127.0.0.3", "127.0.0.3"],
        ["192.168.1.9", "192.168.1.9"],
        ["0.0.0.0", "127.0.0.1"],
        ["::", "[::1]"],
        ["::1", "[::1]"],
      ]) {
        const next = createMemberRpcConnector({
          roster: () => roster,
          key: () => target.key,
          connected: () => true,
          address: () => NetAddress.inetAddressFromIpStringUnsafe(bind!, 5555),
          auth,
        });
        const connection = await next.acceptEnvironment(
          "source",
          proof,
          { message: async () => {}, closed: () => {} },
          new AbortController().signal,
        );
        expect(socket.url).toBe(`ws://${expected}:5555/ws?orchestrationProtocol=2&wsTicket=ticket`);
        connection.close();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
