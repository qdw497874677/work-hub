import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import type {
  AuthSessionId,
  PersonalNetworkWebAccessInput,
  PersonalNetworkWebAccessResult,
  PersonalNetworkWebProjectsInput,
  PersonalNetworkWebProjectsResult,
  PersonalNetworkStatus,
  PersonalNetworkIdentity,
  PersonalNetworkEnrollmentAction,
  PersonalNetworkEnrollmentResult,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { allowsRemoteClients } from "../policy/managedLimits.ts";
import { parseNetworkConfig, prepareNetworkNode } from "./config.ts";
import {
  changeEnrollment,
  NetworkEnrollmentError,
  publicEnrollment,
  readNetworkConfig,
  tlsForEnrollment,
} from "./enrollmentStore.ts";
import { startNetworkNode, type NetworkNodeOptions } from "./node.ts";
import { accessOffline, projectsOffline, WebProjectBridge } from "./webBridge.ts";

export class PersonalNetwork extends Context.Service<
  PersonalNetwork,
  {
    readonly getStatus: Effect.Effect<PersonalNetworkStatus>;
    readonly setEnabled: (enabled: boolean) => Effect.Effect<PersonalNetworkStatus>;
    readonly getIdentity: Effect.Effect<PersonalNetworkIdentity | null>;
    readonly webAccess: (
      session: AuthSessionId,
      input: PersonalNetworkWebAccessInput,
    ) => Effect.Effect<PersonalNetworkWebAccessResult>;
    readonly webProjects: (
      session: AuthSessionId,
      input: PersonalNetworkWebProjectsInput,
    ) => Effect.Effect<PersonalNetworkWebProjectsResult>;
    readonly enroll: (
      action: PersonalNetworkEnrollmentAction,
    ) => Effect.Effect<PersonalNetworkEnrollmentResult>;
  }
>()("work-hub/personalNetwork/runtime/PersonalNetwork") {}

type Config = ReturnType<typeof parseNetworkConfig>;
type Roster = Extract<Config, { role: unknown }>;
type Node = Awaited<ReturnType<typeof startNetworkNode>>;
type Problem = "not-configured" | "policy" | "invalid-config" | "startup-failed" | "persist-failed";
const isEnrollmentError = Schema.is(NetworkEnrollmentError);

const readConfig = () => readNetworkConfig().pipe(Effect.mapError((): Problem => "invalid-config"));

const openNode = Effect.fn("PersonalNetwork.openNode")(function* (
  config: Roster,
  onPeerState?: NetworkNodeOptions["onPeerState"],
  onApplication?: NetworkNodeOptions["onApplication"],
) {
  if (!allowsRemoteClients(yield* ManagedPolicy.ManagedPolicy))
    return yield* Effect.fail<Problem>("policy");
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const id = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId;
  const tls =
    config.version === 2
      ? yield* tlsForEnrollment(config, id).pipe(Effect.mapError((): Problem => "invalid-config"))
      : yield* Effect.gen(function* () {
          const key = yield* (yield* ServerSecretStore.ServerSecretStore)
            .get("personal-network-node-key")
            .pipe(Effect.mapError((): Problem => "startup-failed"));
          if (Option.isNone(key)) return yield* Effect.fail<Problem>("startup-failed");
          const dir = path.join(stateDir, "personal-network");
          const [ca, cert] = yield* Effect.all(
            [
              fs.readFileString(path.join(dir, "ca.pem")),
              fs.readFileString(path.join(dir, "node.pem")),
            ],
            { concurrency: 2 },
          ).pipe(Effect.mapError((): Problem => "startup-failed"));
          return { ca, cert, key: new TextDecoder().decode(key.value) };
        });
  const options = yield* Effect.try({
    try: () => prepareNetworkNode(config, id, tls),
    catch: (): Problem => "invalid-config",
  });
  const node = yield* Effect.tryPromise({
    try: () =>
      startNetworkNode({
        ...options,
        ...(onPeerState && { onPeerState }),
        ...(onApplication && { onApplication }),
      }),
    catch: (): Problem => "startup-failed",
  });
  return { node, id };
});

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const lock = yield* Semaphore.make(1);
  let config: Config | null = null;
  let dirty = false;
  let problem: Problem | null = null;
  let node: Node | null = null;
  let environmentId: string | null = null;
  const connected = new Set<string>();
  const bridge = Option.getOrUndefined(yield* Effect.serviceOption(WebProjectBridge));
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const configPath = path.join(stateDir, "personal-network", "config.json");
  const dependencies = yield* Effect.context<
    | Effect.Services<ReturnType<typeof openNode>>
    | Effect.Services<ReturnType<typeof readConfig>>
    | Effect.Services<ReturnType<typeof writeFileStringAtomically>>
    | Effect.Services<ReturnType<typeof changeEnrollment>>
  >();
  const snapshot = (): PersonalNetworkStatus => ({
    configured: config !== null && "role" in config,
    enabled: config?.enabled ?? false,
    running: node !== null,
    role: config && "role" in config ? config.role : null,
    environmentId,
    connectedPeerIds: [...connected].sort(),
    peerIds: config && "role" in config ? config.peers.map((peer) => peer.id) : [],
    problem,
  });
  const launch = Effect.fn("PersonalNetwork.launch")(function* (roster: Roster) {
    const result = yield* openNode(
      roster,
      (id, state) => {
        if (state === "connected") connected.add(id);
        else connected.delete(id);
      },
      roster.version === 2 && bridge
        ? (source, packet, signal) => run(bridge.receive(roster.id, source, packet), { signal })
        : undefined,
    ).pipe(Effect.provide(dependencies), Effect.result);
    if (result._tag === "Failure") {
      problem = result.failure;
      return;
    }
    node = result.success.node;
    environmentId = result.success.id;
    problem = null;
  });
  const persist = (roster: Roster) =>
    writeFileStringAtomically({
      filePath: configPath,
      contents: `${JSON.stringify(roster, null, 2)}\n`,
    }).pipe(
      Effect.provide(dependencies),
      Effect.mapError((): Problem => "persist-failed"),
    );
  const stopNode = Effect.fn("PersonalNetwork.stopNode")(function* () {
    const closing = node;
    if (closing) yield* Effect.promise(() => closing.close());
    node = null;
    connected.clear();
  });

  const getIdentity = Effect.sync(() => {
    if (!config || config.version !== 2) return null;
    try {
      return publicEnrollment(config);
    } catch {
      return null;
    }
  });

  yield* Effect.addFinalizer(() =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const closing = node;
        if (closing) yield* Effect.promise(() => closing.close());
        node = null;
        connected.clear();
      }),
    ),
  );

  const loaded = yield* readConfig().pipe(Effect.provide(dependencies), Effect.result);
  if (loaded._tag === "Failure") problem = loaded.failure;
  else {
    config = loaded.success;
    if (!config || !("role" in config)) problem = "not-configured";
    else {
      environmentId = yield* identity.getEnvironmentId;
      if (config.enabled) yield* Effect.uninterruptible(launch(config));
    }
  }

  const setEnabled = Effect.fn("PersonalNetwork.setEnabled")(
    function* (enabled: boolean) {
      if (!config || !("role" in config)) {
        problem = problem === "invalid-config" ? problem : "not-configured";
        return snapshot();
      }
      if (enabled && !allowsRemoteClients(policy)) {
        problem = "policy";
        return snapshot();
      }
      if (enabled && config.version === 2 && config.role === "member" && !config.peers.length) {
        problem = "not-configured";
        return snapshot();
      }
      if (config.enabled !== enabled) {
        config = { ...config, enabled };
        dirty = true;
      }
      if (!enabled && node) {
        const closing = node;
        const closed = yield* Effect.tryPromise({
          try: () => closing.close(),
          catch: (): Problem => "startup-failed",
        }).pipe(Effect.result);
        if (closed._tag === "Failure") {
          problem = closed.failure;
          return snapshot();
        }
        node = null;
        connected.clear();
      }
      if (dirty) {
        const saved = yield* persist(config).pipe(Effect.result);
        if (saved._tag === "Failure") {
          problem = saved.failure;
          return snapshot();
        }
        dirty = false;
      }
      if (enabled && !node) yield* launch(config);
      if (!enabled) problem = null;
      return snapshot();
    },
    Effect.uninterruptible,
    lock.withPermits(1),
  );

  const enroll = Effect.fn("PersonalNetwork.enroll")(
    function* (action: PersonalNetworkEnrollmentAction) {
      // Do not overwrite a pending, unpersisted disable with an older snapshot from disk.
      if (dirty)
        return {
          ok: false,
          message: "Save the current network switch setting before changing membership.",
          identity: yield* getIdentity,
          bundle: null,
        };
      const changed = yield* changeEnrollment(action).pipe(
        Effect.provide(dependencies),
        Effect.result,
      );
      if (changed._tag === "Failure") {
        if (!isEnrollmentError(changed.failure)) {
          // An atomic rename can succeed before directory sync fails. Never retain old trust on an ambiguous write.
          yield* stopNode();
          const loaded = yield* readConfig().pipe(Effect.provide(dependencies), Effect.result);
          config = loaded._tag === "Success" ? loaded.success : null;
          problem = "persist-failed";
        }
        return {
          ok: false,
          message: isEnrollmentError(changed.failure)
            ? changed.failure.message
            : "Could not persist enrollment. Check the local state and retry.",
          identity: yield* getIdentity,
          bundle: null,
        };
      }
      const { state, bundle, restart } = changed.success;
      if (restart) yield* stopNode();
      config = state;
      environmentId = state.id;
      problem = null;
      if (state.enabled && !node) yield* launch(state);
      return {
        ok: true,
        message:
          problem !== null ? "Membership was saved, but the personal network did not start." : null,
        identity: yield* getIdentity,
        bundle: bundle ?? null,
      };
    },
    Effect.uninterruptible,
    lock.withPermits(1),
  );

  const webAccess = Effect.fn("PersonalNetwork.webAccess")(function* (
    session: AuthSessionId,
    input: PersonalNetworkWebAccessInput,
  ) {
    if (!bridge || config?.version !== 2) return accessOffline();
    return yield* bridge.access(config.id, !!node && config.enabled, session, input);
  });
  const webProjects = Effect.fn("PersonalNetwork.webProjects")(function* (
    session: AuthSessionId,
    input: PersonalNetworkWebProjectsInput,
  ) {
    const active = node;
    if (!bridge || !config?.enabled || config.version !== 2 || !active) return projectsOffline();
    return yield* bridge.execute(config.id, session, input, (target, packet) =>
      active.callApplication(target, packet),
    );
  });
  return PersonalNetwork.of({
    getStatus: Effect.sync(snapshot),
    setEnabled,
    getIdentity,
    enroll,
    webAccess,
    webProjects,
  });
});

export const layer = Layer.effect(PersonalNetwork, make);
