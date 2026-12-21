// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- The stream transport owns random identifiers and native deadlines.
import * as NodeCrypto from "node:crypto";
import type { NetworkIdentity, NetworkLink } from "./transport.ts";

export type EnvironmentChannel = { send: (text: string) => Promise<void>; close: () => void };
export type EnvironmentAccept = (
  sourceId: string,
  proof: string,
  callbacks: { message: (text: string) => Promise<void>; closed: () => void },
  signal: AbortSignal,
) => Promise<EnvironmentChannel>;

const PREFIX = "work-hub.environment.v1:";
const CHUNK = 4096;
const MAX_MESSAGE = 4 * 1024 * 1024;
const MAX_STREAMS = 8;
const TIMEOUT = 10_000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
type Packet =
  | { type: "environment.capability"; id: string }
  | { type: "environment.open"; id: string; target: string; proof: string }
  | { type: "environment.accept"; id: string; source: string; proof: string }
  | { type: "environment.chunk"; id: string; seq: number; data: string; end: boolean }
  | { type: "environment.close"; id: string };
type Stream = {
  id: string;
  peer: string;
  link: NetworkLink;
  controller: AbortController;
  deliver: (text: string) => Promise<void>;
  closed: () => void;
  native?: EnvironmentChannel;
  parts: Buffer[];
  size: number;
  inSeq: number;
  chunks: number;
  outSeq: number;
  receiving: boolean;
  sending: boolean;
  ended: boolean;
  ready: Promise<void>;
  activate: () => void;
};
type Relay = {
  id: string;
  a: string;
  b: string;
  aLink: NetworkLink | undefined;
  bLink: NetworkLink | undefined;
  busy: Set<string>;
  ended: boolean;
  controller: AbortController;
};

function parse(packet: string, prefix: string): Packet | undefined {
  if (!packet.startsWith(prefix) || Buffer.byteLength(packet) > 10240) return;
  try {
    const v: unknown = JSON.parse(packet.slice(prefix.length));
    if (!v || typeof v !== "object" || Array.isArray(v)) return;
    const o = Object.fromEntries(Object.entries(v));
    if (typeof o.id !== "string" || !UUID.test(o.id)) return;
    if (o.type === "environment.capability" && Object.keys(o).length === 2)
      return { type: o.type, id: o.id };
    if (o.type === "environment.close" && Object.keys(o).length === 2)
      return { type: o.type, id: o.id };
    if (
      (o.type === "environment.open" || o.type === "environment.accept") &&
      Object.keys(o).length === 4 &&
      typeof o.proof === "string" &&
      Buffer.byteLength(o.proof) <= 4096 &&
      typeof (o.type === "environment.open" ? o.target : o.source) === "string"
    ) {
      const id = o.type === "environment.open" ? o.target : o.source;
      if (typeof id !== "string" || !id.length || id.length > 256) return;
      if (
        Buffer.from(id).toString("utf8") !== id ||
        Buffer.from(o.proof).toString("utf8") !== o.proof
      )
        return;
      return o.type === "environment.open"
        ? { type: o.type, id: o.id, target: id, proof: o.proof }
        : { type: o.type, id: o.id, source: id, proof: o.proof };
    }
    if (
      o.type === "environment.chunk" &&
      Object.keys(o).length === 5 &&
      typeof o.seq === "number" &&
      Number.isSafeInteger(o.seq) &&
      o.seq >= 0 &&
      typeof o.data === "string" &&
      o.data.length <= Math.ceil(CHUNK / 3) * 4 &&
      typeof o.end === "boolean"
    ) {
      const bytes = Buffer.from(o.data, "base64");
      if (
        bytes.length > CHUNK ||
        (!o.end && bytes.length === 0) ||
        bytes.toString("base64") !== o.data
      )
        return;
      return { type: o.type, id: o.id, seq: o.seq, data: o.data, end: o.end };
    }
  } catch {
    return;
  }
}
const failure = () => new Error("Personal network environment unavailable");

export function createMemberStreams(options: {
  conversations?: boolean;
  identity: NetworkIdentity;
  peers: ReadonlyMap<string, { identity: NetworkIdentity }>;
  links: ReadonlyMap<string, NetworkLink>;
  call: (target: string, packet: string) => Promise<string>;
  accept?: EnvironmentAccept;
  verify?: (source: NetworkIdentity, targetId: string, proof: string) => boolean;
}) {
  const prefix = options.conversations ? "work-hub.conversation-stream.v1:" : PREFIX;
  const encode = (packet: Packet) => prefix + JSON.stringify(packet);
  const maxMessage = options.conversations ? 128 * 1024 : MAX_MESSAGE;
  const streams = new Map<string, Stream>();
  const relays = new Map<string, Relay>();
  let stopped = false;
  const gateway =
    options.identity.role === "gateway" ? options.identity.id : [...options.peers.keys()][0]!;
  const activeLink = (peer: string) =>
    peer === options.identity.id ? undefined : options.links.get(peer);
  function endStream(stream: Stream) {
    if (stream.ended) return;
    stream.ended = true;
    streams.delete(stream.id);
    stream.controller.abort();
    stream.activate();
    try {
      stream.native?.close();
    } catch {
      /* Native teardown must not affect other streams. */
    }
    queueMicrotask(() => {
      try {
        stream.closed();
      } catch {
        /* Observer isolation. */
      }
    });
  }
  async function toEndpoint(peer: string, packet: Packet) {
    if (peer === options.identity.id) return endpoint(gateway, packet);
    return options.call(peer, encode(packet));
  }
  async function bounded<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(failure()), TIMEOUT);
          onAbort = () => reject(failure());
          if (signal?.aborted) onAbort();
          else signal?.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }
  async function route(source: string, packet: Packet, signal?: AbortSignal): Promise<string> {
    if (stopped || (source !== gateway && !activeLink(source))) throw failure();
    if (packet.type === "environment.capability") return "work-hub.environment.v1";
    if (packet.type === "environment.open") {
      if (
        relays.size >= MAX_STREAMS ||
        relays.has(packet.id) ||
        packet.target === source ||
        (packet.target !== gateway &&
          (!options.peers.has(packet.target) || !activeLink(packet.target)))
      )
        throw failure();
      const identity = source === gateway ? options.identity : options.peers.get(source)?.identity;
      if (
        !identity ||
        !options.verify ||
        options.verify({ ...identity }, packet.target, packet.proof) !== true
      )
        throw failure();
      const relay: Relay = {
        id: packet.id,
        a: source,
        b: packet.target,
        aLink: activeLink(source),
        bLink: activeLink(packet.target),
        busy: new Set(),
        ended: false,
        controller: new AbortController(),
      };
      relays.set(packet.id, relay);
      const abort = () => endRelay(relay);
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
      try {
        if (relay.ended) throw failure();
        if (
          (await bounded(
            toEndpoint(relay.b, { type: "environment.capability", id: packet.id }),
            relay.controller.signal,
          )) !== "work-hub.environment.v1"
        )
          throw failure();
        if (
          relay.ended ||
          activeLink(relay.a) !== relay.aLink ||
          activeLink(relay.b) !== relay.bLink
        )
          throw failure();
        await bounded(
          toEndpoint(relay.b, {
            type: "environment.accept",
            id: packet.id,
            source,
            proof: packet.proof,
          }),
          relay.controller.signal,
        );
        if (
          relay.ended ||
          activeLink(relay.a) !== relay.aLink ||
          activeLink(relay.b) !== relay.bLink
        )
          throw failure();
        return "ok";
      } catch (error) {
        endRelay(relay);
        throw error;
      } finally {
        signal?.removeEventListener("abort", abort);
      }
    }
    const relay = relays.get(packet.id);
    if (
      !relay ||
      relay.ended ||
      (source !== relay.a && source !== relay.b) ||
      activeLink(relay.a) !== relay.aLink ||
      activeLink(relay.b) !== relay.bLink
    )
      throw failure();
    if (packet.type === "environment.close") {
      endRelay(relay);
      return "ok";
    }
    if (packet.type !== "environment.chunk" || relay.busy.has(source)) throw failure();
    relay.busy.add(source);
    try {
      return await bounded(
        toEndpoint(source === relay.a ? relay.b : relay.a, packet),
        relay.controller.signal,
      );
    } catch (error) {
      endRelay(relay);
      throw error;
    } finally {
      relay.busy.delete(source);
    }
  }
  function endRelay(relay: Relay, notify = true) {
    if (relay.ended) return;
    relay.ended = true;
    relays.delete(relay.id);
    relay.controller.abort();
    if (!notify) return;
    for (const peer of [relay.a, relay.b]) {
      if (activeLink(peer) === (peer === relay.a ? relay.aLink : relay.bLink))
        void toEndpoint(peer, { type: "environment.close", id: relay.id }).catch(() => {});
    }
  }
  async function upstream(packet: Packet) {
    if (options.identity.role === "gateway") return route(gateway, packet);
    return options.call(gateway, encode(packet));
  }
  function makeStream(
    id: string,
    peer: string,
    link: NetworkLink,
    deliver: Stream["deliver"],
    closed: () => void,
  ): Stream {
    let activate = () => {};
    const ready = new Promise<void>((resolve) => {
      activate = resolve;
    });
    const stream: Stream = {
      id,
      peer,
      link,
      controller: new AbortController(),
      deliver,
      closed,
      parts: [],
      size: 0,
      inSeq: 0,
      chunks: 0,
      outSeq: 0,
      receiving: false,
      sending: false,
      ended: false,
      ready,
      activate,
    };
    streams.set(id, stream);
    return stream;
  }
  async function send(stream: Stream, text: string) {
    if (stream.ended || stream.sending || typeof text !== "string") throw failure();
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length > maxMessage || bytes.toString("utf8") !== text) throw failure();
    stream.sending = true;
    try {
      for (let offset = 0; offset < bytes.length || offset === 0; offset += CHUNK) {
        if (stream.ended) throw failure();
        await bounded(
          upstream({
            type: "environment.chunk",
            id: stream.id,
            seq: stream.outSeq++,
            data: bytes.subarray(offset, offset + CHUNK).toString("base64"),
            end: offset + CHUNK >= bytes.length,
          }),
          stream.controller.signal,
        );
      }
    } catch (error) {
      closeStream(stream);
      throw error;
    } finally {
      stream.sending = false;
    }
  }
  function closeStream(stream: Stream) {
    if (stream.ended) return;
    endStream(stream);
    void upstream({ type: "environment.close", id: stream.id }).catch(() => {});
  }
  async function endpoint(source: string, packet: Packet, signal?: AbortSignal): Promise<string> {
    if (stopped || source !== gateway) throw failure();
    if (packet.type === "environment.capability") {
      if (!options.accept) throw failure();
      return "work-hub.environment.v1";
    }
    if (packet.type === "environment.accept") {
      const link = activeLink(gateway);
      if (
        !options.accept ||
        streams.size >= MAX_STREAMS ||
        streams.has(packet.id) ||
        (options.identity.role !== "gateway" && !link)
      )
        throw failure();
      const stream = makeStream(
        packet.id,
        packet.source,
        link!,
        async (text) => {
          if (!stream.native) throw failure();
          await stream.native.send(text);
        },
        () => {},
      );
      const abort = () => closeStream(stream);
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(() => closeStream(stream), TIMEOUT);
      try {
        if (stream.ended) throw failure();
        const admission = options.accept(
          packet.source,
          packet.proof,
          { message: (text) => send(stream, text), closed: () => closeStream(stream) },
          stream.controller.signal,
        );
        void admission
          .then((native) => {
            if (stream.ended) native.close();
          })
          .catch(() => {});
        const native = await bounded(admission, stream.controller.signal);
        if (stream.ended) throw failure();
        stream.native = native;
        stream.activate();
        return "ok";
      } catch (error) {
        closeStream(stream);
        throw error;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      }
    }
    const stream = streams.get(packet.id);
    if (
      !stream ||
      stream.ended ||
      (options.identity.role !== "gateway" && activeLink(gateway) !== stream.link)
    )
      throw failure();
    if (packet.type === "environment.close") {
      endStream(stream);
      return "ok";
    }
    if (packet.type !== "environment.chunk" || stream.receiving || packet.seq !== stream.inSeq++) {
      closeStream(stream);
      throw failure();
    }
    stream.receiving = true;
    await stream.ready;
    if (stream.ended) throw failure();
    const bytes = Buffer.from(packet.data, "base64");
    stream.size += bytes.length;
    stream.chunks++;
    if (stream.size > maxMessage || stream.chunks > maxMessage / CHUNK + 1) {
      closeStream(stream);
      throw failure();
    }
    if (bytes.length) stream.parts.push(bytes);
    if (packet.end) {
      const data = Buffer.concat(stream.parts, stream.size);
      stream.parts = [];
      stream.size = 0;
      stream.chunks = 0;
      const text = data.toString("utf8");
      if (!Buffer.from(text).equals(data)) {
        closeStream(stream);
        throw failure();
      }
      try {
        await bounded(stream.deliver(text), stream.controller.signal);
      } catch (error) {
        closeStream(stream);
        throw error;
      }
    }
    stream.receiving = false;
    return "ok";
  }
  return {
    matches: (packet: string) => packet.startsWith(prefix),
    probe: (target: string) =>
      options
        .call(target, encode({ type: "environment.capability", id: NodeCrypto.randomUUID() }))
        .then((response) => response === "work-hub.environment.v1"),
    async receive(source: string, text: string, signal: AbortSignal) {
      const packet = parse(text, prefix);
      if (!packet) throw failure();
      return options.identity.role === "gateway"
        ? route(source, packet, signal)
        : endpoint(source, packet, signal);
    },
    async open(
      target: string,
      proof: string,
      callbacks: { message: (text: string) => void; closed: () => void },
    ): Promise<EnvironmentChannel> {
      const link = activeLink(gateway);
      if (
        stopped ||
        streams.size >= MAX_STREAMS ||
        target === options.identity.id ||
        (options.identity.role !== "gateway" && !link) ||
        typeof proof !== "string" ||
        Buffer.byteLength(proof) > 4096
      )
        throw failure();
      const id = NodeCrypto.randomUUID();
      const stream = makeStream(
        id,
        target,
        link!,
        async (text) => callbacks.message(text),
        callbacks.closed,
      );
      try {
        if (
          (await bounded(
            upstream({ type: "environment.capability", id }),
            stream.controller.signal,
          )) !== "work-hub.environment.v1"
        )
          throw failure();
        if (stream.ended) throw failure();
        await bounded(
          upstream({ type: "environment.open", id, target, proof }),
          stream.controller.signal,
        );
        if (stream.ended) throw failure();
        stream.activate();
        return { send: (text) => send(stream, text), close: () => closeStream(stream) };
      } catch (error) {
        closeStream(stream);
        throw error;
      }
    },
    disconnect(link: NetworkLink) {
      for (const stream of streams.values()) if (stream.link === link) endStream(stream);
      for (const relay of relays.values())
        if (relay.aLink === link || relay.bLink === link) endRelay(relay);
    },
    close() {
      stopped = true;
      for (const stream of streams.values()) endStream(stream);
      for (const relay of relays.values()) endRelay(relay, false);
    },
  };
}
