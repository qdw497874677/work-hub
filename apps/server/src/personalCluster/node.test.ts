// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- The network fixture controls native identifiers and retry timers.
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
  it("streams admitted environment messages through the gateway and closes on link loss", async () => {
    let fromNative: ((text: string) => Promise<void>) | undefined;
    const nativeMessages: string[] = [];
    const received: string[] = [];
    let nativeClosed = false;
    const earlyNative = "early-native";
    let clientClosed = false;
    const g = await startNetworkNode({
      identity: gateway,
      tls,
      listen: { host: "x", port: 0 },
      peers: [{ identity: b }, { identity: c }],
      verifyEnvironmentSource: (source, target, proof) =>
        source.id === "b" && source.pin === "b" && target === "c" && proof === "proof",
    });
    const acceptG = transport.listener!;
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
      acceptEnvironment: async (source, proof, callbacks) => {
        expect([source, proof]).toEqual(["b", "proof"]);
        fromNative = callbacks.message;
        void callbacks.message(earlyNative).catch(() => {});
        return {
          send: async (text) => {
            nativeMessages.push(text);
          },
          close: () => {
            nativeClosed = true;
          },
        };
      },
    });
    const acceptC = transport.listener!;
    const connect = (member: NetworkIdentity, accept: (link: NetworkLink) => void) => {
      const left = fakeLink(member);
      const right = fakeLink(gateway);
      for (const [source, target] of [
        [left, right],
        [right, left],
      ] as const) {
        const send = source.link.send;
        source.link.send = (message) => {
          send(message);
          queueMicrotask(() => target.receive(message));
        };
        source.link.onClose(() => target.link.close());
      }
      acceptG(left.link);
      accept(right.link);
      return left;
    };
    const gb = connect(b, acceptB);
    const gc = connect(c, acceptC);
    const stream = await bn.openEnvironment("c", "proof", {
      message: (text) => received.push(text),
      closed: () => {
        clientClosed = true;
      },
    });
    const large = "😀".repeat(20_000);
    const sending = stream.send(large);
    await expect(stream.send("concurrent")).rejects.toThrow();
    await sending;
    expect(nativeMessages).toEqual([large]);
    await fromNative!(large);
    expect(received).toEqual([earlyNative, large]);
    stream.close();
    await vi.waitFor(() => expect(nativeClosed).toBe(true));
    clientClosed = false;
    nativeClosed = false;
    const second = await bn.openEnvironment("c", "proof", {
      message: (text) => received.push(text),
      closed: () => {
        clientClosed = true;
      },
    });
    gc.link.close();
    await vi.waitFor(() => {
      expect(clientClosed).toBe(true);
    });
    expect(nativeClosed).toBe(true);
    await expect(second.send("late")).rejects.toThrow();
    await expect(
      bn.openEnvironment("c", "proof", { message: () => {}, closed: () => {} }),
    ).rejects.toThrow();
    const replacement = connect(c, acceptC);
    await expect(second.send("stale")).rejects.toThrow();
    const third = await bn.openEnvironment("c", "proof", {
      message: () => {},
      closed: () => {
        clientClosed = true;
      },
    });
    clientClosed = false;
    gb.link.close();
    await vi.waitFor(() => expect(clientClosed).toBe(true));
    await expect(third.send("stale")).rejects.toThrow();
    replacement.link.close();
    await Promise.all([bn.close(), cn.close(), g.close()]);
  });
  it("supports a gateway environment endpoint and denies missing admission", async () => {
    let sourceSeen = "";
    let delivered = "";
    const g = await startNetworkNode({
      identity: gateway,
      tls,
      listen: { host: "x", port: 0 },
      peers: [{ identity: b }],
      verifyEnvironmentSource: (source, target, proof) =>
        source.id === "b" && target === "gateway" && proof === "proof",
      acceptEnvironment: async (source) => {
        sourceSeen = source;
        return {
          send: async (text) => {
            delivered = text;
          },
          close: () => {},
        };
      },
    });
    const acceptG = transport.listener!;
    const bn = await startNetworkNode({
      identity: b,
      tls,
      listen: { host: "x", port: 0 },
      peers: [{ identity: gateway }],
    });
    const acceptB = transport.listener!;
    const gb = fakeLink(b);
    const bg = fakeLink(gateway);
    for (const [source, target] of [
      [gb, bg],
      [bg, gb],
    ] as const) {
      const send = source.link.send;
      source.link.send = (message) => {
        send(message);
        queueMicrotask(() => target.receive(message));
      };
      source.link.onClose(() => target.link.close());
    }
    acceptG(gb.link);
    acceptB(bg.link);
    const stream = await bn.openEnvironment("gateway", "proof", {
      message: () => {},
      closed: () => {},
    });
    await stream.send("hello");
    expect([sourceSeen, delivered]).toEqual(["b", "hello"]);
    await expect(
      bn.openEnvironment("gateway", "bad-proof", { message: () => {}, closed: () => {} }),
    ).rejects.toThrow();
    await expect(
      g.openEnvironment("b", "proof", { message: () => {}, closed: () => {} }),
    ).rejects.toThrow();
    stream.close();
    gb.link.close();
    await Promise.all([bn.close(), g.close()]);
  });
  it("aborts an outstanding admission when its caller disconnects", async () => {
    let accepted!: () => void;
    const started = new Promise<void>((resolve) => {
      accepted = resolve;
    });
    let signal: AbortSignal | undefined;
    let resolveAdmission!: (value: {
      send: (text: string) => Promise<void>;
      close: () => void;
    }) => void;
    let lateClosed = false;
    const admission = new Promise<{ send: (text: string) => Promise<void>; close: () => void }>(
      (resolve) => {
        resolveAdmission = resolve;
      },
    );
    const g = await startNetworkNode({
      identity: gateway,
      tls,
      listen: { host: "x", port: 0 },
      peers: [{ identity: b }],
      verifyEnvironmentSource: () => true,
      acceptEnvironment: async (_source, _proof, _callbacks, current) => {
        signal = current;
        accepted();
        return admission;
      },
    });
    const acceptG = transport.listener!;
    const bn = await startNetworkNode({
      identity: b,
      tls,
      listen: { host: "x", port: 0 },
      peers: [{ identity: gateway }],
    });
    const acceptB = transport.listener!;
    const gb = fakeLink(b);
    const bg = fakeLink(gateway);
    for (const [source, target] of [
      [gb, bg],
      [bg, gb],
    ] as const) {
      const send = source.link.send;
      source.link.send = (message) => {
        send(message);
        queueMicrotask(() => target.receive(message));
      };
      source.link.onClose(() => target.link.close());
    }
    acceptG(gb.link);
    acceptB(bg.link);
    const pending = bn.openEnvironment("gateway", "proof", { message: () => {}, closed: () => {} });
    const rejected = expect(pending).rejects.toThrow();
    await started;
    gb.link.close();
    await rejected;
    expect(signal?.aborted).toBe(true);
    resolveAdmission({
      send: async () => {},
      close: () => {
        lateClosed = true;
      },
    });
    await vi.waitFor(() => expect(lateClosed).toBe(true));
    await Promise.all([bn.close(), g.close()]);
  });
  it("discovers the gateway's authoritative roster and fails closed on gateway loss", async () => {
    const changes: Array<() => void> = [];
    const changed = () => changes.splice(0).forEach((resolve) => resolve());
    const waitFor = async (predicate: () => boolean) => {
      while (!predicate()) await new Promise<void>((resolve) => changes.push(resolve));
    };
    const g = await startNetworkNode({
      identity: gateway,
      tls,
      listen: { host: "x", port: 0 },
      peers: [{ identity: b }, { identity: c }],
      onDirectoryChange: changed,
      directory: true,
    });
    const acceptG = transport.listener!;
    const bn = await startNetworkNode({
      identity: b,
      tls,
      listen: { host: "x", port: 0 },
      peers: [{ identity: gateway }],
      onDirectoryChange: changed,
      directory: true,
    });
    const acceptB = transport.listener!;
    const cn = await startNetworkNode({
      identity: c,
      tls,
      listen: { host: "x", port: 0 },
      peers: [{ identity: gateway }],
      onDirectoryChange: changed,
      directory: true,
      acceptEnvironment: async () => ({ send: async () => {}, close: () => {} }),
    });
    const acceptC = transport.listener!;
    const connect = (member: NetworkIdentity, accept: (link: NetworkLink) => void) => {
      const left = fakeLink(member);
      const right = fakeLink(gateway);
      const forward = (
        source: ReturnType<typeof fakeLink>,
        target: ReturnType<typeof fakeLink>,
      ) => {
        const send = source.link.send;
        source.link.send = (message) => {
          send(message);
          queueMicrotask(() => target.receive(message));
        };
        source.link.onClose(() => target.link.close());
      };
      forward(left, right);
      forward(right, left);
      acceptG(left.link);
      accept(right.link);
      return left;
    };
    expect(g.getDirectory()).toEqual([
      { id: "gateway", role: "gateway", connected: true },
      { id: "b", role: "member", connected: false },
      { id: "c", role: "member", connected: false },
    ]);
    const gb = connect(b, acceptB);
    await waitFor(() => bn.getDirectory().some((entry) => entry.id === "c"));
    expect(bn.getDirectory()).toEqual(g.getDirectory());
    const gc = connect(c, acceptC);
    await waitFor(() => bn.getDirectory().some((entry) => entry.id === "c" && entry.connected));
    await waitFor(() =>
      bn.getDirectory().some((entry) => entry.id === "c" && entry.nativeRoute === true),
    );
    expect(bn.getDirectory()).toEqual(g.getDirectory());
    gc.link.close();
    await waitFor(() => bn.getDirectory().some((entry) => entry.id === "c" && !entry.connected));
    expect(g.getDirectory().find((entry) => entry.id === "c")?.connected).toBe(false);
    expect(bn.getDirectory().find((entry) => entry.id === "c")?.nativeRoute).toBeUndefined();
    const gc2 = connect(c, acceptC);
    await waitFor(() => bn.getDirectory().some((entry) => entry.id === "c" && entry.connected));
    await waitFor(() => bn.getDirectory().some((entry) => entry.id === "c" && entry.nativeRoute));
    expect(bn.getDirectory()).toEqual(g.getDirectory());
    gb.link.close();
    expect(
      bn
        .getDirectory()
        .filter((entry) => entry.id !== "b")
        .every((entry) => !entry.connected),
    ).toBe(true);
    expect(bn.getDirectory().find((entry) => entry.id === "c")?.nativeRoute).toBeUndefined();
    gc2.link.close();
    await Promise.all([bn.close(), cn.close(), g.close()]);
  });
  it("clears pending directory and native capability timers on shutdown", async () => {
    vi.useFakeTimers();
    const node = await startNetworkNode({
      identity: gateway,
      tls,
      listen: { host: "x", port: 0 },
      peers: [{ identity: b }],
      directory: true,
    });
    const link = fakeLink(b);
    transport.listener!(link.link);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await node.close();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("rejects member directory spoofing and tolerates a legacy application rejection", async () => {
    const node = await startNetworkNode({
      identity: b,
      tls,
      listen: { host: "x", port: 0 },
      peers: [{ identity: gateway }],
      directory: true,
    });
    const link = fakeLink(gateway);
    transport.listener!(link.link);
    const probe = link.messages[0];
    if (!probe || typeof probe !== "object" || !("id" in probe)) throw new Error("missing probe");
    link.receive({ type: "application.error", id: probe.id });
    const id = NodeCrypto.randomUUID();
    link.receive({
      type: "application.request",
      id,
      source: Buffer.from(c.id).toString("base64"),
      target: Buffer.from(b.id).toString("base64"),
      packet: Buffer.from(
        'work-hub.directory.v1:{"type":"snapshot","revision":1,"entries":[]}',
      ).toString("base64"),
    });
    const reply = link.nextMessage();
    await reply;
    expect(link.messages.at(-1)).toEqual({ type: "application.error", id });
    expect(link.closed).toBe(false);
    expect(node.getDirectory()).toEqual([
      { id: "b", role: "member", connected: true },
      { id: "gateway", role: "gateway", connected: true },
    ]);
    await node.close();
  });

  it("rejects a gateway roster that cannot fit in one directory packet", async () => {
    const peers = Array.from({ length: 45 }, (_, index) => ({
      identity: { id: `${index}-${"x".repeat(250)}`, role: "member" as const, pin: `pin-${index}` },
    }));
    await expect(
      startNetworkNode({ identity: gateway, tls, peers, directory: true }),
    ).rejects.toThrow("packet limit");
  });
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
    await vi.waitFor(() => expect(origin.messages).toHaveLength(1));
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
    await vi.waitFor(() => expect(peer.messages).toHaveLength(4098));
    expect(peer.messages).toHaveLength(4098);
    peer.receive(request(id));
    expect(peer.messages).toHaveLength(4098);
    expect(peer.closed).toBe(false);
    await node.close();
  });
});
