// oxlint-disable effecttsgo/node-builtin-import -- The TLS fixture uses local sockets, filesystem paths, and certificate generation.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  dialNetworkPeer,
  startNetworkListener,
  type NetworkIdentity,
  type NetworkLink,
} from "./transport.ts";

function fixture() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "network-tls-"));
  const file = (name: string) => NodePath.join(dir, name);
  const openssl = (...args: string[]) =>
    NodeChildProcess.execFileSync("openssl", args, { stdio: "ignore" });
  openssl(
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-keyout",
    file("ca.key"),
    "-out",
    file("ca.crt"),
    "-subj",
    "/CN=Network CA",
    "-days",
    "1",
  );
  const ca = NodeFS.readFileSync(file("ca.crt"), "utf8");
  function node(id: string, role: NetworkIdentity["role"]) {
    openssl(
      "req",
      "-new",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      file(`${id}.key`),
      "-out",
      file(`${id}.csr`),
      "-subj",
      `/CN=${id}`,
    );
    openssl(
      "x509",
      "-req",
      "-in",
      file(`${id}.csr`),
      "-CA",
      file("ca.crt"),
      "-CAkey",
      file("ca.key"),
      "-CAcreateserial",
      "-out",
      file(`${id}.crt`),
      "-days",
      "1",
    );
    const cert = NodeFS.readFileSync(file(`${id}.crt`), "utf8");
    const key = NodeFS.readFileSync(file(`${id}.key`), "utf8");
    const publicKey = new NodeCrypto.X509Certificate(cert).publicKey.export({
      type: "spki",
      format: "der",
    });
    const identity = {
      id,
      role,
      pin: NodeCrypto.createHash("sha256").update(publicKey).digest("base64url"),
    };
    return { identity, tls: { cert, key, ca } };
  }
  return { node, cleanup: () => NodeFS.rmSync(dir, { recursive: true, force: true }) };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("personal network transport", () => {
  it.each(["gateway", "member"] as const)(
    "authenticates and exchanges messages with %s dialing",
    async (role) => {
      const f = fixture();
      const gateway = f.node("gateway", "gateway");
      const member = f.node("member", "member");
      const dialer = role === "gateway" ? gateway : member;
      const receiver = role === "gateway" ? member : gateway;
      const incoming = deferred<NetworkLink>();
      const outgoing = deferred<NetworkLink>();
      const listener = await startNetworkListener({
        ...receiver,
        peers: [dialer.identity],
        host: "127.0.0.1",
        port: 0,
        onLink: incoming.resolve,
      });
      try {
        await dialNetworkPeer({
          ...dialer,
          peer: receiver.identity,
          host: "127.0.0.1",
          port: listener.port,
          signal: new AbortController().signal,
          onLink: outgoing.resolve,
        });
        const [a, b] = await Promise.all([incoming.promise, outgoing.promise]);
        expect(a.peer).toEqual(dialer.identity);
        expect(b.peer).toEqual(receiver.identity);
        const messageA = deferred<unknown>();
        const messageB = deferred<unknown>();
        a.onMessage(messageA.resolve);
        b.onMessage(messageB.resolve);
        a.send({ type: "first" });
        b.send({ type: "second" });
        expect(await messageA.promise).toEqual({ type: "second" });
        expect(await messageB.promise).toEqual({ type: "first" });
        expect(() => a.send("x".repeat(16 * 1024))).toThrow();
        const closedA = deferred<void>();
        const closedB = deferred<void>();
        a.onClose(() => closedA.resolve());
        b.onClose(() => closedB.resolve());
        if (role === "gateway") a.close();
        else await listener.close();
        await Promise.all([closedA.promise, closedB.promise]);
      } finally {
        await listener.close();
        f.cleanup();
      }
    },
  );

  it("rejects wrong pins, untrusted CAs, unknown identities and same roles", async () => {
    const f = fixture();
    const other = fixture();
    const gateway = f.node("gateway", "gateway");
    const member = f.node("member", "member");
    const outsider = other.node("outsider", "member");
    const listener = await startNetworkListener({
      ...gateway,
      peers: [member.identity],
      host: "127.0.0.1",
      port: 0,
      onLink: () => {
        throw new Error("unexpected link");
      },
    });
    const dial = (node: typeof member, peer: NetworkIdentity) =>
      dialNetworkPeer({
        ...node,
        peer,
        host: "127.0.0.1",
        port: listener.port,
        signal: new AbortController().signal,
        onLink: () => {
          throw new Error("unexpected link");
        },
      });
    try {
      await expect(
        dial(member, { ...gateway.identity, pin: member.identity.pin }),
      ).rejects.toThrow();
      await expect(
        dial({ ...outsider, tls: { ...outsider.tls, ca: gateway.tls.ca } }, gateway.identity),
      ).rejects.toThrow();
      await expect(
        dial({ ...member, identity: { ...member.identity, id: "unknown" } }, gateway.identity),
      ).rejects.toThrow();
      await expect(
        dial({ ...member, identity: { ...member.identity, role: "gateway" } }, gateway.identity),
      ).rejects.toThrow();
    } finally {
      await listener.close();
      f.cleanup();
      other.cleanup();
    }
  });

  it("rejects malformed hellos and a trusted certificate claiming another enrolled identity", async () => {
    const f = fixture();
    const gateway = f.node("gateway", "gateway");
    const member = f.node("member", "member");
    const other = f.node("other", "member");
    let links = 0;
    const listener = await startNetworkListener({
      ...gateway,
      peers: [member.identity, other.identity],
      host: "127.0.0.1",
      port: 0,
      onLink: () => {
        links++;
      },
    });
    const hello = {
      type: "hello",
      version: 1,
      id: member.identity.id,
      role: "member",
      recipient: gateway.identity.id,
    };
    try {
      for (const payload of [
        { ...hello, recipient: "wrong" },
        { ...hello, version: 2 },
        { ...hello, extra: true },
        { ...hello, id: other.identity.id },
      ]) {
        const raw = NodeTls.connect({
          ...member.tls,
          host: "127.0.0.1",
          port: listener.port,
          rejectUnauthorized: true,
          checkServerIdentity: () => undefined,
          minVersion: "TLSv1.3",
          maxVersion: "TLSv1.3",
        });
        try {
          await new Promise<void>((resolve, reject) => {
            raw.once("secureConnect", resolve);
            raw.once("error", reject);
          });
          const closed = new Promise<void>((resolve) => raw.once("close", () => resolve()));
          const json = Buffer.from(JSON.stringify(payload));
          const header = Buffer.alloc(4);
          header.writeUInt32BE(json.length);
          raw.write(Buffer.concat([header, json]));
          await closed;
          expect(links).toBe(0);
        } finally {
          raw.destroy();
        }
      }
      await expect(
        dialNetworkPeer({
          ...member,
          identity: other.identity,
          peer: gateway.identity,
          host: "127.0.0.1",
          port: listener.port,
          signal: new AbortController().signal,
          onLink: () => {
            links++;
          },
        }),
      ).rejects.toThrow();
      expect(links).toBe(0);
    } finally {
      await listener.close();
      f.cleanup();
    }
  });

  it("rejects oversized frames", async () => {
    const f = fixture();
    const gateway = f.node("gateway", "gateway");
    const member = f.node("member", "member");
    const listener = await startNetworkListener({
      ...gateway,
      peers: [member.identity],
      host: "127.0.0.1",
      port: 0,
      onLink: () => {
        throw new Error("unexpected link");
      },
    });
    const raw = NodeTls.connect({
      ...member.tls,
      host: "127.0.0.1",
      port: listener.port,
      rejectUnauthorized: true,
      checkServerIdentity: () => undefined,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
    });
    try {
      await new Promise<void>((resolve, reject) => {
        raw.once("secureConnect", resolve);
        raw.once("error", reject);
      });
      const closed = new Promise<void>((resolve) => raw.once("close", () => resolve()));
      const header = Buffer.alloc(4);
      header.writeUInt32BE(16 * 1024 + 1);
      raw.write(header);
      await closed;
    } finally {
      raw.destroy();
      await listener.close();
      f.cleanup();
    }
  });

  it("honors abort while awaiting a hello", async () => {
    const f = fixture();
    const gateway = f.node("gateway", "gateway");
    const member = f.node("member", "member");
    const server = NodeTls.createServer({
      ...gateway.tls,
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
    });
    const connected = deferred<NodeTls.TLSSocket>();
    server.once("secureConnection", connected.resolve);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test address");
    const controller = new AbortController();
    const dial = dialNetworkPeer({
      ...member,
      peer: gateway.identity,
      host: "127.0.0.1",
      port: address.port,
      signal: controller.signal,
      onLink: () => {
        throw new Error("unexpected link");
      },
    });
    try {
      const socket = await connected.promise;
      controller.abort();
      await expect(dial).rejects.toThrow("aborted");
      socket.destroy();
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      f.cleanup();
    }
  });

  it("bounds unauthenticated connections and closes them with the listener", async () => {
    const f = fixture();
    const gateway = f.node("gateway", "gateway");
    const listener = await startNetworkListener({
      ...gateway,
      peers: [],
      host: "127.0.0.1",
      port: 0,
      onLink: () => {
        throw new Error("unexpected link");
      },
    });
    const sockets: NodeNet.Socket[] = [];
    try {
      for (let i = 0; i < 64; i++) {
        const socket = NodeNet.connect(listener.port, "127.0.0.1");
        sockets.push(socket);
        await new Promise<void>((resolve, reject) => {
          socket.once("connect", resolve);
          socket.once("error", reject);
        });
      }
      const excess = NodeNet.connect(listener.port, "127.0.0.1");
      sockets.push(excess);
      await new Promise<void>((resolve, reject) => {
        excess.once("close", () => resolve());
        excess.once("error", reject);
      });
      const closed = sockets
        .slice(0, 64)
        .map((socket) => new Promise<void>((resolve) => socket.once("close", () => resolve())));
      await listener.close();
      await Promise.all(closed);
    } finally {
      for (const socket of sockets) socket.destroy();
      f.cleanup();
    }
  });

  it("cancels the accepted socket deadline after the authenticated link is established", async () => {
    const f = fixture();
    const gateway = f.node("gateway", "gateway");
    const member = f.node("member", "member");
    const incoming = deferred<NetworkLink>();
    const outgoing = deferred<NetworkLink>();
    const listener = await startNetworkListener({
      ...gateway,
      peers: [member.identity],
      host: "127.0.0.1",
      port: 0,
      onLink: incoming.resolve,
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await dialNetworkPeer({
        ...member,
        peer: gateway.identity,
        host: "127.0.0.1",
        port: listener.port,
        signal: new AbortController().signal,
        onLink: outgoing.resolve,
      });
      const [a, b] = await Promise.all([incoming.promise, outgoing.promise]);
      await vi.advanceTimersByTimeAsync(10_001);
      const received = deferred<unknown>();
      a.onMessage(received.resolve);
      b.send({ type: "still-connected" });
      expect(await received.promise).toEqual({ type: "still-connected" });
    } finally {
      vi.useRealTimers();
      await listener.close();
      f.cleanup();
    }
  });

  it("keeps the acceptance deadline through TLS establishment", async () => {
    const f = fixture();
    const gateway = f.node("gateway", "gateway");
    const member = f.node("member", "member");
    const listener = await startNetworkListener({
      ...gateway,
      peers: [member.identity],
      host: "127.0.0.1",
      port: 0,
      onLink: () => {},
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const tcp = NodeNet.connect(listener.port, "127.0.0.1");
    let socket: NodeTls.TLSSocket | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        tcp.once("connect", resolve);
        tcp.once("error", reject);
      });
      await vi.advanceTimersByTimeAsync(9_000);
      socket = NodeTls.connect({
        ...member.tls,
        socket: tcp,
        rejectUnauthorized: true,
        checkServerIdentity: () => undefined,
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
      });
      await new Promise<void>((resolve, reject) => {
        socket!.once("secureConnect", resolve);
        socket!.once("error", reject);
      });
      const closed = new Promise<void>((resolve) => socket!.once("close", () => resolve()));
      await vi.advanceTimersByTimeAsync(1_001);
      await closed;
    } finally {
      vi.useRealTimers();
      socket?.destroy();
      tcp.destroy();
      await listener.close();
      f.cleanup();
    }
  });
});
