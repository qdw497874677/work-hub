// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- The carrier owns request identifiers and native transport deadlines.
import * as NodeCrypto from "node:crypto";
import type { NetworkIdentity, NetworkLink } from "./transport.ts";

const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const MAX_PACKET = 10 * 1024;
const MAX_PENDING = 256;
const MAX_PER_LINK = 32;
const MAX_SEEN = 4096;
const SEEN_TTL = 60_000;
const DEADLINE = 10_000;

type Frame =
  | { type: "application.request"; id: string; source: string; target: string; packet: string }
  | { type: "application.response"; id: string; packet: string }
  | { type: "application.error"; id: string }
  | { type: "application.cancel"; id: string };

function validId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    Buffer.from(value).toString("utf8") === value
  );
}
function encode(packet: unknown): string | undefined {
  if (typeof packet !== "string" || Buffer.byteLength(packet) > MAX_PACKET) return;
  const bytes = Buffer.from(packet, "utf8");
  if (bytes.toString("utf8") !== packet) return;
  return bytes.toString("base64");
}
function decode(packet: unknown): string | undefined {
  if (typeof packet !== "string" || packet.length > Math.ceil(MAX_PACKET / 3) * 4) return;
  const bytes = Buffer.from(packet, "base64");
  if (bytes.length > MAX_PACKET || bytes.toString("base64") !== packet) return;
  const value = bytes.toString("utf8");
  if (!Buffer.from(value, "utf8").equals(bytes)) return;
  return value;
}
function parse(value: unknown): Frame | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || !ID.test(v.id)) return;
  if (
    v.type === "application.request" &&
    Object.keys(v).length === 5 &&
    validId(decode(v.source)) &&
    validId(decode(v.target)) &&
    typeof v.packet === "string" &&
    decode(v.packet) !== undefined
  )
    return {
      type: v.type,
      id: v.id,
      source: decode(v.source)!,
      target: decode(v.target)!,
      packet: v.packet,
    };
  if (
    v.type === "application.response" &&
    Object.keys(v).length === 3 &&
    typeof v.packet === "string" &&
    decode(v.packet) !== undefined
  )
    return { type: v.type, id: v.id, packet: v.packet };
  if (
    (v.type === "application.error" || v.type === "application.cancel") &&
    Object.keys(v).length === 2
  )
    return { type: v.type, id: v.id };
}

export function createApplicationCarrier(options: {
  identity: NetworkIdentity;
  peers: ReadonlyMap<string, { identity: NetworkIdentity }>;
  links: ReadonlyMap<string, NetworkLink>;
  onApplication:
    | ((sourceId: string, packet: string, signal: AbortSignal) => Promise<string>)
    | undefined;
}) {
  type Origin = { link: NetworkLink; id: string };
  type Pending = {
    link: NetworkLink;
    origin: Origin | undefined;
    resolve: ((value: string) => void) | undefined;
    reject: ((error: Error) => void) | undefined;
    timer: ReturnType<typeof setTimeout>;
  };
  type Inbound = {
    link: NetworkLink;
    id: string;
    controller: AbortController;
    timer: ReturnType<typeof setTimeout>;
  };
  const pending = new Map<string, Pending>();
  const inbound = new Set<Inbound>();
  const seen = new Map<string, Map<string, number>>();
  const activeHandlers = new Set<Inbound>();
  let stopped = false;
  const error = () => new Error("Personal network application unavailable");
  function send(link: NetworkLink, frame: Frame) {
    try {
      link.send(frame);
      return true;
    } catch {
      link.close();
      return false;
    }
  }
  function current(link: NetworkLink) {
    return options.links.get(link.peer.id) === link;
  }
  function finish(id: string, packet?: string, cancel = false) {
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    clearTimeout(item.timer);
    if (cancel && current(item.link)) send(item.link, { type: "application.cancel", id });
    if (item.origin) {
      if (current(item.origin.link))
        send(
          item.origin.link,
          packet === undefined
            ? { type: "application.error", id: item.origin.id }
            : { type: "application.response", id: item.origin.id, packet },
        );
    } else if (packet !== undefined) item.resolve?.(decode(packet)!);
    else item.reject?.(error());
  }
  function endInbound(item: Inbound, packet?: string, reply = true) {
    if (!inbound.delete(item)) return;
    clearTimeout(item.timer);
    item.controller.abort();
    if (reply && current(item.link))
      send(
        item.link,
        packet === undefined
          ? { type: "application.error", id: item.id }
          : { type: "application.response", id: item.id, packet },
      );
  }
  function capacity(link: NetworkLink, origin?: NetworkLink) {
    if (pending.size + activeHandlers.size >= MAX_PENDING) return false;
    const count = (l: NetworkLink) =>
      [...pending.values()].filter((p) => p.link === l || p.origin?.link === l).length +
      [...activeHandlers].filter((i) => i.link.peer.id === l.peer.id).length;
    return count(link) < MAX_PER_LINK && (!origin || count(origin) < MAX_PER_LINK);
  }
  function issue(
    link: NetworkLink,
    source: string,
    target: string,
    packet: string,
    origin?: Origin,
  ): Promise<string> | undefined {
    if (!capacity(link, origin?.link)) {
      if (origin) {
        send(origin.link, { type: "application.error", id: origin.id });
        return;
      }
      return Promise.reject(error());
    }
    let id = NodeCrypto.randomUUID();
    while (pending.has(id)) id = NodeCrypto.randomUUID();
    let resolve: ((value: string) => void) | undefined;
    let reject: ((reason: Error) => void) | undefined;
    const promise = origin
      ? undefined
      : new Promise<string>((res, rej) => {
          resolve = res;
          reject = rej;
        });
    const timer = setTimeout(() => finish(id, undefined, true), DEADLINE);
    pending.set(id, { link, origin, resolve, reject, timer });
    if (
      !send(link, {
        type: "application.request",
        id,
        source: encode(source)!,
        target: encode(target)!,
        packet,
      })
    )
      finish(id);
    return promise;
  }
  function receive(link: NetworkLink, raw: unknown): boolean {
    if (
      !raw ||
      typeof raw !== "object" ||
      !("type" in raw) ||
      typeof raw.type !== "string" ||
      !raw.type.startsWith("application.")
    )
      return false;
    const frame = parse(raw);
    if (!frame) {
      link.close();
      return true;
    }
    if (frame.type === "application.response" || frame.type === "application.error") {
      const item = pending.get(frame.id);
      if (item?.link === link)
        finish(frame.id, frame.type === "application.response" ? frame.packet : undefined);
      return true;
    }
    if (frame.type === "application.cancel") {
      for (const [id, item] of pending)
        if (item.origin?.link === link && item.origin.id === frame.id) {
          finish(id, undefined, true);
          break;
        }
      for (const item of inbound)
        if (item.link === link && item.id === frame.id) {
          endInbound(item, undefined, false);
          break;
        }
      return true;
    }
    let ids = seen.get(link.peer.id);
    if (!ids) {
      ids = new Map();
      seen.set(link.peer.id, ids);
    }
    // oxlint-disable-next-line effecttsgo/global-date -- This native transport's recent-frame window does not issue authorization.
    const now = Date.now();
    for (const [id, expires] of ids) {
      if (expires <= now) ids.delete(id);
    }
    if (
      ids.has(frame.id) ||
      [...inbound].some((item) => item.link.peer.id === link.peer.id && item.id === frame.id) ||
      [...pending.values()].some(
        (item) => item.origin?.link.peer.id === link.peer.id && item.origin.id === frame.id,
      )
    )
      return true;
    if (ids.size >= MAX_SEEN) {
      send(link, { type: "application.error", id: frame.id });
      return true;
    }
    ids.set(frame.id, now + SEEN_TTL);
    if (
      (options.identity.role === "gateway" && frame.source !== link.peer.id) ||
      (options.identity.role === "member" &&
        (link.peer.role !== "gateway" ||
          frame.target !== options.identity.id ||
          frame.source === options.identity.id)) ||
      frame.source === frame.target
    ) {
      link.close();
      return true;
    }
    if (frame.target === options.identity.id) {
      if (!options.onApplication || !capacity(link)) {
        send(link, { type: "application.error", id: frame.id });
        return true;
      }
      const controller = new AbortController();
      const item: Inbound = {
        link,
        id: frame.id,
        controller,
        timer: setTimeout(() => endInbound(item), DEADLINE),
      };
      inbound.add(item);
      activeHandlers.add(item);
      const handler = options.onApplication;
      void Promise.resolve()
        .then(() => {
          if (controller.signal.aborted) return undefined;
          return handler(frame.source, decode(frame.packet)!, controller.signal);
        })
        .then((result) => endInbound(item, encode(result)))
        .catch(() => endInbound(item))
        .finally(() => activeHandlers.delete(item));
      return true;
    }
    const destination =
      options.identity.role === "gateway" && options.peers.has(frame.target)
        ? options.links.get(frame.target)
        : undefined;
    if (!destination || destination === link)
      send(link, { type: "application.error", id: frame.id });
    else issue(destination, link.peer.id, frame.target, frame.packet, { link, id: frame.id });
    return true;
  }
  function disconnect(link: NetworkLink) {
    for (const [id, item] of pending) {
      if (item.origin?.link === link) {
        clearTimeout(item.timer);
        pending.delete(id);
        if (current(item.link)) send(item.link, { type: "application.cancel", id });
      } else if (item.link === link) finish(id);
    }
    for (const item of inbound) if (item.link === link) endInbound(item, undefined, false);
  }
  return {
    receive,
    disconnect,
    call(target: string, packet: string): Promise<string> {
      const encoded = encode(packet);
      if (stopped || !validId(target) || target === options.identity.id || encoded === undefined)
        return Promise.reject(error());
      const peer =
        options.identity.role === "gateway"
          ? options.peers.get(target)?.identity
          : [...options.peers.values()][0]?.identity;
      const link = peer && options.links.get(peer.id);
      if (!link) return Promise.reject(error());
      return issue(link, options.identity.id, target, encoded)!;
    },
    close() {
      stopped = true;
      for (const id of pending.keys()) finish(id, undefined, true);
      for (const item of inbound) endInbound(item, undefined, false);
      seen.clear();
    },
  };
}
