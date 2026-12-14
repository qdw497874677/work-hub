// @effect-diagnostics nodeBuiltinImport:off
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeOS from "node:os";
import { describe, it } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type * as PlatformError from "effect/PlatformError";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import type { NetworkNodeOptions } from "./node.ts";
import { certificatePin, generateEnrollmentIdentity } from "./enrollmentCrypto.ts";
import { suggestedHost } from "./conversations.ts";

const mocked = vi.hoisted(() => ({ start: vi.fn(), prepare: vi.fn(), failWrite: false }));
vi.mock("./node.ts", () => ({ startNetworkNode: mocked.start }));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  networkInterfaces: vi.fn((await importOriginal<typeof import("node:os")>()).networkInterfaces),
}));
vi.mock("@t3tools/shared/atomicWrite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3tools/shared/atomicWrite")>();
  const Effect = await import("effect/Effect");
  return {
    ...actual,
    writeFileStringAtomically: (input: Parameters<typeof actual.writeFileStringAtomically>[0]) =>
      mocked.failWrite
        ? Effect.fail({ _tag: "TestWriteError" as const })
        : actual.writeFileStringAtomically(input),
  };
});
vi.mock("./config.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./config.ts")>()),
  prepareNetworkNode: mocked.prepare,
}));
import { PersonalCluster, layer } from "./runtime.ts";

const roster = {
  version: 1,
  enabled: false,
  role: "gateway",
  listen: { host: "127.0.0.1", port: 2345 },
  peers: [
    { id: "peer", role: "member", pin: "a".repeat(43), dial: { host: "localhost", port: 2346 } },
  ],
};

const test = (
  run: (input: {
    dir: string;
    configPath: string;
    keyReads: string[];
  }) => Effect.Effect<
    void,
    PlatformError.PlatformError,
    PersonalCluster | FileSystem.FileSystem | Path.Path
  >,
  options?: {
    config?: unknown;
    policy?: boolean;
    identity?: { cert: string; key: string };
    reuse?: boolean;
    prepare?: (
      dir: string,
      fs: FileSystem.FileSystem,
      path: Path.Path,
    ) => Effect.Effect<void, PlatformError.PlatformError>;
  },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "personal-network-test-" });
    if (options?.prepare) yield* options.prepare(dir, fs, path);
    const configPath = path.join(dir, "personal-network", "config.json");
    if (options?.config !== undefined) {
      yield* fs.makeDirectory(path.dirname(configPath));
      yield* fs.writeFileString(configPath, JSON.stringify(options.config));
      yield* fs.writeFileString(path.join(path.dirname(configPath), "ca.pem"), "ca");
      yield* fs.writeFileString(
        path.join(path.dirname(configPath), "node.pem"),
        options.identity?.cert ?? "cert",
      );
    }
    const keyReads: string[] = [];
    const dependencies = Layer.mergeAll(
      Layer.succeed(ServerConfig.ServerConfig, {
        stateDir: dir,
      } as ServerConfig.ServerConfig["Service"]),
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("local"),
          label: "Local",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "test",
          capabilities: { repositoryIdentity: false },
        }),
      }),
      Layer.succeed(ServerSecretStore.ServerSecretStore, {
        get: (name) =>
          Effect.sync(() => {
            keyReads.push(name);
            return Option.some(
              new TextEncoder().encode(
                options?.identity && name === "personal-network-enrollment-identity-v2"
                  ? JSON.stringify({ id: "local", ...options.identity })
                  : "key",
              ),
            );
          }),
        set: () => Effect.void,
        create: () => Effect.void,
        remove: () => Effect.void,
        getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
      }),
      Layer.succeed(ManagedPolicy.ManagedPolicy, {
        document: options?.policy
          ? { organization: "test", limits: { clients: ["desktop"] } }
          : undefined,
      } as ManagedPolicy.ManagedPolicy["Service"]),
      NodeServices.layer,
    );
    const invoke = () =>
      run({ dir, configPath, keyReads }).pipe(
        Effect.provide(layer.pipe(Layer.provideMerge(dependencies))),
        Effect.scoped,
      );
    yield* invoke();
    if (options?.reuse) yield* invoke();
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("personal network management", () => {
  it("suggests only an unambiguous local interface, preferring a bound Tailscale address", () => {
    const ipv4 = (address: string, internal = false): NodeOS.NetworkInterfaceInfoIPv4 => ({
      address,
      family: "IPv4",
      internal,
      netmask: "255.255.255.0",
      mac: "00:00:00:00:00:00",
      cidr: `${address}/24`,
    });
    const select = (interfaces: NodeJS.Dict<NodeOS.NetworkInterfaceInfo[]>) =>
      suggestedHost(() => interfaces);
    expect(
      select({ docker0: [ipv4("172.17.0.1")], "br-123": [ipv4("192.168.1.1")] }),
    ).toBeUndefined();
    expect(
      select({
        eth0: [ipv4("192.168.1.2")],
        docker0: [ipv4("172.17.0.1")],
        veth123: [ipv4("10.0.0.1")],
      }),
    ).toBe("192.168.1.2");
    expect(select({ eth0: [ipv4("192.168.1.2")], wlan0: [ipv4("10.0.0.2")] })).toBeUndefined();
    expect(
      select({
        eth0: [ipv4("192.168.1.2")],
        wlan0: [ipv4("10.0.0.2")],
        tailscale0: [ipv4("100.80.1.2")],
      }),
    ).toBe("100.80.1.2");
    expect(
      select({ tailscale0: [ipv4("100.80.1.2"), ipv4("100.80.1.3")], eth0: [ipv4("10.0.0.2")] }),
    ).toBeUndefined();
    expect(
      select({
        tun0: [ipv4("100.80.1.2")],
        eth0: [ipv4("8.8.8.8"), ipv4("127.0.0.1", true), ipv4("169.254.1.2")],
      }),
    ).toBeUndefined();
    expect(select({ tailscale0: [ipv4("100.80.1.2", true)] })).toBeUndefined();
    expect(
      suggestedHost(() => {
        throw new Error("unavailable");
      }),
    ).toBeUndefined();
  });

  it.effect("refreshes the suggestion on subscription, not member updates", () =>
    test(() =>
      Effect.gen(function* () {
        const service = yield* PersonalCluster;
        const networkInterfaces = vi.mocked(NodeOS.networkInterfaces);
        const ipv4 = (address: string): NodeOS.NetworkInterfaceInfoIPv4 => ({
          address,
          family: "IPv4",
          internal: false,
          netmask: "255.255.255.0",
          mac: "00:00:00:00:00:00",
          cidr: `${address}/24`,
        });
        networkInterfaces.mockReturnValue({ eth0: [ipv4("192.168.1.2")] });
        const queue = yield* Queue.unbounded<string | undefined>();
        const stream = service.members(AuthSessionId.make("owner"));
        const fiber = yield* Effect.forkChild(
          stream.pipe(
            Stream.mapEffect((snapshot) => Queue.offer(queue, snapshot.suggestedHost)),
            Stream.runDrain,
          ),
        );
        expect(yield* Queue.take(queue)).toBe("192.168.1.2");
        networkInterfaces.mockReturnValue({ eth0: [ipv4("192.168.1.3")] });
        yield* service.setEnabled(false);
        expect(yield* Queue.take(queue)).toBe("192.168.1.2");
        expect(networkInterfaces).toHaveBeenCalledTimes(1);
        expect(
          (yield* stream.pipe(Stream.runHead, Effect.map(Option.getOrThrow))).suggestedHost,
        ).toBe("192.168.1.3");
        expect(networkInterfaces).toHaveBeenCalledTimes(2);
        yield* Fiber.interrupt(fiber);
        networkInterfaces.mockReset();
      }),
    ),
  );
  it.effect("removes only the retired cache and tolerates repeated startup", () =>
    test(
      ({ dir }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          expect(yield* fs.exists(path.join(dir, "shared-resource-cache"))).toBe(false);
          expect(yield* fs.readFileString(path.join(dir, "native-skill"))).toBe("keep");
        }),
      {
        reuse: true,
        prepare: (dir, fs, path) =>
          Effect.gen(function* () {
            yield* fs.makeDirectory(path.join(dir, "shared-resource-cache"));
            yield* fs.writeFileString(path.join(dir, "shared-resource-cache", "old.json"), "old");
            yield* fs.writeFileString(path.join(dir, "native-skill"), "keep");
          }),
      },
    ),
  );
  it.effect("does not follow a retired cache symlink", () =>
    test(
      ({ dir }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          expect(yield* fs.exists(path.join(dir, "shared-resource-cache"))).toBe(false);
          expect(yield* fs.readFileString(path.join(dir, "other", "keep"))).toBe("keep");
        }),
      {
        reuse: true,
        prepare: (dir, fs, path) =>
          Effect.gen(function* () {
            yield* fs.makeDirectory(path.join(dir, "other"));
            yield* fs.writeFileString(path.join(dir, "other", "keep"), "keep");
            yield* fs.symlink(path.join(dir, "other"), path.join(dir, "shared-resource-cache"));
          }),
      },
    ),
  );
  it.effect.each([1, 2])(
    "keeps conversation access opt-in and persists revocation separately for a v%i roster",
    (version) =>
      Effect.gen(function* () {
        const identity = yield* Effect.promise(() => generateEnrollmentIdentity("local"));
        const gateway = yield* Effect.promise(() => generateEnrollmentIdentity("gateway"));
        const config = {
          version: 2,
          id: "local",
          cert: identity.cert,
          role: "member",
          enabled: false,
          peers: [
            {
              id: "gateway",
              role: "gateway",
              cert: gateway.cert,
              pin: certificatePin(gateway.cert),
              dial: { host: "localhost", port: 2345 },
            },
          ],
          pending: [],
          completed: [],
        };
        const legacy = {
          version: 1,
          role: "member",
          enabled: false,
          peers: config.peers.map(({ cert: _cert, ...peer }) => peer),
        };
        const original = version === 1 ? legacy : config;
        let first = true;
        yield* test(
          ({ configPath }) =>
            Effect.gen(function* () {
              const service = yield* PersonalCluster;
              const fs = yield* FileSystem.FileSystem;
              const read = service
                .members(AuthSessionId.make("owner"))
                .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
              expect((yield* read).conversationAccess).toBe(!first);
              expect((yield* service.join({ type: "conversations", allow: first })).ok).toBe(true);
              expect((yield* read).conversationAccess).toBe(first);
              expect(JSON.parse(yield* fs.readFileString(configPath))).toEqual(original);
              first = false;
            }),
          { config: original, identity, reuse: true },
        );
      }),
  );
  it.effect(
    "retires every web grant operation and rejects legacy application packets without vault access",
    () =>
      Effect.gen(function* () {
        const identity = yield* Effect.promise(() => generateEnrollmentIdentity("local"));
        mocked.start.mockReset();
        mocked.prepare.mockReset();
        mocked.prepare.mockReturnValue({});
        let application: NetworkNodeOptions["onApplication"];
        const callApplication = vi.fn();
        mocked.start.mockImplementation(async (options: NetworkNodeOptions) => {
          application = options.onApplication;
          return { close: async () => {}, callApplication, getDirectory: () => [] };
        });
        yield* test(
          ({ dir, keyReads }) =>
            Effect.gen(function* () {
              const service = yield* PersonalCluster;
              const fs = yield* FileSystem.FileSystem;
              const path = yield* Path.Path;
              const sentinel = path.join(dir, "personal-network", "web-grants.json");
              yield* fs.writeFileString(sentinel, "inert sentinel");
              const before = [...keyReads];
              const session = AuthSessionId.make("owner");
              for (const input of [
                { type: "request", targetId: "peer" },
                { type: "approve", request: "old", expectedEntryId: "peer" },
                { type: "activate", requestId: "old", approval: "old" },
                { type: "revoke", grantId: "old" },
                { type: "list" },
              ] as const) {
                expect(yield* service.webAccess(session, input)).toMatchObject({
                  ok: false,
                  bundle: null,
                  grants: [],
                });
              }
              expect(
                yield* service.webProjects(session, {
                  grantId: "old",
                  operation: { type: "list", cursor: 0 },
                }),
              ).toMatchObject({ ok: false, projects: [], nextCursor: null });
              expect(keyReads).toEqual(before);
              expect(yield* fs.readFileString(sentinel)).toBe("inert sentinel");
              expect(callApplication).not.toHaveBeenCalled();
              expect(application).toBeDefined();
              const signal = yield* Effect.abortSignal;
              yield* Effect.promise(() =>
                expect(application!("peer", '{"legacy":"grant"}', signal)).rejects.toThrow(
                  "Unsupported application request",
                ),
              );
              yield* Effect.promise(() =>
                expect(
                  application!(
                    "peer",
                    'work-hub.shared-resources.v1:{"request":{"op":"catalog"},"offset":0}',
                    signal,
                  ),
                ).rejects.toThrow("Unsupported application request"),
              );
              expect(
                JSON.parse(
                  yield* Effect.promise(() =>
                    application!("peer", "work-hub.environment-descriptor.v1", signal),
                  ),
                ),
              ).toMatchObject({ environmentId: "local" });
            }).pipe(Effect.scoped),
          {
            identity,
            config: {
              version: 2,
              id: "local",
              cert: identity.cert,
              role: "gateway",
              enabled: true,
              peers: [],
              pending: [],
              completed: [],
            },
          },
        );
      }),
  );
  it.effect("does not create or read secrets for an unprovisioned network", () =>
    Effect.gen(function* () {
      mocked.start.mockReset();
      yield* test(({ dir, keyReads }) =>
        Effect.gen(function* () {
          const service = yield* PersonalCluster;
          expect(yield* service.getStatus).toMatchObject({
            configured: false,
            enabled: false,
            running: false,
            problem: "not-configured",
          });
          expect(yield* service.setEnabled(true)).toMatchObject({
            enabled: false,
            running: false,
            problem: "not-configured",
          });
          expect(keyReads).toEqual([]);
          expect(
            yield* (yield* FileSystem.FileSystem).exists(
              (yield* Path.Path).join(dir, "personal-network"),
            ),
          ).toBe(false);
          expect(mocked.start).not.toHaveBeenCalled();
        }),
      );
    }),
  );

  it.effect("persists the complete roster and serializes enable behind shutdown", () =>
    Effect.gen(function* () {
      mocked.start.mockReset();
      mocked.prepare.mockReset();
      mocked.prepare.mockReturnValue({});
      let release = () => {};
      let closing = () => {};
      const closingStarted = new Promise<void>((resolve) => {
        closing = resolve;
      });
      const closed = new Promise<void>((resolve) => {
        release = resolve;
      });
      let observer: NetworkNodeOptions["onPeerState"];
      mocked.start.mockImplementation(async (options: NetworkNodeOptions) => {
        observer = options.onPeerState;
        return {
          port: 1,
          getDirectory: () => [],
          status: vi.fn(),
          close: () => {
            closing();
            return closed;
          },
        };
      });
      yield* test(
        ({ configPath, keyReads }) =>
          Effect.gen(function* () {
            const service = yield* PersonalCluster;
            const fs = yield* FileSystem.FileSystem;
            expect(keyReads).toEqual([]);
            expect(yield* service.setEnabled(true)).toMatchObject({
              configured: true,
              enabled: true,
              running: true,
              environmentId: "local",
              peerIds: ["peer"],
              problem: null,
            });
            observer?.("peer", "connected");
            expect(yield* service.getStatus).toMatchObject({ connectedPeerIds: ["peer"] });
            const stop = yield* Effect.forkChild(service.setEnabled(false));
            yield* Effect.promise(() => closingStarted);
            expect(yield* service.getStatus).toMatchObject({ enabled: false, running: true });
            expect(JSON.parse(yield* fs.readFileString(configPath))).toEqual({
              ...roster,
              enabled: true,
            });
            const restart = yield* Effect.forkChild(service.setEnabled(true));
            release();
            const result = yield* Fiber.join(stop);
            expect(result).toMatchObject({
              enabled: false,
              running: false,
              connectedPeerIds: [],
              problem: null,
            });
            expect(yield* Fiber.join(restart)).toMatchObject({ enabled: true, running: true });
            expect(mocked.start).toHaveBeenCalledTimes(2);
            expect(JSON.parse(yield* fs.readFileString(configPath))).toEqual({
              ...roster,
              enabled: true,
            });
            expect(JSON.stringify(result)).not.toContain("a".repeat(43));
            expect(JSON.stringify(result)).not.toContain("localhost");
          }),
        { config: roster },
      );
    }),
  );

  it.effect("closes on failed persistence and retries the off write", () =>
    Effect.gen(function* () {
      mocked.start.mockReset();
      mocked.prepare.mockReset();
      mocked.prepare.mockReturnValue({});
      const close = vi.fn(async () => {});
      mocked.start.mockResolvedValue({ port: 1, getDirectory: () => [], status: vi.fn(), close });
      try {
        yield* test(
          ({ configPath }) =>
            Effect.gen(function* () {
              const service = yield* PersonalCluster;
              const fs = yield* FileSystem.FileSystem;
              mocked.failWrite = true;
              expect(yield* service.setEnabled(false)).toMatchObject({
                enabled: false,
                running: false,
                problem: "persist-failed",
              });
              expect(close).toHaveBeenCalledOnce();
              expect(JSON.parse(yield* fs.readFileString(configPath))).toEqual({
                ...roster,
                enabled: true,
              });
              mocked.failWrite = false;
              expect(yield* service.setEnabled(false)).toMatchObject({
                enabled: false,
                running: false,
                problem: null,
              });
              expect(JSON.parse(yield* fs.readFileString(configPath))).toEqual(roster);
            }),
          { config: { ...roster, enabled: true } },
        );
      } finally {
        mocked.failWrite = false;
      }
    }),
  );

  it.effect("starts a persisted enabled roster and closes it when the layer scope ends", () =>
    Effect.gen(function* () {
      mocked.start.mockReset();
      mocked.prepare.mockReset();
      mocked.prepare.mockReturnValue({});
      const close = vi.fn(async () => {});
      mocked.start.mockResolvedValue({ port: 1, getDirectory: () => [], status: vi.fn(), close });
      yield* test(
        () =>
          Effect.gen(function* () {
            const service = yield* PersonalCluster;
            expect(yield* service.getStatus).toMatchObject({
              configured: true,
              enabled: true,
              running: true,
            });
          }),
        { config: { ...roster, enabled: true } },
      );
      expect(close).toHaveBeenCalledOnce();
    }),
  );

  it.effect("reports invalid configuration without trying to overwrite it", () =>
    Effect.gen(function* () {
      mocked.start.mockReset();
      yield* test(
        ({ configPath, keyReads }) =>
          Effect.gen(function* () {
            const service = yield* PersonalCluster;
            expect(yield* service.setEnabled(true)).toMatchObject({
              configured: false,
              enabled: false,
              running: false,
              problem: "invalid-config",
            });
            expect(
              JSON.parse(yield* (yield* FileSystem.FileSystem).readFileString(configPath)),
            ).toEqual({ version: 1, enabled: true });
            expect(keyReads).toEqual([]);
            expect(mocked.start).not.toHaveBeenCalled();
          }),
        { config: { version: 1, enabled: true } },
      );
    }),
  );

  it.effect(
    "fails closed under policy and reports startup failure without losing desired state",
    () =>
      Effect.gen(function* () {
        mocked.start.mockReset();
        mocked.prepare.mockReset();
        mocked.prepare.mockReturnValue({});
        yield* test(
          ({ keyReads }) =>
            Effect.gen(function* () {
              const service = yield* PersonalCluster;
              expect(yield* service.setEnabled(true)).toMatchObject({
                enabled: false,
                running: false,
                problem: "policy",
              });
              expect(keyReads).toEqual([]);
            }),
          { config: roster, policy: true },
        );
        mocked.start.mockRejectedValue(new Error("secret error"));
        yield* test(
          () =>
            Effect.gen(function* () {
              const service = yield* PersonalCluster;
              expect(yield* service.setEnabled(true)).toMatchObject({
                enabled: true,
                running: false,
                problem: "startup-failed",
              });
              mocked.start.mockResolvedValue({
                port: 1,
                getDirectory: () => [],
                status: vi.fn(),
                close: async () => {},
              });
              expect(yield* service.setEnabled(true)).toMatchObject({
                enabled: true,
                running: true,
                problem: null,
              });
            }),
          { config: roster },
        );
        mocked.start.mockReset();
        yield* test(
          ({ keyReads }) =>
            Effect.gen(function* () {
              const service = yield* PersonalCluster;
              expect(yield* service.getStatus).toMatchObject({
                enabled: true,
                running: false,
                problem: "policy",
              });
              expect(keyReads).toEqual([]);
              expect(mocked.start).not.toHaveBeenCalled();
              expect(yield* service.setEnabled(false)).toMatchObject({
                enabled: false,
                running: false,
                problem: null,
              });
            }),
          { config: { ...roster, enabled: true }, policy: true },
        );
      }),
  );
});
