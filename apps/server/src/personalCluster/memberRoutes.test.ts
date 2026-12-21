// oxlint-disable effecttsgo/node-builtin-import -- The route fixture sends real local HTTP requests.
import * as NodeHttp from "node:http";
import { describe, expect, it } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId, AuthStandardClientScopes, EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServer } from "effect/http";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { ServerConfig } from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PersonalCluster from "./runtime.ts";
import * as MemberRoutes from "./memberRoutes.ts";
import { validMemberRequest } from "./memberRoutes.ts";

const request = (url: string, init?: { headers: Record<string, string> }) =>
  new Promise<number>((resolve, reject) => {
    const req = NodeHttp.get(url, init ?? {}, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    req.on("error", reject);
  });

describe("member route admission", () => {
  const base = {
    method: "GET",
    url: "/api/personal-network/members/node/ws?orchestrationProtocol=2",
    host: "127.0.0.1:1234",
    origin: "http://127.0.0.1:1234",
    protocol: "http",
    localPort: 1234,
    configuredHost: "127.0.0.1",
    interfaces: ["127.0.0.1"],
    upgrade: "websocket",
  };
  it("permits only the native endpoint and exact direct same origin", () => {
    expect(validMemberRequest(base)).toEqual({ targetId: "node", kind: "ws" });
    expect(validMemberRequest({ ...base, origin: "http://evil.invalid" })).toBeUndefined();
    expect(validMemberRequest({ ...base, host: "127.0.0.1:1234#bad" })).toBeUndefined();
    expect(validMemberRequest({ ...base, fetchSite: "cross-site" })).toBeUndefined();
    expect(
      validMemberRequest({
        ...base,
        url: "/api/personal-network/members/other/../node/ws?orchestrationProtocol=2",
      }),
    ).toBeUndefined();
    expect(
      validMemberRequest({
        ...base,
        host: "evil.invalid:1234",
        origin: "http://evil.invalid:1234",
      }),
    ).toBeUndefined();
    expect(validMemberRequest({ ...base, url: `${base.url}&ticket=secret` })).toBeUndefined();
    expect(
      validMemberRequest({ ...base, url: "/api/personal-network/members/node/api/secret" }),
    ).toBeUndefined();
  });
});

effectIt.live("bridges a paired browser and closes its channel on session invalidation", () =>
  Effect.gen(function* () {
    const invalidated = yield* Deferred.make<void>();
    const received = Promise.withResolvers<string>();
    const closed = Promise.withResolvers<void>();
    const session = {
      sessionId: AuthSessionId.make("paired"),
      subject: "one-time-token",
      method: "browser-session-cookie" as const,
      scopes: [...AuthStandardClientScopes],
    };
    const configContext = yield* Layer.build(
      ServerConfig.layerTest(process.cwd(), { prefix: "member-routes-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    );
    const config = Context.get(configContext, ServerConfig);
    const services = yield* Layer.build(
      HttpRouter.serve(MemberRoutes.layer, { disableListenLog: true }).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provide(Layer.succeed(ServerConfig, { ...config, host: "127.0.0.1" })),
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provide(
          Layer.mock(SessionStore.SessionStore, {
            cookieName: "test",
            legacyCookieName: undefined,
            awaitInvalidation: () => Deferred.await(invalidated),
          }),
        ),
        Layer.provide(
          Layer.mock(EnvironmentAuth.EnvironmentAuth, {
            authenticateHttpRequest: () => Effect.succeed(session),
          }),
        ),
        Layer.provide(
          Layer.mock(PersonalCluster.PersonalCluster, {
            browserHttpAllowed: () => false,
            isRouteSession: () => false,
            memberDescriptor: () =>
              Effect.succeed({
                environmentId: EnvironmentId.make("target"),
                label: "target",
                platform: { os: "linux", arch: "x64" },
                serverVersion: "test",
                capabilities: { repositoryIdentity: false },
              }),
            openMember: (_target, current, callbacks) =>
              Effect.sync(() => {
                expect(current.sessionId).toBe(session.sessionId);
                callbacks.message("before-open");
                return {
                  send: async (text: string) => {
                    received.resolve(text);
                  },
                  close: () => closed.resolve(),
                };
              }),
          }),
        ),
      ),
    );
    const origin = HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address);
    const descriptor = `${origin}/api/personal-network/members/node/.well-known/t3/environment`;
    expect(yield* Effect.promise(() => request(descriptor))).toBe(403);
    expect(
      yield* Effect.promise(() =>
        request(descriptor, { headers: { cookie: "test=paired", origin: "http://evil.invalid" } }),
      ),
    ).toBe(404);
    expect(
      yield* Effect.promise(() =>
        request(descriptor, {
          headers: { cookie: "test=paired", authorization: "Bearer foreign" },
        }),
      ),
    ).toBe(403);
    expect(
      yield* Effect.promise(() => request(descriptor, { headers: { cookie: "test=paired" } })),
    ).toBe(200);
    expect(
      yield* Effect.promise(() =>
        request(`${origin}/api/personal-network/members/node/not-a-route`),
      ),
    ).toBe(404);
    const ws = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new NodeWS.WebSocket(
            `${origin.replace(/^http/, "ws")}/api/personal-network/members/node/ws?orchestrationProtocol=2`,
            { headers: { origin, cookie: "test=paired" } },
          ),
      ),
      (socket) => Effect.sync(() => socket.terminate()),
    );
    const first = Promise.withResolvers<string>();
    ws.once("message", (data) => first.resolve(data.toString()));
    expect(yield* Effect.promise(() => first.promise)).toBe("before-open");
    ws.send("request");
    expect(yield* Effect.promise(() => received.promise)).toBe("request");
    yield* Deferred.succeed(invalidated, undefined);
    yield* Effect.promise(() => closed.promise);
  }),
);
