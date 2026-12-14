// @effect-diagnostics nodeBuiltinImport:off -- Suggest only an unambiguous private LAN interface.
import * as NodeOS from "node:os";
import * as NodeNet from "node:net";
import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type { EnvironmentAccept, EnvironmentChannel } from "./memberStreams.ts";
import type { startNetworkNode } from "./node.ts";

type Node = Awaited<ReturnType<typeof startNetworkNode>>;
type Handler = (
  sourceId: string,
  request: unknown,
) => Effect.Effect<unknown, OrchestratorMcpFailure>;
export type ClusterConversations = {
  members: () => readonly {
    id: string;
    label: string;
    connected: boolean;
    conversationState?: "allowed" | "denied" | "unsupported";
  }[];
  call: Handler;
  register: (receive: Handler) => Effect.Effect<void, never, Scope.Scope>;
};

export function suggestedHost(interfaces = NodeOS.networkInterfaces) {
  try {
    const tailscale: string[] = [];
    const lan: string[] = [];
    for (const [name, entries] of Object.entries(interfaces())) {
      const isTailscale = /^(?:tailscale0|tailscale)$/i.test(name);
      const isLan = /^(?:eth\d+|en[a-z\d]+|wl[a-z\d]+|ethernet(?: \d+)?|wi-fi(?: \d+)?)$/i.test(
        name,
      );
      if (!isTailscale && !isLan) continue;
      for (const entry of entries ?? []) {
        if (entry.internal || entry.family !== "IPv4" || !NodeNet.isIPv4(entry.address)) continue;
        const octets = entry.address.split(".").map(Number);
        const [a, b, , d] = octets;
        if (d === 0 || d === 255) continue;
        if (isTailscale && a === 100 && b !== undefined && b >= 64 && b <= 127) {
          tailscale.push(entry.address);
        } else if (
          isLan &&
          (a === 10 ||
            (a === 192 && b === 168) ||
            (a === 172 && b !== undefined && b >= 16 && b <= 31))
        ) {
          lan.push(entry.address);
        }
      }
    }
    if (tailscale.length > 0) return tailscale.length === 1 ? tailscale[0] : undefined;
    return lan.length === 1 ? lan[0] : undefined;
  } catch {
    return undefined;
  }
}

const statusRequest = "work-hub.conversations.v1:status";
const invalidate = "work-hub.conversations.v1:changed";
const decodeStatus = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      label: Schema.String.check(Schema.isMaxLength(256)),
      allowed: Schema.Boolean,
    }),
  ),
);
const decodeReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ ok: Schema.Literal(true), result: Schema.Unknown }),
      Schema.Struct({ ok: Schema.Literal(false), error: OrchestratorMcpFailure }),
    ]),
  ),
);
const denied = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "This device has not allowed cluster conversation access.",
});
export class ConversationTransportFailure extends OrchestratorMcpFailure {
  readonly transportFailure = true;
}
const isMcpFailure = Schema.is(OrchestratorMcpFailure);
export function isConversationTransportFailure(error: unknown) {
  return isMcpFailure(error) && "transportFailure" in error && error.transportFailure === true;
}
const unavailable = () =>
  new ConversationTransportFailure({
    code: "orchestration_error",
    message: "Cluster conversation unavailable. Check the center, target and their versions.",
  });
const online = (node: Node, id: string) =>
  node.getDirectory().some((m) => m.id === id && m.connected);

export function makeConversations(options: {
  current: () => Node | null;
  local: () => string | null;
  allowed: () => boolean;
  label: () => Promise<string>;
  changed: () => void;
  run: <A>(effect: Effect.Effect<A>, options: { signal: AbortSignal }) => Promise<A>;
}) {
  let handler: Handler | undefined;
  const active = new Set<() => void>();
  const metadata = new Map<
    string,
    { label?: string; conversationState: "allowed" | "denied" | "unsupported" }
  >();
  const probing = new Map<string, object>();
  const peers = () =>
    options
      .current()
      ?.getDirectory()
      .filter((m) => m.id !== options.local()) ?? [];
  const allowed = () => handler !== undefined && options.allowed();
  function reset() {
    for (const close of active) close();
    metadata.clear();
    probing.clear();
  }
  function accessChanged() {
    if (!allowed()) for (const close of active) close();
    const node = options.current();
    if (!node) return;
    for (const { id, connected } of peers()) {
      if (connected) void node.callApplication(id, invalidate).catch(() => {});
    }
  }
  function probe(node: Node, id: string) {
    const version = {};
    probing.set(id, version);
    void node
      .callApplication(id, statusRequest)
      .then(decodeStatus)
      .catch(() => null)
      .then((info) => {
        if (node !== options.current() || probing.get(id) !== version || !online(node, id)) return;
        probing.delete(id);
        metadata.set(
          id,
          info
            ? {
                label: info.label,
                conversationState: info.allowed ? "allowed" : "denied",
              }
            : { conversationState: "unsupported" },
        );
        options.changed();
      });
  }
  function refresh() {
    const node = options.current();
    if (!node) return;
    for (const id of [...metadata.keys(), ...probing.keys()]) {
      if (!online(node, id)) {
        metadata.delete(id);
        probing.delete(id);
      }
    }
    for (const { id, connected } of peers()) {
      if (connected && !metadata.has(id) && !probing.has(id)) probe(node, id);
    }
  }
  function control(source: string, packet: string) {
    if (packet === statusRequest)
      return options.label().then((label) => JSON.stringify({ label, allowed: allowed() }));
    if (packet !== invalidate) return undefined;
    const node = options.current();
    if (node && online(node, source)) probe(node, source);
    return Promise.resolve("ok");
  }
  const accept: EnvironmentAccept = async (source, proof, callbacks, signal) => {
    const node = options.current();
    if (!node || proof !== "" || !online(node, source)) throw unavailable();
    let used = false;
    const deadline = AbortSignal.timeout(55_000);
    const close = () => callbacks.closed();
    deadline.addEventListener("abort", close, { once: true });
    active.add(close);
    return {
      close() {
        deadline.removeEventListener("abort", close);
        active.delete(close);
      },
      async send(text) {
        if (used || signal.aborted || !online(node, source) || node !== options.current())
          throw unavailable();
        used = true;
        if (!allowed() || !handler) {
          await callbacks.message(JSON.stringify({ ok: false, error: denied }));
          return;
        }
        // Ack the last chunk immediately. A native wait may outlive the carrier's per-frame deadline.
        const task = Effect.result(handler(source, JSON.parse(text)));
        void options
          .run(task, { signal })
          .then(async (result) => {
            if (signal.aborted || node !== options.current() || !allowed() || !online(node, source))
              return close();
            await callbacks.message(
              JSON.stringify(
                result._tag === "Success"
                  ? { ok: true, result: result.success }
                  : { ok: false, error: result.failure },
              ),
            );
          })
          .catch(close);
      },
    };
  };
  const service: ClusterConversations = {
    members: () =>
      peers().map(({ id, connected }) => ({
        id,
        connected,
        ...metadata.get(id),
        label: metadata.get(id)?.label || id,
      })),
    register: (receive) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          if (handler) throw new Error("Cluster conversation handler already registered");
          handler = receive;
          accessChanged();
        }),
        () =>
          Effect.sync(() => {
            handler = undefined;
            accessChanged();
          }),
      ),
    call: (target, request) =>
      Effect.tryPromise({
        try: async (signal) => {
          const node = options.current();
          if (!node || !online(node, target)) throw unavailable();
          const timeout = AbortSignal.any([signal, AbortSignal.timeout(55_000)]);
          let channel: EnvironmentChannel | undefined;
          const reply = Promise.withResolvers<string>();
          const cancel = () => reply.reject(unavailable());
          timeout.addEventListener("abort", cancel, { once: true });
          try {
            void node
              .openConversation(target, "", { message: reply.resolve, closed: cancel })
              .then((stream) => {
                if (timeout.aborted || node !== options.current()) {
                  stream.close();
                  return cancel();
                }
                channel = stream;
                return stream.send(JSON.stringify(request));
              })
              .catch(cancel);
            const result = decodeReply(await reply.promise);
            if (timeout.aborted || node !== options.current()) throw unavailable();
            if (!result.ok) throw result.error;
            return result.result;
          } finally {
            timeout.removeEventListener("abort", cancel);
            channel?.close();
          }
        },
        catch: (error) => (isMcpFailure(error) ? error : unavailable()),
      }),
  };
  return { service, accept, metadata, control, refresh, reset, accessChanged };
}
