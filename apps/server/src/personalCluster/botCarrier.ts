// oxlint-disable effecttsgo/node-builtin-import -- The authority binds the enrolled public-key pins.
import * as NodeCrypto from "node:crypto";
import {
  BotError,
  BotRemotePacket,
  BotRemoteResponse,
  type BotRemotePeer,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

export type BotCarrier = {
  peers: () => ReadonlyArray<BotRemotePeer>;
  call: (
    peer: BotRemotePeer,
    packet: BotRemotePacket,
  ) => Effect.Effect<BotRemoteResponse, BotError>;
  register: (
    handler: (
      peer: BotRemotePeer,
      packet: BotRemotePacket,
    ) => Effect.Effect<BotRemoteResponse, BotError>,
  ) => Effect.Effect<void, never, Scope.Scope>;
};

type Node = { callApplication: (target: string, packet: string) => Promise<string> };
type Identity = { id: string; pin: string };
type State = {
  node: Node | null;
  local: Identity;
  peers: ReadonlyArray<Identity & { connected: boolean }>;
};

const prefix = "work-hub.bot.v1:";
const limit = 10 * 1024;
const strict = { onExcessProperty: "error" } as const;
const decodePacket = Schema.decodeUnknownSync(BotRemotePacket);
const encodePacket = Schema.encodeSync(Schema.fromJsonString(BotRemotePacket));
const decodeResponse = Schema.decodeUnknownSync(BotRemoteResponse);
const unavailable = () =>
  new BotError({ reason: "unavailable", detail: "Remote Bot transport unavailable." });

function authority(local: Identity, peer: Identity) {
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify(["work-hub.bot.v1", local.id, local.pin, peer.id, peer.pin]))
    .digest("hex");
}

function frameFits(packet: string, source?: string, target?: string) {
  const encoded = Buffer.from(packet, "utf8").toString("base64");
  const frame =
    source !== undefined && target !== undefined
      ? {
          type: "application.request",
          id: "00000000-0000-4000-8000-000000000000",
          source: Buffer.from(source).toString("base64"),
          target: Buffer.from(target).toString("base64"),
          packet: encoded,
        }
      : {
          type: "application.response",
          id: "00000000-0000-4000-8000-000000000000",
          packet: encoded,
        };
  return Buffer.byteLength(JSON.stringify(frame)) + 4 <= limit;
}

function parse<T>(text: string, decode: (value: unknown, options: typeof strict) => T): T {
  if (!text.startsWith(prefix) || Buffer.byteLength(text) > limit) throw unavailable();
  return decode(JSON.parse(text.slice(prefix.length)), strict);
}

function validatePacket(value: unknown) {
  const packet = decodePacket(value, strict);
  if (packet.type !== "directory" && packet.requestId.length > 128) throw unavailable();
  return packet;
}

function responseWire(response: BotRemoteResponse) {
  let valid = decodeResponse(response, strict);
  let wire = prefix + JSON.stringify(valid);
  if (!frameFits(wire) && valid.type === "receipt" && valid.reply !== null) {
    const characters = Array.from(valid.reply);
    while (characters.length > 0 && !frameFits(wire)) {
      characters.pop();
      wire = prefix + JSON.stringify({ ...valid, reply: characters.join("") + "…" });
    }
  }
  if (!frameFits(wire)) throw unavailable();
  return wire;
}

export function makeBotCarrier(options: {
  current: () => State | null;
  run: <A, E>(effect: Effect.Effect<A, E>, options: { signal: AbortSignal }) => Promise<A>;
}) {
  let handler: Parameters<BotCarrier["register"]>[0] | undefined;
  const peers = () => {
    const state = options.current();
    return (
      state?.peers.map((peer) => ({
        peerId: peer.id,
        authority: authority(state.local, peer),
        connected: peer.connected,
      })) ?? []
    );
  };
  const currentPeer = (peer: BotRemotePeer, node?: Node) => {
    const state = options.current();
    if (!state?.node || (node && state.node !== node)) return;
    const found = state.peers.find((entry) => entry.id === peer.peerId && entry.connected);
    if (!found || authority(state.local, found) !== peer.authority) return;
    return { state, peer: { peerId: found.id, authority: peer.authority, connected: true } };
  };
  const call: BotCarrier["call"] = (peer, packet) =>
    Effect.tryPromise({
      try: async (signal) => {
        const active = currentPeer(peer);
        if (!active || !active.state.node) throw unavailable();
        const request = validatePacket(packet);
        const wire = prefix + encodePacket(request);
        if (!frameFits(wire, active.state.local.id, peer.peerId)) throw unavailable();
        const node = active.state.node;
        const raw = await node.callApplication(peer.peerId, wire);
        if (signal.aborted || !currentPeer(peer, node) || !frameFits(raw)) throw unavailable();
        const response = parse(raw, decodeResponse);
        if (
          request.type === "directory"
            ? response.type !== "directory"
            : response.type !== "receipt" ||
              response.requestId !== request.requestId ||
              response.digest !== request.digest
        )
          throw unavailable();
        return response;
      },
      catch: unavailable,
    });
  const register: BotCarrier["register"] = (receive) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        handler = receive;
      }),
      () =>
        Effect.sync(() => {
          if (handler === receive) handler = undefined;
        }),
    );
  const control = (source: string, wire: string, signal: AbortSignal, node: Node) => {
    if (!wire.startsWith(prefix)) return undefined;
    return (async () => {
      const peer = peers().find((entry) => entry.peerId === source);
      const receive = handler;
      if (
        !peer ||
        !receive ||
        !currentPeer(peer, node) ||
        !frameFits(wire, source, options.current()!.local.id)
      )
        throw unavailable();
      const packet = parse(wire, validatePacket);
      const response = await options.run(receive(peer, packet), { signal });
      if (signal.aborted || handler !== receive || !currentPeer(peer, node)) throw unavailable();
      if (
        packet.type === "directory"
          ? response.type !== "directory"
          : response.type !== "receipt" ||
            response.requestId !== packet.requestId ||
            response.digest !== packet.digest
      )
        throw unavailable();
      return responseWire(response);
    })();
  };
  return { service: { peers, call, register } satisfies BotCarrier, control };
}
