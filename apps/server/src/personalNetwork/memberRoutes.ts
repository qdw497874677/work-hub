// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { ORCHESTRATION_PROTOCOL_VERSION_TEXT } from "@t3tools/contracts";
import { splitSocketFrame } from "@t3tools/shared/socketFrameParts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as SessionStore from "../auth/SessionStore.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { ServerConfig } from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { allowsRemoteClients } from "../policy/managedLimits.ts";
import * as PersonalNetwork from "./runtime.ts";

const PREFIX = "/api/personal-network/members";
const MAX_FRAME = 4 * 1024 * 1024;
const MAX_BUFFER = 8 * 1024 * 1024;
const NOISE = new Set([
  "clientSurface",
  "clientDeviceType",
  "connectionMethod",
  "clientCapabilities",
  "frameParts",
]);

export function validMemberRequest(input: {
  method: string;
  url: string;
  host: string | undefined;
  origin: string | undefined;
  protocol: string;
  localPort: number | undefined;
  configuredHost: string | undefined;
  interfaces: readonly string[];
  upgrade: string | undefined;
  fetchSite?: string | undefined;
}): { targetId: string; kind: "ws" | "descriptor" } | undefined {
  if (input.method !== "GET" || !input.host || !input.localPort || input.url.length > 2048) return;
  if (!input.url.startsWith("/") || input.url.startsWith("//")) return;
  if (input.fetchSite && input.fetchSite !== "same-origin" && input.fetchSite !== "none") return;
  try {
    const authority = new URL(`${input.protocol}://${input.host}`);
    if (
      authority.host !== input.host.toLowerCase() ||
      authority.username ||
      authority.password ||
      authority.pathname !== "/" ||
      authority.search ||
      authority.hash
    )
      return;
    if (Number(authority.port || (input.protocol === "https" ? 443 : 80)) !== input.localPort)
      return;
    const host = authority.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const configured = input.configuredHost?.replace(/^\[|\]$/g, "").toLowerCase();
    const wildcard = !configured || configured === "0.0.0.0" || configured === "::";
    if (
      !["localhost", "127.0.0.1", "::1"].includes(host) &&
      host !== configured &&
      !(wildcard && input.interfaces.includes(host))
    )
      return;
    if (input.origin !== undefined && input.origin !== authority.origin) return;
    const url = new URL(input.url, authority.origin);
    if (url.origin !== authority.origin || url.hash || input.url.split("?", 1)[0] !== url.pathname)
      return;
    const match =
      /^\/api\/personal-network\/members\/([A-Za-z0-9_.%-]{1,768})\/(ws|\.well-known\/t3\/environment)$/.exec(
        url.pathname,
      );
    if (!match) return;
    const targetId = decodeURIComponent(match[1]!);
    if (
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(targetId) ||
      encodeURIComponent(targetId) !== match[1]
    )
      return;
    const kind = match[2] === "ws" ? "ws" : "descriptor";
    if (kind === "ws") {
      if (input.upgrade?.toLowerCase() !== "websocket" || input.origin !== authority.origin) return;
      if (
        url.searchParams.getAll("orchestrationProtocol").length !== 1 ||
        url.searchParams.get("orchestrationProtocol") !== ORCHESTRATION_PROTOCOL_VERSION_TEXT
      )
        return;
      for (const [key, value] of url.searchParams)
        if (
          (key !== "orchestrationProtocol" && !NOISE.has(key)) ||
          url.searchParams.getAll(key).length !== 1 ||
          value.length > 256
        )
          return;
    } else if (url.search || input.upgrade) return;
    return { targetId, kind };
  } catch {
    return;
  }
}

const handler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const config = yield* ServerConfig;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const sessions = yield* SessionStore.SessionStore;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const network = yield* PersonalNetwork.PersonalNetwork;
  const incoming = NodeHttpServerRequest.toIncomingMessage(request);
  const connection = incoming.socket;
  const protocol = "encrypted" in connection && connection.encrypted ? "https" : "http";
  const route = validMemberRequest({
    method: request.method,
    url: request.url,
    host: request.headers.host,
    origin: request.headers.origin,
    protocol,
    localPort: connection.localPort,
    configuredHost: config.host,
    interfaces: Object.values(NodeOS.networkInterfaces()).flatMap(
      (entries) => entries?.map((entry) => entry.address.toLowerCase()) ?? [],
    ),
    upgrade: request.headers.upgrade,
    fetchSite: request.headers["sec-fetch-site"],
  });
  if (!route) return HttpServerResponse.empty({ status: 404 });
  if (
    !allowsRemoteClients(policy) ||
    request.headers.authorization ||
    request.headers.dpop ||
    !request.cookies[sessions.cookieName] ||
    (sessions.legacyCookieName && request.cookies[sessions.legacyCookieName])
  )
    return HttpServerResponse.empty({ status: 403 });
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (session._tag === "None" || !EnvironmentAuth.isPairedFullBrowser(session.value))
    return HttpServerResponse.empty({ status: 403 });
  const hostname = new URL(`${protocol}://${request.headers.host}`).hostname
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
  const needsHttpConsent =
    protocol === "http" && !["localhost", "127.0.0.1", "::1"].includes(hostname);
  if (needsHttpConsent && !network.browserHttpAllowed(session.value.sessionId))
    return HttpServerResponse.empty({ status: 403 });
  if (route.kind === "descriptor") {
    const descriptor = yield* network.memberDescriptor(route.targetId, session.value);
    return descriptor
      ? yield* HttpServerResponse.json(descriptor, { headers: { "cache-control": "no-store" } })
      : HttpServerResponse.empty({ status: 404 });
  }
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const queue = yield* Queue.bounded<string>(64);
      let bytes = 0;
      let done = false;
      const stop = () => {
        if (!done) {
          done = true;
          connection.destroy();
        }
      };
      const callbacks = {
        message: (text: string) => {
          const size = Buffer.byteLength(text);
          if (done || size > MAX_FRAME || bytes + size > MAX_BUFFER) return stop();
          bytes += size;
          if (!Queue.offerUnsafe(queue, text)) stop();
        },
        closed: stop,
      };
      const disconnected = Effect.callback<void>((resume) => {
        if (connection.destroyed) return resume(Effect.void);
        const onClose = () => resume(Effect.void);
        connection.once("close", onClose);
        return Effect.sync(() => connection.off("close", onClose));
      });
      const invalidated = sessions
        .awaitInvalidation(session.value.sessionId, session.value.proofKeyThumbprint)
        .pipe(Effect.ignoreCause);
      const run = Effect.gen(function* () {
        const channel = yield* network.openMember(route.targetId, session.value, callbacks);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            done = true;
            channel.close();
            connection.destroy();
          }),
        );
        if (done || connection.destroyed) return;
        const client = yield* request.upgrade;
        const reader = yield* client.reader;
        const writer = yield* client.writer;
        const outbound = Effect.gen(function* () {
          while (true) {
            const text = yield* Queue.take(queue);
            bytes -= Buffer.byteLength(text);
            if (new URL(request.url, "http://localhost").searchParams.has("frameParts"))
              yield* writer.writeAll(splitSocketFrame(text));
            else yield* writer.write(text);
            if (connection.writableLength > MAX_BUFFER) return;
          }
        });
        const inbound = Effect.gen(function* () {
          while (true) {
            const frames = yield* reader.pull;
            for (const frame of frames) {
              if (typeof frame !== "string" || Buffer.byteLength(frame) > MAX_FRAME) return;
              yield* Effect.tryPromise({
                try: () => channel.send(frame),
                catch: () => "Member stream failed",
              });
            }
          }
        });
        yield* Effect.raceFirst(outbound, inbound);
      });
      const lifetime = Effect.raceFirst(run, Effect.raceFirst(invalidated, disconnected));
      yield* (
        needsHttpConsent
          ? Effect.raceFirst(lifetime, network.awaitBrowserHttpRevocation(session.value.sessionId))
          : lifetime
      ).pipe(Effect.ignoreCause);
      stop();
      return HttpServerResponse.empty();
    }),
  );
});

export const layer = HttpRouter.add("*", `${PREFIX}*`, handler);
