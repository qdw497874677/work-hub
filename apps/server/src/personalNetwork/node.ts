// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalRandom:off
import * as NodeCrypto from "node:crypto";
import * as NodeTimersPromises from "node:timers/promises";

import { createApplicationCarrier } from "./carrier.ts";
import {
  dialNetworkPeer,
  startNetworkListener,
  type NetworkIdentity,
  type NetworkLink,
  type NetworkTlsMaterial,
} from "./transport.ts";

export interface NetworkNodeOptions {
  identity: NetworkIdentity;
  tls: NetworkTlsMaterial;
  listen?: { host: string; port: number };
  peers: readonly { identity: NetworkIdentity; dial?: { host: string; port: number } }[];
  onPeerState?: (peerId: string, state: "connected" | "disconnected") => void;
  onApplication?: (sourceId: string, packet: string, signal: AbortSignal) => Promise<string>;
}

type Status = { id: string; role: "gateway" | "member" };
type Message =
  | { type: "status.request"; id: string; target: string }
  | { type: "status.response"; id: string; status: Status }
  | { type: "status.error"; id: string; error: "offline" };

const MAX_PENDING = 256;
const MAX_PER_LINK = 32;
const DEADLINE_MS = 10_000;
const ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function keys(value: Record<string, unknown>, expected: string[]): boolean {
  return (
    Object.keys(value).length === expected.length &&
    expected.every((key) => Object.hasOwn(value, key))
  );
}

function parseMessage(value: unknown): Message | undefined {
  if (!record(value) || typeof value.id !== "string" || !ID_PATTERN.test(value.id)) return;
  if (
    value.type === "status.request" &&
    keys(value, ["type", "id", "target"]) &&
    typeof value.target === "string" &&
    value.target.length > 0 &&
    value.target.length <= 256
  ) {
    return { type: value.type, id: value.id, target: value.target };
  }
  if (
    value.type === "status.error" &&
    keys(value, ["type", "id", "error"]) &&
    value.error === "offline"
  ) {
    return { type: value.type, id: value.id, error: value.error };
  }
  if (
    value.type === "status.response" &&
    keys(value, ["type", "id", "status"]) &&
    record(value.status) &&
    keys(value.status, ["id", "role"]) &&
    typeof value.status.id === "string" &&
    value.status.id.length > 0 &&
    value.status.id.length <= 256 &&
    (value.status.role === "gateway" || value.status.role === "member")
  ) {
    return {
      type: value.type,
      id: value.id,
      status: { id: value.status.id, role: value.status.role },
    };
  }
}

export async function startNetworkNode(options: NetworkNodeOptions): Promise<{
  port: number | null;
  status(targetId: string): Promise<Status>;
  callApplication(targetId: string, packet: string): Promise<string>;
  close(): Promise<void>;
}> {
  const peers = new Map(options.peers.map((peer) => [peer.identity.id, peer]));
  const pins = new Set([options.identity.pin, ...options.peers.map((peer) => peer.identity.pin)]);
  if (
    peers.size !== options.peers.length ||
    pins.size !== options.peers.length + 1 ||
    !options.identity.pin ||
    peers.has(options.identity.id) ||
    options.identity.id.length === 0 ||
    options.identity.id.length > 256 ||
    options.peers.some(
      ({ identity }) =>
        identity.id.length === 0 ||
        identity.id.length > 256 ||
        !identity.pin ||
        identity.role === options.identity.role,
    ) ||
    (options.identity.role === "member" && options.peers.length !== 1)
  ) {
    throw new Error("Invalid personal network topology");
  }

  type Pending = {
    link: NetworkLink;
    target: Status;
    origin: { link: NetworkLink; id: string } | undefined;
    resolve: ((status: Status) => void) | undefined;
    reject: ((error: Error) => void) | undefined;
    timer: ReturnType<typeof setTimeout>;
  };
  const links = new Map<string, NetworkLink>();
  const carrier = createApplicationCarrier({
    identity: options.identity,
    peers,
    links,
    onApplication: options.onApplication,
  });
  const linkClosures = new Map<NetworkLink, Promise<void>>();
  const pending = new Map<string, Pending>();
  const abort = new AbortController();
  let stopped = false;
  let closing: Promise<void> | undefined;
  let listener: Awaited<ReturnType<typeof startNetworkListener>> | undefined;
  const offline = () => new Error("Personal network target offline");
  const ownStatus: Status = { id: options.identity.id, role: options.identity.role };

  function send(link: NetworkLink, message: Message): boolean {
    try {
      link.send(message);
      return true;
    } catch {
      link.close();
      return false;
    }
  }

  function finish(id: string, result?: Status) {
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    clearTimeout(item.timer);
    if (item.origin) {
      if (links.get(item.origin.link.peer.id) === item.origin.link) {
        send(
          item.origin.link,
          result
            ? { type: "status.response", id: item.origin.id, status: result }
            : { type: "status.error", id: item.origin.id, error: "offline" },
        );
      }
    } else if (result) item.resolve?.(result);
    else item.reject?.(offline());
  }

  function issue(link: NetworkLink, target: Status): Promise<Status>;
  function issue(
    link: NetworkLink,
    target: Status,
    origin: { link: NetworkLink; id: string },
  ): void;
  function issue(
    link: NetworkLink,
    target: Status,
    origin?: { link: NetworkLink; id: string },
  ): Promise<Status> | undefined {
    const count = [...pending.values()].filter(
      (item) => item.link === link || (origin && item.origin?.link === origin.link),
    ).length;
    if (pending.size >= MAX_PENDING || count >= MAX_PER_LINK) {
      if (origin) send(origin.link, { type: "status.error", id: origin.id, error: "offline" });
      return origin ? undefined : Promise.reject(offline());
    }
    let id = NodeCrypto.randomUUID();
    while (pending.has(id)) id = NodeCrypto.randomUUID();
    let resolve: ((status: Status) => void) | undefined;
    let reject: ((error: Error) => void) | undefined;
    const promise = origin
      ? undefined
      : new Promise<Status>((res, rej) => {
          resolve = res;
          reject = rej;
        });
    const timer = setTimeout(() => finish(id), DEADLINE_MS);
    pending.set(id, { link, target, origin, resolve, reject, timer });
    if (!send(link, { type: "status.request", id, target: target.id })) finish(id);
    return promise;
  }

  function accept(link: NetworkLink, outbound: boolean) {
    const peer = peers.get(link.peer.id);
    if (
      stopped ||
      !peer ||
      peer.identity.role !== link.peer.role ||
      peer.identity.pin !== link.peer.pin ||
      Boolean(peer.dial) !== outbound ||
      links.has(link.peer.id)
    ) {
      link.close();
      return;
    }
    links.set(link.peer.id, link);
    let resolveClose: () => void = () => {};
    linkClosures.set(
      link,
      new Promise<void>((resolve) => {
        resolveClose = resolve;
      }),
    );
    const offMessage = link.onMessage((raw) => {
      if (links.get(link.peer.id) !== link) return;
      if (carrier.receive(link, raw)) return;
      const message = parseMessage(raw);
      if (!message) {
        link.close();
        return;
      }
      if (message.type !== "status.request") {
        const item = pending.get(message.id);
        if (!item || item.link !== link) return;
        if (
          message.type === "status.response" &&
          message.status.id === item.target.id &&
          message.status.role === item.target.role
        ) {
          finish(message.id, message.status);
        } else finish(message.id);
        return;
      }
      if (message.target === ownStatus.id) {
        send(link, { type: "status.response", id: message.id, status: ownStatus });
        return;
      }
      if (options.identity.role !== "gateway") {
        link.close();
        return;
      }
      const target = peers.get(message.target)?.identity;
      const destination = target && links.get(target.id);
      if (
        [...pending.values()].some(
          (item) => item.origin?.link === link && item.origin.id === message.id,
        )
      ) {
        link.close();
        return;
      }
      if (!target || !destination || destination === link) {
        send(link, { type: "status.error", id: message.id, error: "offline" });
        return;
      }
      issue(destination, target, { link, id: message.id });
    });
    const offClose = link.onClose(() => {
      try {
        offMessage();
        offClose();
        if (links.get(link.peer.id) !== link) return;
        links.delete(link.peer.id);
        carrier.disconnect(link);
        for (const [id, item] of pending) {
          if (item.origin?.link === link) {
            pending.delete(id);
            clearTimeout(item.timer);
          } else if (item.link === link) finish(id);
        }
        options.onPeerState?.(link.peer.id, "disconnected");
      } finally {
        linkClosures.delete(link);
        resolveClose();
      }
    });
    options.onPeerState?.(link.peer.id, "connected");
  }

  if (options.listen) {
    listener = await startNetworkListener({
      identity: options.identity,
      tls: options.tls,
      peers: options.peers.map((p) => p.identity),
      ...options.listen,
      onLink: (link) => accept(link, false),
    });
  }
  const tasks = options.peers
    .filter((peer) => peer.dial)
    .map(async (peer) => {
      const dial = peer.dial;
      if (!dial) return;
      let attempt = 0;
      while (!abort.signal.aborted) {
        let closed: Promise<void> | undefined;
        try {
          await dialNetworkPeer({
            identity: options.identity,
            tls: options.tls,
            peer: peer.identity,
            ...dial,
            signal: abort.signal,
            onLink: (link) => {
              closed = new Promise<void>((resolve) => {
                link.onClose(resolve);
              });
              accept(link, true);
            },
          });
          if (closed) {
            attempt = 0;
            await closed;
          }
        } catch {
          // A failed connection is retried below until shutdown.
        }
        if (stopped) break;
        const ceiling = Math.min(30_000, 250 * 2 ** Math.min(attempt++, 7));
        try {
          await NodeTimersPromises.setTimeout(
            Math.floor(ceiling / 2 + (Math.random() * ceiling) / 2),
            undefined,
            {
              signal: abort.signal,
            },
          );
        } catch {
          break;
        }
      }
    });
  return {
    port: listener?.port ?? null,
    callApplication: carrier.call,
    async status(targetId) {
      if (stopped) throw offline();
      if (targetId === ownStatus.id) return ownStatus;
      const target = peers.get(targetId)?.identity;
      if (options.identity.role === "gateway") {
        const link = target && links.get(targetId);
        if (!target || !link) throw offline();
        return issue(link, target);
      }
      const gateway = options.peers[0]?.identity;
      const link = gateway && links.get(gateway.id);
      if (!gateway || !link || targetId.length === 0 || targetId.length > 256) throw offline();
      // The gateway can route to other enrolled members without exposing a directory.
      return issue(link, target ?? { id: targetId, role: "member" });
    },
    close() {
      closing ??= (async () => {
        stopped = true;
        abort.abort();
        carrier.close();
        for (const id of pending.keys()) finish(id);
        const closures = [...linkClosures.values()];
        for (const link of links.values()) link.close();
        try {
          await listener?.close();
        } finally {
          await Promise.all([...tasks, ...closures]);
        }
      })();
      return closing;
    },
  };
}
