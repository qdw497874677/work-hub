// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-random -- The native network node owns identifiers and reconnect timing.
import * as NodeCrypto from "node:crypto";
import * as NodeTimersPromises from "node:timers/promises";

import { createApplicationCarrier } from "./carrier.ts";
import {
  createMemberStreams,
  type EnvironmentAccept,
  type EnvironmentChannel,
} from "./memberStreams.ts";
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
  directory?: boolean;
  onDirectoryChange?: () => void;
  acceptEnvironment?: EnvironmentAccept;
  acceptConversation?: EnvironmentAccept;
  verifyEnvironmentSource?: (source: NetworkIdentity, targetId: string, proof: string) => boolean;
}

type Status = { id: string; role: "gateway" | "member" };
type DirectoryEntry = Status & { connected: boolean; nativeRoute?: true };
const DIRECTORY = "work-hub.directory.v1:";
const MAX_DIRECTORY_PACKET = 10 * 1024;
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
  getDirectory(): readonly DirectoryEntry[];
  openConversation: ReturnType<typeof createMemberStreams>["open"];
  openEnvironment(
    targetId: string,
    proof: string,
    callbacks: { message: (text: string) => void; closed: () => void },
  ): Promise<EnvironmentChannel>;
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
  let directory: DirectoryEntry[] = [
    {
      id: options.identity.id,
      role: options.identity.role,
      connected: true,
      ...(options.acceptEnvironment ? { nativeRoute: true as const } : {}),
    },
    ...options.peers.map(({ identity }) => ({
      id: identity.id,
      role: identity.role,
      connected: false,
    })),
  ];
  let revision = 0;
  let receivedRevision = -1;
  const supported = new Map<string, NetworkLink>();
  const nativeRoutes = new Map<string, NetworkLink>();
  const nativeChecks = new Map<string, NetworkLink>();
  const sending = new Map<string, NetworkLink>();
  const dirty = new Set<string>();
  function snapshot() {
    return DIRECTORY + JSON.stringify({ type: "snapshot", revision, entries: directory });
  }
  if (
    options.directory &&
    options.identity.role === "gateway" &&
    Buffer.byteLength(snapshot()) + (options.peers.length + 1) * 19 > MAX_DIRECTORY_PACKET - 32
  ) {
    throw new Error("Personal network directory exceeds packet limit");
  }
  function notifyDirectory() {
    if (options.onDirectoryChange)
      queueMicrotask(() => {
        try {
          options.onDirectoryChange?.();
        } catch {
          /* Observer failures must not affect transport. */
        }
      });
  }
  function setDirectory(next: DirectoryEntry[]) {
    if (JSON.stringify(next) === JSON.stringify(directory)) return;
    directory = next;
    notifyDirectory();
  }
  function parseSnapshot(
    packet: string,
  ): { revision: number; entries: DirectoryEntry[] } | undefined {
    if (!packet.startsWith(DIRECTORY) || Buffer.byteLength(packet) > MAX_DIRECTORY_PACKET) return;
    try {
      const value: unknown = JSON.parse(packet.slice(DIRECTORY.length));
      if (
        !record(value) ||
        !keys(value, ["type", "revision", "entries"]) ||
        value.type !== "snapshot" ||
        !Number.isSafeInteger(value.revision) ||
        typeof value.revision !== "number" ||
        value.revision < 0 ||
        !Array.isArray(value.entries) ||
        value.entries.length < 2
      )
        return;
      const ids = new Set<string>();
      const entries: DirectoryEntry[] = [];
      for (const entry of value.entries) {
        if (
          !record(entry) ||
          !(
            keys(entry, ["id", "role", "connected"]) ||
            (keys(entry, ["id", "role", "connected", "nativeRoute"]) &&
              entry.nativeRoute === true &&
              entry.connected === true)
          ) ||
          typeof entry.id !== "string" ||
          entry.id.length === 0 ||
          entry.id.length > 256 ||
          Buffer.from(entry.id).toString("utf8") !== entry.id ||
          ids.has(entry.id) ||
          (entry.role !== "gateway" && entry.role !== "member") ||
          typeof entry.connected !== "boolean"
        )
          return;
        ids.add(entry.id);
        entries.push({
          id: entry.id,
          role: entry.role,
          connected: entry.connected,
          ...(entry.nativeRoute === true ? { nativeRoute: true as const } : {}),
        });
      }
      const gateway = options.peers[0]?.identity.id;
      if (
        entries.filter((entry) => entry.role === "gateway").length !== 1 ||
        !entries.some(
          (entry) => entry.id === gateway && entry.role === "gateway" && entry.connected,
        ) ||
        !entries.some(
          (entry) => entry.id === options.identity.id && entry.role === "member" && entry.connected,
        )
      )
        return;
      return { revision: value.revision, entries };
    } catch {
      return;
    }
  }
  function applySnapshot(packet: string, link: NetworkLink) {
    if (links.get(link.peer.id) !== link) return;
    const parsed = parseSnapshot(packet);
    if (!parsed || parsed.revision < receivedRevision) return;
    receivedRevision = parsed.revision;
    setDirectory(parsed.entries);
  }
  function publish(peerId: string, link: NetworkLink) {
    if (sending.get(peerId) === link) {
      dirty.add(peerId);
      return;
    }
    sending.set(peerId, link);
    dirty.delete(peerId);
    void carrier
      .call(peerId, snapshot())
      .catch(() => {
        if (links.get(peerId) === link) link.close();
      })
      .finally(() => {
        if (sending.get(peerId) !== link) return;
        sending.delete(peerId);
        if (dirty.delete(peerId) && supported.get(peerId) === link && links.get(peerId) === link)
          publish(peerId, link);
      });
  }
  function gatewayChanged() {
    revision++;
    setDirectory(
      directory.map((entry) => ({
        id: entry.id,
        role: entry.role,
        connected: entry.id === options.identity.id || links.has(entry.id),
        ...((
          entry.id === options.identity.id
            ? !!options.acceptEnvironment
            : nativeRoutes.get(entry.id) === links.get(entry.id) && links.has(entry.id)
        )
          ? { nativeRoute: true as const }
          : {}),
      })),
    );
    for (const [peerId, link] of supported) if (links.get(peerId) === link) publish(peerId, link);
  }
  const carrier = createApplicationCarrier({
    identity: options.identity,
    peers,
    links,
    onApplication: async (source, packet, signal) => {
      if (streams.matches(packet)) return streams.receive(source, packet, signal);
      if (conversations.matches(packet)) return conversations.receive(source, packet, signal);
      if (!options.directory) {
        if (!options.onApplication) throw new Error("Application unavailable");
        return options.onApplication(source, packet, signal);
      }
      if (!packet.startsWith(DIRECTORY)) {
        if (!options.onApplication) throw new Error("Application unavailable");
        return options.onApplication(source, packet, signal);
      }
      const link = links.get(source);
      if (
        options.identity.role === "gateway" &&
        link &&
        peers.get(source)?.identity.role === "member" &&
        packet === DIRECTORY + "get"
      ) {
        supported.set(source, link);
        probeNative(link);
        return snapshot();
      }
      const gateway = options.peers[0]?.identity.id;
      if (options.identity.role === "member" && source === gateway && link) {
        const parsed = parseSnapshot(packet);
        if (!parsed) throw new Error("Invalid directory");
        applySnapshot(packet, link);
        return DIRECTORY + "ok";
      }
      throw new Error("Directory unavailable");
    },
  });
  const streams = createMemberStreams({
    identity: options.identity,
    peers,
    links,
    call: carrier.call,
    ...(options.acceptEnvironment ? { accept: options.acceptEnvironment } : {}),
    ...(options.verifyEnvironmentSource ? { verify: options.verifyEnvironmentSource } : {}),
  });
  // Never accept a conversation stream as a browser session, including on older peers.
  const conversations = createMemberStreams({
    conversations: true,
    identity: options.identity,
    peers,
    links,
    call: carrier.call,
    ...(options.acceptConversation && {
      accept: options.acceptConversation,
      verify: (_source, _target, proof) => proof === "",
    }),
  });
  function probeNative(link: NetworkLink) {
    if (nativeChecks.get(link.peer.id) === link || nativeRoutes.get(link.peer.id) === link) return;
    nativeChecks.set(link.peer.id, link);
    void streams
      .probe(link.peer.id)
      .then((supported) => {
        if (supported && links.get(link.peer.id) === link) {
          nativeRoutes.set(link.peer.id, link);
          gatewayChanged();
        }
      })
      .catch(() => {})
      .finally(() => {
        if (nativeChecks.get(link.peer.id) === link) nativeChecks.delete(link.peer.id);
      });
  }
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
        streams.disconnect(link);
        conversations.disconnect(link);
        supported.delete(link.peer.id);
        nativeRoutes.delete(link.peer.id);
        nativeChecks.delete(link.peer.id);
        dirty.delete(link.peer.id);
        if (options.identity.role === "gateway") gatewayChanged();
        else {
          receivedRevision = -1;
          setDirectory(
            directory.map((entry) => ({
              id: entry.id,
              role: entry.role,
              connected: entry.id === options.identity.id,
              ...(entry.id === options.identity.id && options.acceptEnvironment
                ? { nativeRoute: true as const }
                : {}),
            })),
          );
        }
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
    if (options.identity.role === "gateway") {
      gatewayChanged();
      if (options.directory) probeNative(link);
    } else if (options.directory) {
      receivedRevision = -1;
      setDirectory(
        directory.map((entry) => ({
          id: entry.id,
          role: entry.role,
          connected: entry.id === options.identity.id || entry.id === link.peer.id,
          ...(entry.id === options.identity.id && options.acceptEnvironment
            ? { nativeRoute: true as const }
            : {}),
        })),
      );
      void carrier
        .call(link.peer.id, DIRECTORY + "get")
        .then((packet) => applySnapshot(packet, link))
        .catch(() => {});
    }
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
    openEnvironment: streams.open,
    openConversation: conversations.open,
    getDirectory: () => directory.map((entry) => ({ ...entry })),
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
        streams.close();
        conversations.close();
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
