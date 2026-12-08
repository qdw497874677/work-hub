// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import * as NodeCrypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { NetworkIdentity, NetworkLink } from "./transport.ts";

const transport = vi.hoisted(() => ({
  listener: undefined as undefined | ((link: NetworkLink) => void),
  dial: vi.fn(),
}));

vi.mock("./transport.ts", () => ({
  startNetworkListener: async ({ onLink }: { onLink: (link: NetworkLink) => void }) => {
    transport.listener = onLink;
    return { port: 1234, close: async () => {} };
  },
  dialNetworkPeer: transport.dial,
}));

vi.mock("node:timers/promises", () => ({
  setTimeout: (ms: number, _value: undefined, options: { signal: AbortSignal }) =>
    new Promise<void>((resolve, reject) => {
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- The retry test advances fake timers.
      const timer = setTimeout(() => {
        options.signal.removeEventListener("abort", abort);
        resolve();
      }, ms);
      const abort = () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      };
      if (options.signal.aborted) abort();
      else options.signal.addEventListener("abort", abort, { once: true });
    }),
}));

import { startNetworkNode } from "./node.ts";

const gateway: NetworkIdentity = { id: "gateway", role: "gateway", pin: "g" };
const b: NetworkIdentity = { id: "b", role: "member", pin: "b" };
const c: NetworkIdentity = { id: "c", role: "member", pin: "c" };
const tls = { cert: "cert", key: "key", ca: "ca" };

function fakeLink(peer: NetworkIdentity, deferredClose = false) {
  const messages: unknown[] = [];
  let onSend: (() => void) | undefined;
  const messageListeners = new Set<(message: unknown) => void>();
  const closeListeners = new Set<() => void>();
  let closed = false;
  let closeRequested = false;
  function emitClose() {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) listener();
  }
  const link: NetworkLink = {
    peer,
    send(message) {
      messages.push(message);
      onSend?.();
    },
    close() {
      closeRequested = true;
      if (!deferredClose) emitClose();
    },
    onMessage(listener) {
      messageListeners.add(listener);
      return () => messageListeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
  };
  return {
    link,
    messages,
    nextMessage() {
      return new Promise<void>((resolve) => {
        onSend = resolve;
      });
    },
    emitClose,
    get closeRequested() {
      return closeRequested;
    },
    receive(message: unknown) {
      for (const listener of messageListeners) listener(message);
    },
    get closed() {
      return closed;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  transport.listener = undefined;
  transport.dial.mockReset();
});

describe("personal network node", () => {
  it("waits for inbound close notification and observer cleanup before shutdown resolves", async () => {
    const states: string[] = [];
    const node = await startNetworkNode({
      identity: b,
      tls,
      listen: { host: "127.0.0.1", port: 0 },
      peers: [{ identity: gateway }],
      onPeerState: (id, state) => states.push(`${id}:${state}`),
    });
    const inbound = fakeLink(gateway, true);
    transport.listener!(inbound.link);
    let finished = false;
    const closing = node.close().then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(inbound.closeRequested).toBe(true);
    expect(finished).toBe(false);
    expect(states).toEqual(["gateway:connected"]);
    inbound.emitClose();
    await closing;
    expect(states).toEqual(["gateway:connected", "gateway:disconnected"]);
    inbound.emitClose();
    expect(states).toHaveLength(2);
  });
  it("routes a fresh request to the target and binds replies to the target link", async () => {
    const node = await startNetworkNode({
      identity: gateway,
      tls,
      listen: { host: "127.0.0.1", port: 0 },
      peers: [{ identity: b }, { identity: c }],
    });
    const from = fakeLink(b);
    const to = fakeLink(c);
    transport.listener!(from.link);
    transport.listener!(to.link);
    const id = NodeCrypto.randomUUID();
    from.receive({ type: "status.request", id, target: c.id });
    expect(from.messages).toEqual([]);
    const forwarded = to.messages[0];
    expect(forwarded).toEqual({ type: "status.request", id: expect.any(String), target: c.id });
    if (!forwarded || typeof forwarded !== "object" || !("id" in forwarded))
      throw new Error("missing forwarded id");
    expect(forwarded.id).not.toBe(id);
    from.receive({ type: "status.response", id: forwarded.id, status: { id: c.id, role: c.role } });
    expect(from.messages).toEqual([]);
    to.receive({ type: "status.response", id: forwarded.id, status: { id: c.id, role: c.role } });
    expect(from.messages).toEqual([
      { type: "status.response", id, status: { id: c.id, role: c.role } },
    ]);
    await node.close();
  });

  it("rejects collisions, rejects pending calls on disconnect, and does not replay them", async () => {
    const node = await startNetworkNode({
      identity: gateway,
      tls,
      listen: { host: "127.0.0.1", port: 0 },
      peers: [{ identity: c }],
    });
    const first = fakeLink(c);
    transport.listener!(first.link);
    const duplicate = fakeLink(c);
    transport.listener!(duplicate.link);
    expect(duplicate.closed).toBe(true);
    const pending = node.status(c.id);
    const rejected = expect(pending).rejects.toThrow("offline");
    first.link.close();
    await rejected;
    const replacement = fakeLink(c);
    transport.listener!(replacement.link);
    expect(replacement.messages).toEqual([]);
    await node.close();
  });

  it("drops a relay reply after the originating link disconnects, even after it reconnects", async () => {
    const node = await startNetworkNode({
      identity: gateway,
      tls,
      listen: { host: "127.0.0.1", port: 0 },
      peers: [{ identity: b }, { identity: c }],
    });
    const origin = fakeLink(b);
    const target = fakeLink(c);
    transport.listener!(origin.link);
    transport.listener!(target.link);
    origin.receive({ type: "status.request", id: NodeCrypto.randomUUID(), target: c.id });
    const request = target.messages[0];
    if (!request || typeof request !== "object" || !("id" in request))
      throw new Error("missing request");
    origin.link.close();
    const replacement = fakeLink(b);
    transport.listener!(replacement.link);
    target.receive({ type: "status.response", id: request.id, status: { id: c.id, role: c.role } });
    expect(replacement.messages).toEqual([]);
    await node.close();
  });

  it("limits accepted messages and does not forward an offline or unauthorized target", async () => {
    await expect(
      startNetworkNode({
        identity: gateway,
        tls,
        peers: [{ identity: b }, { identity: { ...c, pin: b.pin } }],
      }),
    ).rejects.toThrow("topology");
    await expect(
      startNetworkNode({
        identity: gateway,
        tls,
        peers: [{ identity: { ...b, pin: gateway.pin } }],
      }),
    ).rejects.toThrow("topology");
    const node = await startNetworkNode({
      identity: gateway,
      tls,
      listen: { host: "127.0.0.1", port: 0 },
      peers: [{ identity: b }, { identity: c, dial: { host: "example", port: 123 } }],
    });
    const wrongDirection = fakeLink(c);
    transport.listener!(wrongDirection.link);
    expect(wrongDirection.closed).toBe(true);
    const from = fakeLink(b);
    transport.listener!(from.link);
    const id = NodeCrypto.randomUUID();
    from.receive({ type: "status.request", id, target: c.id });
    expect(from.messages).toEqual([{ type: "status.error", id, error: "offline" }]);
    from.receive({ type: "status.request", id, target: "other", url: "http://localhost" });
    expect(from.closed).toBe(true);
    await node.close();
  });

  it("expires pending probes and ignores late replies", async () => {
    vi.useFakeTimers();
    const node = await startNetworkNode({
      identity: gateway,
      tls,
      listen: { host: "127.0.0.1", port: 0 },
      peers: [{ identity: c }],
    });
    const target = fakeLink(c);
    transport.listener!(target.link);
    const pending = node.status(c.id);
    const rejected = expect(pending).rejects.toThrow("offline");
    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;
    const request = target.messages[0];
    if (!request || typeof request !== "object" || !("id" in request))
      throw new Error("missing request");
    target.receive({ type: "status.response", id: request.id, status: { id: c.id, role: c.role } });
    await node.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reconnects an outbound link without replaying a disconnected probe and stops retrying on close", async () => {
    vi.useFakeTimers();
    const first = fakeLink(gateway);
    const second = fakeLink(gateway);
    transport.dial.mockImplementationOnce(
      async ({ onLink }: { onLink: (link: NetworkLink) => void }) => onLink(first.link),
    );
    transport.dial.mockImplementationOnce(
      async ({ onLink }: { onLink: (link: NetworkLink) => void }) => onLink(second.link),
    );
    const states: string[] = [];
    const node = await startNetworkNode({
      identity: b,
      tls,
      peers: [{ identity: gateway, dial: { host: "gateway", port: 123 } }],
      onPeerState: (id, state) => states.push(`${id}:${state}`),
    });
    const query = node.status(c.id);
    const rejected = expect(query).rejects.toThrow("offline");
    first.link.close();
    await rejected;
    await vi.advanceTimersByTimeAsync(250);
    expect(transport.dial).toHaveBeenCalledTimes(2);
    expect(second.messages).toEqual([]);
    expect(states).toEqual(["gateway:connected", "gateway:disconnected", "gateway:connected"]);
    await node.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("application carrier", () => {
  it("relays between three nodes, binds replies to their links, and never replays", async () => {
    const g = await startNetworkNode({
      identity: gateway,
      tls,
      listen: { host: "x", port: 0 },
      peers: [{ identity: b }, { identity: c }],
    });
    const acceptG = transport.listener!;
    const received: string[] = [];
    const bn = await startNetworkNode({
      identity: b,
      tls,
      listen: { host: "x", port: 0 },
      peers: [{ identity: gateway }],
    });
    const acceptB = transport.listener!;
    const cn = await startNetworkNode({
      identity: c,
      tls,
      listen: { host: "x", port: 0 },
      peers: [{ identity: gateway }],
      onApplication: async (source, packet) => {
        received.push(`${source}:${packet}`);
        return source === gateway.id ? packet : "answer";
      },
    });
    const acceptC = transport.listener!;
    const gb = fakeLink(b);
    const bg = fakeLink(gateway);
    const gc = fakeLink(c);
    const cg = fakeLink(gateway);
    acceptG(gb.link);
    acceptG(gc.link);
    acceptB(bg.link);
    acceptC(cg.link);
    const result = bn.callApplication(c.id, "hello 🌟");
    gb.receive(bg.messages[0]);
    const forwarded = gc.messages[0];
    if (!forwarded || typeof forwarded !== "object" || !("id" in forwarded))
      throw new Error("missing request");
    gb.receive({
      type: "application.response",
      id: forwarded.id,
      packet: Buffer.from("forged").toString("base64"),
    });
    expect(gb.messages).toEqual([]);
    const replied = cg.nextMessage();
    cg.receive(forwarded);
    await replied;
    gc.receive(cg.messages[0]);
    bg.receive(gb.messages[0]);
    await expect(result).resolves.toBe("answer");
    expect(received).toEqual(["b:hello 🌟"]);
    const large = "\u0000".repeat(10 * 1024);
    const direct = g.callApplication(c.id, large);
    const directFrame = gc.messages[1];
    expect(Buffer.byteLength(JSON.stringify(directFrame))).toBeLessThan(16 * 1024);
    const directReply = cg.nextMessage();
    cg.receive(directFrame);
    await directReply;
    expect(Buffer.byteLength(JSON.stringify(cg.messages[1]))).toBeLessThan(16 * 1024);
    gc.receive(cg.messages[1]);
    await expect(direct).resolves.toBe(large);
    const pending = bn.callApplication(c.id, "later");
    const rejected = expect(pending).rejects.toThrow("unavailable");
    bg.link.close();
    await rejected;
    const replacement = fakeLink(gateway);
    acceptB(replacement.link);
    expect(replacement.messages).toEqual([]);
    await Promise.all([bn.close(), cn.close(), g.close()]);
  });

  it("rejects spoofed sources and duplicates, and aborts pending handlers", async () => {
    const signals: AbortSignal[] = [];
    const node = await startNetworkNode({
      identity: gateway,
      tls,
      listen: { host: "x", port: 0 },
      peers: [{ identity: b }],
      onApplication: async (_source, _packet, signal) => {
        signals.push(signal);
        return new Promise<string>(() => {});
      },
    });
    const origin = fakeLink(b);
    transport.listener!(origin.link);
    const id = NodeCrypto.randomUUID();
    origin.receive({
      type: "application.request",
      id,
      source: Buffer.from(b.id).toString("base64"),
      target: Buffer.from(gateway.id).toString("base64"),
      packet: "",
    });
    await Promise.resolve();
    expect(signals).toHaveLength(1);
    origin.receive({
      type: "application.request",
      id,
      source: Buffer.from(b.id).toString("base64"),
      target: Buffer.from(gateway.id).toString("base64"),
      packet: "",
    });
    expect(origin.closed).toBe(false);
    expect(signals).toHaveLength(1);
    origin.link.close();
    expect(signals[0]?.aborted).toBe(true);
    const spoof = fakeLink(b);
    transport.listener!(spoof.link);
    spoof.receive({
      type: "application.request",
      id: NodeCrypto.randomUUID(),
      source: Buffer.from(c.id).toString("base64"),
      target: Buffer.from(gateway.id).toString("base64"),
      packet: "",
    });
    expect(spoof.closed).toBe(true);
    await node.close();
  });

  it("denies missing handlers and invalid packets", async () => {
    const node = await startNetworkNode({
      identity: gateway,
      tls,
      listen: { host: "x", port: 0 },
      peers: [{ identity: b }],
    });
    const origin = fakeLink(b);
    transport.listener!(origin.link);
    const id = NodeCrypto.randomUUID();
    origin.receive({
      type: "application.request",
      id,
      source: Buffer.from(b.id).toString("base64"),
      target: Buffer.from(gateway.id).toString("base64"),
      packet: "",
    });
    expect(origin.messages).toEqual([{ type: "application.error", id }]);
    await expect(node.callApplication(b.id, "x".repeat(10 * 1024 + 1))).rejects.toThrow(
      "unavailable",
    );
    await expect(node.callApplication(gateway.id, "")).rejects.toThrow("unavailable");
    await node.close();
  });

  it("cancels target work on timeout and ignores late replies", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const node = await startNetworkNode({
      identity: gateway,
      tls,
      listen: { host: "x", port: 0 },
      peers: [{ identity: b }],
      onApplication: async (_source, _packet, current) => {
        signal = current;
        return new Promise<string>(() => {});
      },
    });
    const peer = fakeLink(b);
    transport.listener!(peer.link);
    const id = NodeCrypto.randomUUID();
    peer.receive({
      type: "application.request",
      id,
      source: Buffer.from(b.id).toString("base64"),
      target: Buffer.from(gateway.id).toString("base64"),
      packet: "",
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signal?.aborted).toBe(true);
    expect(peer.messages).toEqual([{ type: "application.error", id }]);
    await node.close();
  });

  it("rejects a full recent-ID window without disconnecting and recovers after expiry", async () => {
    vi.useFakeTimers();
    const node = await startNetworkNode({
      identity: gateway,
      tls,
      listen: { host: "x", port: 0 },
      peers: [{ identity: b }],
    });
    const peer = fakeLink(b);
    transport.listener!(peer.link);
    const request = (id: string) => ({
      type: "application.request",
      id,
      source: Buffer.from(b.id).toString("base64"),
      target: Buffer.from(gateway.id).toString("base64"),
      packet: "",
    });
    for (let i = 0; i < 4096; i++) peer.receive(request(NodeCrypto.randomUUID()));
    const id = NodeCrypto.randomUUID();
    peer.receive(request(id));
    expect(peer.messages.at(-1)).toEqual({ type: "application.error", id });
    expect(peer.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    peer.receive(request(id));
    expect(peer.messages).toHaveLength(4098);
    peer.receive(request(id));
    expect(peer.messages).toHaveLength(4098);
    expect(peer.closed).toBe(false);
    await node.close();
  });
});
