// @effect-diagnostics nodeBuiltinImport:off -- Allocate an isolated loopback port.
import * as NodeNet from "node:net";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Harness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Cluster from "./runtime.ts";

const host = "127.0.0.1";
const freePort = Effect.promise(
  () =>
    new Promise<number>((resolve, reject) => {
      const socket = NodeNet.createServer();
      socket.once("error", reject);
      socket.listen(0, host, () => {
        const address = socket.address();
        socket.close(() =>
          address && typeof address === "object"
            ? resolve(address.port)
            : reject(new Error("No loopback address")),
        );
      });
    }),
);

const device = Effect.fn("test.botCarrierDevice")(function* (name: string) {
  const config = yield* Harness.makeReplayServerConfig(name);
  const layer = Cluster.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make(name)),
      }),
    ),
    Layer.provide(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
  );
  const service = Context.get(yield* Layer.build(layer), Cluster.PersonalCluster);
  const until = (predicate: (s: import("@t3tools/contracts").PersonalClusterMembers) => boolean) =>
    service
      .members(AuthSessionId.make("owner"))
      .pipe(
        Stream.filter(predicate),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.timeout("15 seconds"),
      );
  return { service, until };
});

it.live(
  "carries Bot packets over a directly pinned v2 TLS connection and rejects disabled peers",
  () =>
    Effect.gen(function* () {
      const center = yield* device("bot-center");
      const member = yield* device("bot-member");
      expect(
        (yield* center.service.enroll({
          type: "init",
          role: "gateway",
          listen: { host, port: yield* freePort },
        })).ok,
      ).toBe(true);
      expect((yield* center.service.setEnabled(true)).running).toBe(true);
      const invite = yield* center.service.join({
        type: "create",
        advertisedHost: host,
        includeLabels: false,
      });
      const inspected = yield* member.service.join({ type: "inspect", capsule: invite.capsule! });
      expect(
        (yield* member.service.join({
          type: "join",
          capsule: invite.capsule!,
          expectedGatewayPin: inspected.gateway!.pin,
          allowConversations: false,
        })).ok,
      ).toBe(true);
      const pending = (yield* center.until((s) => s.pending.length > 0)).pending[0]!;
      expect(
        (yield* center.service.join({
          type: "approve",
          requestDigest: pending.requestDigest,
          expectedMemberPin: pending.memberPin,
        })).ok,
      ).toBe(true);
      yield* member.until(
        (s) => s.running && s.members.some((m) => m.id === "bot-center" && m.connected),
      );
      yield* center.until((s) => s.members.some((m) => m.id === "bot-member" && m.connected));
      const a = center.service.botCarrier!;
      const b = member.service.botCarrier!;
      let seen = "";
      yield* b.register((peer, packet) => {
        seen = peer.peerId;
        expect(packet).toEqual({ type: "directory", cursor: null });
        return Effect.succeed({ type: "directory", entries: [], cursor: null });
      });
      const peer = a.peers().find((p) => p.peerId === "bot-member")!;
      expect(yield* a.call(peer, { type: "directory", cursor: null })).toEqual({
        type: "directory",
        entries: [],
        cursor: null,
      });
      expect(seen).toBe("bot-center");
      yield* center.service.setEnabled(false);
      expect((yield* Effect.result(a.call(peer, { type: "directory", cursor: null })))._tag).toBe(
        "Failure",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
