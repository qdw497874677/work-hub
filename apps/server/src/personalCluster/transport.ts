// oxlint-disable effecttsgo/node-builtin-import -- The network transport uses Node TLS and certificate pinning.
import * as NodeCrypto from "node:crypto";
import * as NodeTls from "node:tls";
import type * as NodeNet from "node:net";

export interface NetworkIdentity {
  readonly id: string;
  readonly role: "gateway" | "member";
  readonly pin: string;
}

export interface NetworkTlsMaterial {
  readonly cert: string;
  readonly key: string;
  readonly ca: string;
}

export interface NetworkLink {
  readonly peer: NetworkIdentity;
  send(message: unknown): void;
  close(): void;
  onMessage(listener: (message: unknown) => void): () => void;
  onClose(listener: () => void): () => void;
}

const MAX_FRAME = 16 * 1024;
const MAX_PENDING = 256 * 1024;
const HANDSHAKE_TIMEOUT = 10_000;
const MAX_CONNECTIONS = 64;

function certificatePin(socket: NodeTls.TLSSocket): string {
  const cert = socket.getPeerCertificate();
  if (!socket.authorized || !cert.raw) throw new Error("Untrusted peer certificate");
  const publicKey = new NodeCrypto.X509Certificate(cert.raw).publicKey.export({
    type: "spki",
    format: "der",
  });
  return NodeCrypto.createHash("sha256").update(publicKey).digest("base64url");
}

function writeFrame(socket: NodeTls.TLSSocket, message: unknown): void {
  const json = JSON.stringify(message);
  if (json === undefined) throw new Error("Message is not JSON serializable");
  const size = Buffer.byteLength(json);
  if (size === 0 || size > MAX_FRAME) throw new Error("Network frame exceeds size limit");
  if (socket.destroyed) throw new Error("Network link is closed");
  if (socket.writableLength + size + 4 > MAX_PENDING) {
    socket.destroy();
    throw new Error("Network peer is not reading");
  }
  const frame = Buffer.allocUnsafe(size + 4);
  frame.writeUInt32BE(size, 0);
  frame.write(json, 4);
  socket.write(frame);
}

function establish(
  socket: NodeTls.TLSSocket,
  identity: NetworkIdentity,
  peers: readonly NetworkIdentity[],
  dialedPeer: NetworkIdentity | undefined,
  onLink: (link: NetworkLink) => void,
  onFailure: (error: Error) => void,
): void {
  let peer: NetworkIdentity | undefined;
  let linked = false;
  let closed = false;
  let failed = false;
  const messageListeners = new Set<(message: unknown) => void>();
  const closeListeners = new Set<() => void>();
  const header = Buffer.allocUnsafe(4);
  let headerBytes = 0;
  let body: Buffer | undefined;
  let bodyBytes = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  // oxlint-disable-next-line effecttsgo/global-timers -- This Node socket owns the absolute hello deadline and clears it on link or close.
  const timer = setTimeout(() => fail(new Error("Network hello timed out")), HANDSHAKE_TIMEOUT);

  function fail(error: Error): void {
    if (!linked && !closed && !failed) {
      failed = true;
      onFailure(error);
    }
    socket.destroy();
  }

  socket.on("error", (error) => fail(error));
  socket.once("close", () => {
    clearTimeout(timer);
    if (!linked && !closed && !failed)
      onFailure(new Error("Network connection closed during handshake"));
    closed = true;
    for (const listener of closeListeners) listener();
    closeListeners.clear();
    messageListeners.clear();
  });

  function receive(message: unknown): void {
    if (!linked) {
      if (typeof message !== "object" || message === null || Array.isArray(message)) {
        throw new Error("Invalid network hello");
      }
      const hello = Object.fromEntries(Object.entries(message));
      peer = peers.find((candidate) => candidate.id === hello.id);
      if (
        Object.keys(hello).length !== 5 ||
        hello.type !== "hello" ||
        hello.version !== 1 ||
        hello.recipient !== identity.id ||
        !peer ||
        peer.role === identity.role ||
        hello.role !== peer.role ||
        (dialedPeer && peer.id !== dialedPeer.id) ||
        certificatePin(socket) !== peer.pin
      )
        throw new Error("Invalid network peer hello");
      if (!dialedPeer) {
        writeFrame(socket, {
          type: "hello",
          version: 1,
          id: identity.id,
          role: identity.role,
          recipient: peer.id,
        });
      }
      const link: NetworkLink = {
        peer,
        send: (value) => writeFrame(socket, value),
        close: () => socket.destroy(),
        onMessage: (listener) => {
          messageListeners.add(listener);
          return () => {
            messageListeners.delete(listener);
          };
        },
        onClose: (listener) => {
          if (closed) queueMicrotask(listener);
          else closeListeners.add(listener);
          return () => {
            closeListeners.delete(listener);
          };
        },
      };
      onLink(link);
      linked = true;
      clearTimeout(timer);
      return;
    }
    for (const listener of messageListeners) listener(message);
  }

  socket.on("data", (chunk: Buffer) => {
    try {
      let offset = 0;
      while (offset < chunk.length && !socket.destroyed) {
        if (!body) {
          const count = Math.min(4 - headerBytes, chunk.length - offset);
          chunk.copy(header, headerBytes, offset, offset + count);
          headerBytes += count;
          offset += count;
          if (headerBytes < 4) continue;
          const size = header.readUInt32BE(0);
          if (size === 0 || size > MAX_FRAME) throw new Error("Invalid network frame length");
          body = Buffer.allocUnsafe(size);
          bodyBytes = 0;
          headerBytes = 0;
        }
        const count = Math.min(body.length - bodyBytes, chunk.length - offset);
        chunk.copy(body, bodyBytes, offset, offset + count);
        bodyBytes += count;
        offset += count;
        if (bodyBytes === body.length) {
          const value: unknown = JSON.parse(decoder.decode(body));
          body = undefined;
          receive(value);
        }
      }
    } catch {
      fail(new Error("Invalid network frame or peer"));
    }
  });

  if (dialedPeer) {
    try {
      if (certificatePin(socket) !== dialedPeer.pin || identity.role === dialedPeer.role) {
        throw new Error("Invalid network peer certificate or role");
      }
      writeFrame(socket, {
        type: "hello",
        version: 1,
        id: identity.id,
        role: identity.role,
        recipient: dialedPeer.id,
      });
    } catch (error) {
      fail(error instanceof Error ? error : new Error("Network handshake failed"));
    }
  }
}

export function startNetworkListener(options: {
  identity: NetworkIdentity;
  tls: NetworkTlsMaterial;
  peers: readonly NetworkIdentity[];
  host: string;
  port: number;
  onLink: (link: NetworkLink) => void;
}): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<NodeNet.Socket>();
    const deadlines = new Map<string, () => void>();
    const socketKey = (socket: NodeNet.Socket) =>
      `${socket.localAddress}|${socket.localPort}|${socket.remoteAddress}|${socket.remotePort}`;
    const server = NodeTls.createServer(
      {
        ...options.tls,
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
        requestCert: true,
        rejectUnauthorized: true,
        handshakeTimeout: HANDSHAKE_TIMEOUT,
      },
      (socket) => {
        const cancelDeadline = deadlines.get(socketKey(socket));
        if (!cancelDeadline) {
          socket.destroy();
          return;
        }
        establish(
          socket,
          options.identity,
          options.peers,
          undefined,
          (link) => {
            options.onLink(link);
            cancelDeadline();
          },
          () => {},
        );
      },
    );
    server.on("connection", (socket) => {
      if (sockets.size >= MAX_CONNECTIONS) {
        socket.destroy();
        return;
      }
      sockets.add(socket);
      const key = socketKey(socket);
      // oxlint-disable-next-line effecttsgo/global-timers -- The accepted TCP socket owns an absolute authentication deadline, cancelled on link or close.
      const timer = setTimeout(() => socket.destroy(), HANDSHAKE_TIMEOUT);
      const cancelDeadline = () => {
        clearTimeout(timer);
        if (deadlines.get(key) === cancelDeadline) deadlines.delete(key);
      };
      deadlines.set(key, cancelDeadline);
      socket.once("close", () => {
        cancelDeadline();
        sockets.delete(socket);
      });
    });
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.removeListener("error", reject);
      // Keep listener errors from becoming uncaught after startup.
      server.on("error", () => {});
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Network listener has no TCP address"));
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

export function dialNetworkPeer(options: {
  identity: NetworkIdentity;
  tls: NetworkTlsMaterial;
  peer: NetworkIdentity;
  host: string;
  port: number;
  signal: AbortSignal;
  onLink: (link: NetworkLink) => void;
}): Promise<void> {
  return new Promise((resolve, reject) => {
    if (options.signal.aborted) {
      reject(new Error("Network dial aborted"));
      return;
    }
    let settled = false;
    const socket = NodeTls.connect({
      ...options.tls,
      host: options.host,
      port: options.port,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      rejectUnauthorized: true,
      // Routes are hints; the enrolled SPKI pin, not a DNS name, authenticates the peer.
      checkServerIdentity: () => undefined,
    });
    // oxlint-disable-next-line effecttsgo/global-timers -- This Node socket owns the absolute connection deadline and clears it on link or close.
    const timer = setTimeout(
      () => fail(new Error("Network handshake timed out")),
      HANDSHAKE_TIMEOUT,
    );
    const abort = () => fail(new Error("Network dial aborted"));
    function fail(error: Error): void {
      if (!settled) {
        settled = true;
        reject(error);
      }
      socket.destroy();
    }
    options.signal.addEventListener("abort", abort, { once: true });
    socket.once("close", () => {
      clearTimeout(timer);
      options.signal.removeEventListener("abort", abort);
      if (!settled) {
        settled = true;
        reject(new Error("Network connection closed during handshake"));
      }
    });
    socket.on("error", fail);
    socket.once("secureConnect", () => {
      establish(
        socket,
        options.identity,
        [options.peer],
        options.peer,
        (link) => {
          options.onLink(link);
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve();
          }
        },
        fail,
      );
    });
  });
}
