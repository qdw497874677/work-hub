// oxlint-disable effecttsgo/node-builtin-import -- The join transport uses Node TLS and cryptographic peer verification.
import * as NodeCrypto from "node:crypto";
import type * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import { NetworkEnrollmentError } from "./enrollment.ts";
import { certificatePin } from "./enrollmentCrypto.ts";

export type JoinWireRequest =
  | { type: "redeem"; memberId: string; token: string; memberLabel?: string }
  | { type: "submit"; request: string; token: string }
  | { type: "result" | "withdraw"; token: string };
export type JoinWireReply =
  | { status: "invite" | "approved"; bundle: string }
  | { status: "pending" | "refused" | "withdrawn" };

const MAX_FRAME = 32 * 1024;
const DEADLINE = 10_000;
const MAX_CONNECTIONS = 32;
const MAX_IN_FLIGHT = 16;
const RATE = 60;
const WINDOW = 60_000;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const bundlePattern = /^[A-Za-z0-9_-]{1,24576}$/;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;

function fields(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Invalid join message");
  return Object.fromEntries(Object.entries(value));
}

function requestOf(value: unknown): JoinWireRequest {
  const data = fields(value);
  if (typeof data.token !== "string" || !tokenPattern.test(data.token))
    throw new Error("Invalid join request");
  if (
    (data.type === "result" || data.type === "withdraw") &&
    Object.keys(data).sort().join(",") === "token,type"
  )
    return { type: data.type, token: data.token };
  if (
    data.type === "redeem" &&
    (Object.keys(data).sort().join(",") === "memberId,token,type" ||
      (Object.keys(data).sort().join(",") === "memberId,memberLabel,token,type" &&
        typeof data.memberLabel === "string" &&
        data.memberLabel.length <= 256)) &&
    typeof data.memberId === "string" &&
    idPattern.test(data.memberId)
  )
    return {
      type: "redeem",
      memberId: data.memberId,
      token: data.token,
      ...(typeof data.memberLabel === "string" && { memberLabel: data.memberLabel }),
    };
  if (
    data.type === "submit" &&
    Object.keys(data).sort().join(",") === "request,token,type" &&
    typeof data.request === "string" &&
    bundlePattern.test(data.request)
  )
    return { type: "submit", request: data.request, token: data.token };
  throw new Error("Invalid join request");
}

function replyOf(value: unknown): JoinWireReply {
  const data = fields(value);
  if (
    (data.status === "pending" || data.status === "refused" || data.status === "withdrawn") &&
    Object.keys(data).join(",") === "status"
  )
    return { status: data.status };
  if (
    (data.status === "invite" || data.status === "approved") &&
    Object.keys(data).sort().join(",") === "bundle,status" &&
    typeof data.bundle === "string" &&
    bundlePattern.test(data.bundle)
  )
    return { status: data.status, bundle: data.bundle };
  throw new Error("Invalid join reply");
}

function frame(value: JoinWireRequest | JoinWireReply): Buffer {
  const body = Buffer.from(JSON.stringify(value));
  if (body.length === 0 || body.length > MAX_FRAME) throw new Error("Invalid join frame");
  const output = Buffer.allocUnsafe(4 + body.length);
  output.writeUInt32BE(body.length);
  body.copy(output, 4);
  return output;
}

function readFrame(socket: NodeTls.TLSSocket, receive: (value: unknown) => void): void {
  const header = Buffer.allocUnsafe(4);
  let headerBytes = 0;
  let body: Buffer | undefined;
  let bodyBytes = 0;
  let received = false;
  socket.on("data", (chunk: Buffer) => {
    try {
      if (received) throw new Error("Extra join frame");
      let offset = 0;
      if (headerBytes < 4) {
        const count = Math.min(4 - headerBytes, chunk.length);
        chunk.copy(header, headerBytes, 0, count);
        headerBytes += count;
        offset += count;
        if (headerBytes < 4) return;
        const size = header.readUInt32BE(0);
        if (size === 0 || size > MAX_FRAME) throw new Error("Invalid join frame");
        body = Buffer.allocUnsafe(size);
      }
      if (!body || chunk.length - offset > body.length - bodyBytes)
        throw new Error("Invalid join frame");
      chunk.copy(body, bodyBytes, offset);
      bodyBytes += chunk.length - offset;
      if (bodyBytes === body.length) {
        received = true;
        receive(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
      }
    } catch {
      socket.destroy();
    }
  });
}

function peerPin(socket: NodeTls.TLSSocket): string {
  const peer = socket.getPeerCertificate();
  if (!peer.raw) throw new Error("Missing join peer certificate");
  return certificatePin(new NodeCrypto.X509Certificate(peer.raw).toString());
}

export function listenForJoin(options: {
  host: string;
  tls: { key: string; cert: string };
  onRequest: (memberPin: string, request: JoinWireRequest) => Promise<JoinWireReply>;
}): Promise<{ port: number; close: () => Promise<void> }> {
  certificatePin(options.tls.cert);
  return new Promise((resolve, reject) => {
    const sockets = new Set<NodeNet.Socket>();
    let inFlight = 0;
    let windowStart = 0;
    let attempts = 0;
    const server = NodeTls.createServer(
      {
        ...options.tls,
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
        requestCert: true,
        // Unknown self-signed members are accepted only on this disposable enrollment listener.
        rejectUnauthorized: false,
        handshakeTimeout: DEADLINE,
      },
      (socket) => {
        socket.on("error", () => socket.destroy());
        let pin: string;
        try {
          pin = peerPin(socket);
        } catch {
          socket.destroy();
          return;
        }
        readFrame(socket, (value) => {
          const request = requestOf(value);
          if (inFlight >= MAX_IN_FLIGHT) {
            socket.destroy();
            return;
          }
          inFlight++;
          void Promise.resolve()
            .then(() => options.onRequest(pin, request))
            .then((reply) => {
              if (!socket.destroyed) socket.end(frame(replyOf(reply)));
            })
            .catch(() => socket.destroy())
            .finally(() => {
              inFlight--;
            });
        });
      },
    );
    server.on("connection", (socket) => {
      // oxlint-disable-next-line effecttsgo/global-date -- Listener-local admission window bounds anonymous connection attempts.
      const now = Date.now();
      if (now - windowStart >= WINDOW || now < windowStart) {
        windowStart = now;
        attempts = 0;
      }
      if (++attempts > RATE || sockets.size >= MAX_CONNECTIONS) {
        socket.destroy();
        return;
      }
      sockets.add(socket);
      // oxlint-disable-next-line effecttsgo/global-timers -- Each accepted socket has an absolute deadline, including handshake and response.
      const timer = setTimeout(() => socket.destroy(), DEADLINE);
      socket.once("close", () => {
        clearTimeout(timer);
        sockets.delete(socket);
      });
    });
    server.once("error", reject);
    server.listen(0, options.host, () => {
      server.removeListener("error", reject);
      server.on("error", () => {});
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Invalid join listener address"));
        return;
      }
      let closing: Promise<void> | undefined;
      resolve({
        port: address.port,
        close: () =>
          (closing ??= new Promise<void>((done, fail) => {
            server.close((error) => (error ? fail(error) : done()));
            for (const socket of sockets) socket.destroy();
          })),
      });
    });
  });
}

export function exchangeJoin(options: {
  host: string;
  port: number;
  gatewayCert: string;
  gatewayPin: string;
  local: { key: string; cert: string };
  request: JoinWireRequest;
  signal?: AbortSignal;
}): Promise<JoinWireReply> {
  return new Promise((resolve, reject) => {
    let request: JoinWireRequest;
    try {
      request = requestOf(options.request);
      if (certificatePin(options.gatewayCert) !== options.gatewayPin)
        throw new Error("Invalid gateway pin");
      certificatePin(options.local.cert);
      if (options.signal?.aborted) throw new Error("Join aborted");
    } catch {
      reject(new Error("Invalid join parameters"));
      return;
    }
    const socket = NodeTls.connect({
      host: options.host,
      port: options.port,
      ...options.local,
      ca: options.gatewayCert,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      rejectUnauthorized: true,
      // The exact self-signed certificate and SPKI pin authenticate the gateway, not the route hostname.
      checkServerIdentity: () => undefined,
    });
    let settled = false;
    const fail = () => {
      if (!settled) {
        settled = true;
        reject(new NetworkEnrollmentError({ message: "Join exchange failed", reason: "network" }));
      }
      socket.destroy();
    };
    const abort = () => fail();
    // oxlint-disable-next-line effecttsgo/global-timers -- This socket owns an absolute exchange deadline.
    const timer = setTimeout(fail, DEADLINE);
    options.signal?.addEventListener("abort", abort, { once: true });
    socket.once("close", () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      fail();
    });
    socket.on("error", fail);
    socket.once("secureConnect", () => {
      try {
        const peer = socket.getPeerCertificate();
        if (
          !socket.authorized ||
          !peer.raw ||
          !peer.raw.equals(new NodeCrypto.X509Certificate(options.gatewayCert).raw) ||
          peerPin(socket) !== options.gatewayPin
        )
          throw new Error("Invalid gateway");
        readFrame(socket, (value) => {
          const reply = replyOf(value);
          settled = true;
          resolve(reply);
          socket.destroy();
        });
        socket.write(frame(request));
      } catch {
        fail();
      }
    });
  });
}
