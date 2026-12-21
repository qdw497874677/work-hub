// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- Member proofs use Node cryptography, wall-clock expiry, and native deadlines.
import * as NodeCrypto from "node:crypto";
import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as NetAddress from "effect/net/NetAddress";
import {
  isPairedFullBrowser,
  type AuthenticatedSession,
  type EnvironmentAuth,
} from "../auth/EnvironmentAuth.ts";
import { MEMBER_ROUTE_SUBJECT_PREFIX } from "../auth/memberRouteSubject.ts";
import { parseManagedEndpointLocalOrigin } from "../cloud/linkChecks.ts";
import type { EnrollmentRoster } from "./enrollment.ts";
import { certificatePin, signBundle, verifyBundle } from "./enrollmentCrypto.ts";
import type { EnvironmentAccept, EnvironmentChannel } from "./memberStreams.ts";

const fail = (): never => {
  throw new Error("Personal network environment unavailable");
};
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;
const NONCE = /^[a-f0-9]{32}$/;
const PROOF_TTL = 30_000;
const SESSION_TTL = 300_000;
const MAX_MESSAGE = 4 * 1024 * 1024;

type Proof = {
  sourceId: string;
  targetId: string;
  sessionId: string;
  expiresAt: number;
  issuedAt: number;
  deadline: number;
  nonce: string;
};
type SignInput = {
  roster: EnrollmentRoster;
  key: string;
  targetId: string;
  session: AuthenticatedSession;
  now: number;
  nonce: string;
  targetConnected: boolean;
};

export function signMemberRpcProof(input: SignInput): string {
  const { roster, session, now } = input;
  const expiresAt = session.expiresAt?.epochMilliseconds;
  if (
    !roster.enabled ||
    !input.targetConnected ||
    !ID.test(roster.id) ||
    !ID.test(input.targetId) ||
    roster.id === input.targetId ||
    !isPairedFullBrowser(session) ||
    !expiresAt ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= now ||
    !Number.isSafeInteger(now) ||
    !NONCE.test(input.nonce)
  )
    return fail();
  if (roster.role === "gateway" && !roster.peers.some((p) => p.id === input.targetId)) fail();
  return signBundle(
    "environment-open",
    {
      sourceId: roster.id,
      targetId: input.targetId,
      sessionId: session.sessionId,
      expiresAt,
      issuedAt: now,
      deadline: Math.min(now + PROOF_TTL, expiresAt),
      nonce: input.nonce,
    },
    roster.cert,
    input.key,
  );
}

type VerifyMemberRpcInput = {
  roster: EnrollmentRoster;
  sourceId: string;
  targetId: string;
  proof: string;
  now: number;
  sourceConnected: boolean;
  trust: "roster" | "gateway-attested";
};
function verifyMemberRpcProof(input: VerifyMemberRpcInput): Proof {
  const signed = verifyBundle("environment-open", input.proof);
  const p = signed.payload;
  if (!p || typeof p !== "object" || Array.isArray(p)) return fail();
  const value = Object.fromEntries(Object.entries(p));
  if (input.trust !== "roster" && input.trust !== "gateway-attested") return fail();
  if (
    Object.keys(value).sort().join(",") !==
      "deadline,expiresAt,issuedAt,nonce,sessionId,sourceId,targetId" ||
    typeof value.sourceId !== "string" ||
    !ID.test(value.sourceId) ||
    value.sourceId !== input.sourceId ||
    typeof value.targetId !== "string" ||
    !ID.test(value.targetId) ||
    value.targetId !== input.targetId ||
    value.targetId === value.sourceId ||
    typeof value.sessionId !== "string" ||
    value.sessionId.length < 1 ||
    value.sessionId.length > 256 ||
    typeof value.nonce !== "string" ||
    !NONCE.test(value.nonce) ||
    typeof value.issuedAt !== "number" ||
    !Number.isSafeInteger(value.issuedAt) ||
    typeof value.expiresAt !== "number" ||
    !Number.isSafeInteger(value.expiresAt) ||
    typeof value.deadline !== "number" ||
    !Number.isSafeInteger(value.deadline) ||
    !Number.isSafeInteger(input.now) ||
    value.issuedAt > input.now ||
    value.deadline <= input.now ||
    value.deadline > value.expiresAt ||
    value.deadline - value.issuedAt > PROOF_TTL ||
    !input.roster.enabled ||
    !input.sourceConnected
  )
    return fail();
  if (input.trust === "roster") {
    if (
      !(
        input.roster.id === input.sourceId &&
        input.roster.cert === signed.cert &&
        certificatePin(input.roster.cert) === signed.pin
      ) &&
      !input.roster.peers.some(
        (peer) =>
          peer.id === input.sourceId && peer.pin === signed.pin && peer.cert === signed.cert,
      )
    )
      return fail();
  } else if (
    input.roster.role !== "member" ||
    input.roster.peers.length !== 1 ||
    input.roster.peers[0]?.role !== "gateway"
  )
    return fail();
  return {
    sourceId: value.sourceId,
    targetId: value.targetId,
    sessionId: value.sessionId,
    expiresAt: value.expiresAt,
    issuedAt: value.issuedAt,
    deadline: value.deadline,
    nonce: value.nonce,
  };
}

export function createMemberRpcProofVerifier() {
  const seen = new Map<string, number>();
  return (input: VerifyMemberRpcInput): Proof => {
    const proof = verifyMemberRpcProof(input);
    for (const [key, deadline] of seen) if (deadline <= input.now) seen.delete(key);
    const key = JSON.stringify([proof.sourceId, proof.nonce]);
    if (seen.has(key) || seen.size >= 4096) return fail();
    seen.set(key, proof.deadline);
    return proof;
  };
}

const allowed = new Set<string>([
  WS_METHODS.personalClusterRouteSession,
  WS_METHODS.serverProbe,
  WS_METHODS.serverGetConfig,
  WS_METHODS.subscribeServerConfig,
  WS_METHODS.subscribeServerLifecycle,
  ORCHESTRATION_V2_WS_METHODS.subscribeShell,
  ORCHESTRATION_V2_WS_METHODS.subscribeThread,
  ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput,
  ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
  ORCHESTRATION_V2_WS_METHODS.getTurnItem,
  ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot,
  ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
  ORCHESTRATION_V2_WS_METHODS.getProjectThreadLineage,
  ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
  ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
  ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads,
  ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds,
  ORCHESTRATION_V2_WS_METHODS.searchThread,
  ORCHESTRATION_V2_WS_METHODS.searchThreadStream,
  ORCHESTRATION_V2_WS_METHODS.searchThreads,
]);
export function isMemberRpcAllowed(tag: string, payload: unknown): boolean {
  if (allowed.has(tag)) return true;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return false;
  const command = Object.fromEntries(Object.entries(payload));
  const plainMessage = (message: unknown) => {
    if (typeof message !== "object" || message === null || Array.isArray(message)) return false;
    const value = Object.fromEntries(Object.entries(message));
    return (
      Array.isArray(value.attachments) &&
      value.attachments.length === 0 &&
      value.context === undefined
    );
  };
  if (tag === ORCHESTRATION_V2_WS_METHODS.launchThread) {
    const strategy = command.workspaceStrategy;
    return (
      typeof strategy === "object" &&
      strategy !== null &&
      !Array.isArray(strategy) &&
      Object.entries(strategy).every(([key]) => key === "type") &&
      "type" in strategy &&
      strategy.type === "root" &&
      command.group === undefined &&
      (command.initialMessage === undefined || plainMessage(command.initialMessage))
    );
  }
  if (tag !== ORCHESTRATION_V2_WS_METHODS.dispatchCommand) return false;
  switch (command.type) {
    case "thread.metadata.update":
      return (
        typeof command.title === "string" &&
        Object.keys(command).every((key) =>
          ["type", "commandId", "threadId", "title"].includes(key),
        )
      );
    case "thread.create":
      return (
        command.branch === null &&
        command.worktreePath === null &&
        [
          "toolOverrides",
          "linkOrigin",
          "delegatedFrom",
          "workflowRun",
          "group",
          "importedNativeThread",
          "initialMessage",
        ].every((key) => command[key] === undefined)
      );
    case "message.dispatch": {
      const mode = command.dispatchMode;
      return (
        plainMessage(command) &&
        [
          "guestMessageId",
          "scheduledTaskId",
          "senderThreadId",
          "linkedSender",
          "notification",
          "delegatedCompletion",
          "outputSchema",
        ].every((key) => command[key] === undefined) &&
        typeof mode === "object" &&
        mode !== null &&
        "type" in mode &&
        mode.type !== "defer_start"
      );
    }
    case "runtime-request.respond":
      return command.attachmentsByQuestionId === undefined;
    case "thread.visit":
    case "thread.stop":
    case "run.interrupt":
    case "thread.user-input.dismiss":
      return true;
    default:
      return false;
  }
}

export type MemberRpcOptions = {
  readonly roster: () => EnrollmentRoster | null;
  readonly key: () => string;
  readonly connected: (id: string) => boolean;
  readonly address: () => NetAddress.InetAddress;
  readonly auth: EnvironmentAuth["Service"];
};
export type MemberRpcService = {
  readonly sign: (targetId: string, session: AuthenticatedSession) => string;
  readonly verifyGatewayOpen: (sourceId: string, targetId: string, proof: string) => void;
  readonly acceptEnvironment: EnvironmentAccept;
  readonly isRouteSession: (sessionId: string) => boolean;
};
export function createMemberRpcConnector(options: MemberRpcOptions): MemberRpcService {
  const active = new Set<string>();
  const verifyGateway = createMemberRpcProofVerifier();
  const verifyTarget = createMemberRpcProofVerifier();
  const roster = () => options.roster() ?? fail();
  return {
    sign: (targetId, session) =>
      signMemberRpcProof({
        roster: roster(),
        key: options.key(),
        targetId,
        session,
        now: Date.now(),
        nonce: NodeCrypto.randomBytes(16).toString("hex"),
        targetConnected: options.connected(targetId),
      }),
    verifyGatewayOpen: (sourceId, targetId, proof) => {
      const r = roster();
      if (r.role !== "gateway" || !options.connected(targetId)) fail();
      verifyGateway({
        roster: r,
        sourceId,
        targetId,
        proof,
        now: Date.now(),
        sourceConnected: options.connected(sourceId),
        trust: "roster",
      });
    },
    isRouteSession: (sessionId) => active.has(sessionId),
    acceptEnvironment: async (sourceId, token, callbacks, signal): Promise<EnvironmentChannel> => {
      const r = roster();
      const proof = verifyTarget({
        roster: r,
        sourceId,
        targetId: r.id,
        proof: token,
        now: Date.now(),
        sourceConnected: options.connected(sourceId),
        trust:
          r.role === "gateway" || r.peers.some((p) => p.id === sourceId)
            ? "roster"
            : "gateway-attested",
      });
      const ttl = Math.min(SESSION_TTL, proof.expiresAt - Date.now() - 1000);
      if (signal.aborted || ttl <= 0) return fail();
      const address = options.address();
      const host = NetAddress.isUnspecified(address.address)
        ? address._tag === "InetAddressV6"
          ? "[::1]"
          : "127.0.0.1"
        : NetAddress.formatUrlHostString(NetAddress.formatIp(address.address));
      const { wsBaseUrl } = parseManagedEndpointLocalOrigin(`http://${host}:${address.port}`);
      const actor = MEMBER_ROUTE_SUBJECT_PREFIX + NodeCrypto.randomUUID();
      const session = await Effect.runPromise(
        options.auth.issueSession({
          ttl: Duration.millis(ttl),
          subject: actor,
          label: actor,
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        }),
      );
      active.add(session.sessionId);
      let socket: WebSocket | undefined;
      let ended = false;
      let queuedBytes = 0;
      let delivering = false;
      let failOpening: (() => void) | undefined;
      const queue: string[] = [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      const close = () => {
        if (ended) return;
        ended = true;
        active.delete(session.sessionId);
        signal.removeEventListener("abort", close);
        failOpening?.();
        queue.length = 0;
        queuedBytes = 0;
        if (timer) clearTimeout(timer);
        try {
          socket?.close();
        } catch {
          /* Ignore socket teardown errors. */
        }
        void Effect.runPromise(options.auth.revokeSession(session.sessionId)).catch(() => {});
        try {
          callbacks.closed();
        } catch {
          /* Observer isolation. */
        }
      };
      signal.addEventListener("abort", close, { once: true });
      timer = setTimeout(
        close,
        Math.max(0, Math.min(session.expiresAt.epochMilliseconds, proof.expiresAt) - Date.now()),
      );
      try {
        if (signal.aborted || session.expiresAt.epochMilliseconds > proof.expiresAt) return fail();
        const ticket = await Effect.runPromise(
          options.auth.issueWebSocketTicket({ sessionId: session.sessionId }, { use: "rpc" }),
        );
        if (ended || signal.aborted) return fail();
        const url = new URL("/ws", wsBaseUrl);
        url.searchParams.set(
          ORCHESTRATION_PROTOCOL_QUERY_PARAM,
          String(ORCHESTRATION_PROTOCOL_VERSION),
        );
        url.searchParams.set("wsTicket", Redacted.value(ticket.ticket));
        socket = new WebSocket(url);
        socket.binaryType = "arraybuffer";
        const drain = async () => {
          if (delivering) return;
          delivering = true;
          try {
            while (queue.length) {
              if (ended) break;
              const text = queue.shift()!;
              await callbacks.message(text);
              if (!ended) queuedBytes -= Buffer.byteLength(text);
            }
          } catch {
            close();
          } finally {
            delivering = false;
          }
        };
        socket.addEventListener("message", (event) => {
          if (ended || typeof event.data !== "string") {
            close();
            return;
          }
          const size = Buffer.byteLength(event.data);
          if (size > MAX_MESSAGE || queuedBytes + size > MAX_MESSAGE || queue.length >= 256) {
            close();
            return;
          }
          queuedBytes += size;
          queue.push(event.data);
          void drain();
        });
        socket.addEventListener("close", close);
        socket.addEventListener("error", close);
        await new Promise<void>((resolve, reject) => {
          const opened = () => {
            cleanup();
            if (ended) {
              try {
                socket?.close();
              } catch {
                /* Already closed. */
              }
              reject(new Error("Personal network environment unavailable"));
            } else resolve();
          };
          const failed = () => {
            cleanup();
            reject(new Error("Personal network environment unavailable"));
          };
          const cleanup = () => {
            failOpening = undefined;
            socket?.removeEventListener("open", opened);
            socket?.removeEventListener("close", failed);
            socket?.removeEventListener("error", failed);
            signal.removeEventListener("abort", failed);
          };
          failOpening = failed;
          socket!.addEventListener("open", opened);
          socket!.addEventListener("close", failed, { once: true });
          socket!.addEventListener("error", failed, { once: true });
          signal.addEventListener("abort", failed, { once: true });
          if (ended || signal.aborted) failed();
        });
        if (ended) return fail();
        return {
          send: async (text) => {
            if (
              ended ||
              !socket ||
              socket.readyState !== WebSocket.OPEN ||
              typeof text !== "string" ||
              Buffer.from(text, "utf8").toString("utf8") !== text ||
              socket.bufferedAmount + Buffer.byteLength(text) > MAX_MESSAGE
            ) {
              close();
              return fail();
            }
            try {
              socket.send(text);
            } catch {
              close();
              return fail();
            }
          },
          close,
        };
      } catch {
        close();
        return fail();
      }
    },
  };
}
