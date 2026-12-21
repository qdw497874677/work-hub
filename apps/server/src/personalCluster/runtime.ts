import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Queue from "effect/Queue";
import * as Deferred from "effect/Deferred";
import { HttpServer } from "effect/http";
import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import {
  EnvironmentAuth,
  isPairedFullBrowser,
  type AuthenticatedSession,
} from "../auth/EnvironmentAuth.ts";
import { createMemberRpcConnector, type MemberRpcService } from "./memberRpc.ts";
import { makeConversations, suggestedHost, type ClusterConversations } from "./conversations.ts";
import type { EnvironmentChannel } from "./memberStreams.ts";
import type {
  AuthSessionId,
  PersonalClusterWebAccessInput,
  PersonalClusterWebAccessResult,
  PersonalClusterWebProjectsInput,
  PersonalClusterWebProjectsResult,
  PersonalClusterStatus,
  PersonalClusterIdentity,
  PersonalClusterEnrollmentAction,
  PersonalClusterEnrollmentResult,
  PersonalClusterJoinAction,
  PersonalClusterJoinResult,
  PersonalClusterMembers,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { allowsRemoteClients } from "../policy/managedLimits.ts";
import { networkCertificatePin, parseNetworkConfig, prepareNetworkNode } from "./config.ts";
import {
  changeEnrollment,
  conversationAuthority,
  saveConversationAccess,
  publicEnrollment,
  readNetworkConfig,
  tlsForEnrollment,
} from "./enrollmentStore.ts";
import { startNetworkNode, type NetworkNodeOptions } from "./node.ts";
import { createJoinWorkflow } from "./joinWorkflow.ts";
import { type EnrollmentAction, isEnrollmentError } from "./enrollment.ts";
import { makeBotCarrier, type BotCarrier } from "./botCarrier.ts";

export class PersonalCluster extends Context.Service<
  PersonalCluster,
  {
    readonly getStatus: Effect.Effect<PersonalClusterStatus>;
    readonly conversations?: ClusterConversations | undefined;
    readonly botCarrier?: BotCarrier | undefined;
    readonly botPeerChanges?: Stream.Stream<void> | undefined;
    readonly setEnabled: (enabled: boolean) => Effect.Effect<PersonalClusterStatus>;
    readonly members: (session: AuthSessionId) => Stream.Stream<PersonalClusterMembers>;
    readonly consent: (
      session: AuthenticatedSession,
      allow: boolean,
    ) => Effect.Effect<{ allowed: boolean }>;
    readonly browserHttpAllowed: (id: AuthSessionId) => boolean;
    readonly awaitBrowserHttpRevocation: (id: AuthSessionId) => Effect.Effect<void>;
    readonly isRouteSession: (id: AuthSessionId) => boolean;
    readonly memberDescriptor: (
      id: string,
      session: AuthenticatedSession,
    ) => Effect.Effect<ExecutionEnvironmentDescriptor | null>;
    readonly openMember: (
      id: string,
      session: AuthenticatedSession,
      callbacks: { message: (text: string) => void; closed: () => void },
    ) => Effect.Effect<EnvironmentChannel, string>;
    readonly join: (action: PersonalClusterJoinAction) => Effect.Effect<PersonalClusterJoinResult>;
    readonly getIdentity: Effect.Effect<PersonalClusterIdentity | null>;
    readonly webAccess: (
      session: AuthSessionId,
      input: PersonalClusterWebAccessInput,
    ) => Effect.Effect<PersonalClusterWebAccessResult>;
    readonly webProjects: (
      session: AuthSessionId,
      input: PersonalClusterWebProjectsInput,
    ) => Effect.Effect<PersonalClusterWebProjectsResult>;
    readonly enroll: (
      action: PersonalClusterEnrollmentAction,
    ) => Effect.Effect<PersonalClusterEnrollmentResult>;
  }
>()("work-hub/personalCluster/runtime/PersonalCluster") {}

type Config = ReturnType<typeof parseNetworkConfig>;
type Roster = Extract<Config, { role: unknown }>;
type Node = Awaited<ReturnType<typeof startNetworkNode>>;
type Problem = "not-configured" | "policy" | "invalid-config" | "startup-failed" | "persist-failed";
const descriptorRequest = "work-hub.environment-descriptor.v1";
const decodeDescriptor = Schema.decodeUnknownSync(
  Schema.fromJsonString(ExecutionEnvironmentDescriptor),
);

const readConfig = () => readNetworkConfig().pipe(Effect.mapError((): Problem => "invalid-config"));

const openNode = Effect.fn("PersonalCluster.openNode")(function* (
  config: Roster,
  onPeerState?: NetworkNodeOptions["onPeerState"],
  onApplication?: NetworkNodeOptions["onApplication"],
  onDirectoryChange?: () => void,
  createConnector?: (key: string) => MemberRpcService | undefined,
  acceptConversation?: NetworkNodeOptions["acceptConversation"],
) {
  if (!allowsRemoteClients(yield* ManagedPolicy.ManagedPolicy))
    return yield* Effect.fail<Problem>("policy");
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const id = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId;
  let tls;
  if (config.version === 2) {
    tls = yield* tlsForEnrollment(config, id).pipe(
      Effect.mapError((): Problem => "invalid-config"),
    );
  } else {
    const key = yield* (yield* ServerSecretStore.ServerSecretStore)
      .get("personal-network-node-key")
      .pipe(Effect.mapError((): Problem => "startup-failed"));
    if (Option.isNone(key)) return yield* Effect.fail<Problem>("startup-failed");
    const dir = path.join(stateDir, "personal-network");
    const [ca, cert] = yield* Effect.all(
      [fs.readFileString(path.join(dir, "ca.pem")), fs.readFileString(path.join(dir, "node.pem"))],
      { concurrency: 2 },
    ).pipe(Effect.mapError((): Problem => "startup-failed"));
    tls = { ca, cert, key: new TextDecoder().decode(key.value) };
  }
  const options = yield* Effect.try({
    try: () => prepareNetworkNode(config, id, tls),
    catch: (): Problem => "invalid-config",
  });
  const connector = config.version === 2 ? createConnector?.(tls.key) : undefined;
  const node = yield* Effect.tryPromise({
    try: () =>
      startNetworkNode({
        ...options,
        ...(onPeerState && { onPeerState }),
        ...(onApplication && { onApplication }),
        ...(acceptConversation && { acceptConversation }),
        ...(onDirectoryChange && { directory: true, onDirectoryChange }),
        ...(connector && {
          acceptEnvironment: connector.acceptEnvironment,
          verifyEnvironmentSource: (source, target, proof) => {
            try {
              connector.verifyGatewayOpen(source.id, target, proof);
              return true;
            } catch {
              return false;
            }
          },
        }),
      }),
    catch: (): Problem => "startup-failed",
  });
  return { node, id, connector, pin: options.identity?.pin };
});

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .remove(path.join(stateDir, "shared-resource-cache"), { recursive: true, force: true })
    .pipe(
      Effect.catch(() => Effect.logWarning("Could not remove the retired shared resource cache.")),
    );
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const lock = yield* Semaphore.make(1);
  let config: Config | null = null;
  let dirty = false;
  let problem: Problem | null = null;
  let node: Node | null = null;
  let activeBotRoster: Extract<Roster, { version: 2 }> | null = null;
  let environmentId: string | null = null;
  let connector: MemberRpcService | undefined;
  const serverEnvironment = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment),
  );
  const auth = Option.getOrUndefined(yield* Effect.serviceOption(EnvironmentAuth));
  const address = Option.getOrUndefined(
    yield* Effect.serviceOption(HttpServer.HttpServer),
  )?.address;
  const consents = new Map<AuthSessionId, Deferred.Deferred<void>>();
  const connected = new Set<string>();
  let workflow: ReturnType<typeof createJoinWorkflow> | undefined;
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const notify of listeners) notify();
  };
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const botCarrier = makeBotCarrier({
    current: () => {
      const roster = activeBotRoster;
      if (
        !node ||
        !roster ||
        config?.version !== 2 ||
        !config.enabled ||
        !allowsRemoteClients(policy) ||
        config.id !== roster.id ||
        config.cert !== roster.cert ||
        JSON.stringify(config.peers.map(({ id, pin, role }) => [id, pin, role])) !==
          JSON.stringify(roster.peers.map(({ id, pin, role }) => [id, pin, role]))
      )
        return null;
      return {
        node,
        local: { id: roster.id, pin: networkCertificatePin(roster.cert) },
        peers: roster.peers.map(({ id, pin }) => ({ id, pin, connected: connected.has(id) })),
      };
    },
    run,
  });
  const label = async () =>
    serverEnvironment
      ? (await run(serverEnvironment.getDescriptor)).label.slice(0, 256)
      : (environmentId ?? "");
  let access: string | null = null;
  let legacyPin: string | null = null;
  const currentAuthority = () =>
    config && "role" in config ? conversationAuthority(config, environmentId, legacyPin) : null;
  const hasAccess = () => access !== null && currentAuthority() === access;
  const conversations = makeConversations({
    current: () => (config?.enabled && allowsRemoteClients(policy) ? node : null),
    local: () => environmentId,
    allowed: hasAccess,
    label,
    changed,
    run,
  });
  const configPath = path.join(stateDir, "personal-network", "config.json");
  const dependencies = yield* Effect.context<
    | Effect.Services<ReturnType<typeof openNode>>
    | Effect.Services<ReturnType<typeof readConfig>>
    | Effect.Services<ReturnType<typeof writeFileStringAtomically>>
    | Effect.Services<ReturnType<typeof changeEnrollment>>
  >();
  const snapshot = (): PersonalClusterStatus => ({
    configured: config !== null && "role" in config,
    enabled: config?.enabled ?? false,
    running: node !== null,
    role: config && "role" in config ? config.role : null,
    environmentId,
    connectedPeerIds: [...connected].sort(),
    peerIds: config && "role" in config ? config.peers.map((peer) => peer.id) : [],
    problem,
  });
  const membersSnapshot = (): PersonalClusterMembers => ({
    running: node !== null && config?.enabled === true,
    conversationAccess: hasAccess(),
    ...(config?.version === 2 && config.role === "gateway" && { supportsRetireGateway: true }),
    ...(config?.version === 2 && config.listen && { listen: config.listen }),
    members:
      node?.getDirectory?.().map((entry) => ({
        ...entry,
        ...(entry.connected && conversations.metadata.get(entry.id)),
      })) ??
      (config && "peers" in config
        ? config.peers.map((p) => ({ id: p.id, role: p.role, connected: false }))
        : []),
    pending: workflow?.pending() ?? [],
    joining: workflow?.joining() ?? null,
  });
  const members = (sessionId: AuthSessionId) =>
    Stream.callback<PersonalClusterMembers>(
      (mailbox) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const host = suggestedHost();
            const notify = () => {
              Queue.offerUnsafe(mailbox, {
                ...membersSnapshot(),
                ...(host && { suggestedHost: host }),
                httpAccessAllowed: consents.has(sessionId),
              });
            };
            listeners.add(notify);
            notify();
            return notify;
          }),
          (notify) =>
            Effect.sync(() => {
              listeners.delete(notify);
            }),
        ),
      { bufferSize: 1, strategy: "sliding" },
    );
  const botPeerChanges = Stream.callback<void>(
    (mailbox) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          let previous = botCarrier.service.peers();
          const notify = () => {
            const next = botCarrier.service.peers();
            if (
              next.length === previous.length &&
              next.every(
                (peer, index) =>
                  peer.peerId === previous[index]?.peerId &&
                  peer.authority === previous[index]?.authority &&
                  peer.connected === previous[index]?.connected,
              )
            )
              return;
            previous = next;
            Queue.offerUnsafe(mailbox, undefined);
          };
          listeners.add(notify);
          return notify;
        }),
        (notify) =>
          Effect.sync(() => {
            listeners.delete(notify);
          }),
      ),
    { bufferSize: 1, strategy: "sliding" },
  );
  const launch = Effect.fn("PersonalCluster.launch")(function* (roster: Roster) {
    let launched: Node | null = null;
    const result = yield* openNode(
      roster,
      (id, state) => {
        if (state === "connected") {
          connected.add(id);
        } else connected.delete(id);
        changed();
      },
      (source, packet, signal) =>
        conversations.control(source, packet) ??
        (launched && botCarrier.control(source, packet, signal, launched)) ??
        (roster.version === 2 && packet === descriptorRequest && serverEnvironment
          ? run(serverEnvironment.getDescriptor.pipe(Effect.map((d) => JSON.stringify(d))), {
              signal,
            })
          : Promise.reject(new Error("Unsupported application request"))),
      () => {
        conversations.refresh();
        changed();
      },
      (key) =>
        auth && address && typeof address === "object" && "port" in address
          ? createMemberRpcConnector({
              auth,
              key: () => key,
              address: () => address,
              roster: () =>
                config?.version === 2 &&
                roster.version === 2 &&
                config.id === roster.id &&
                config.cert === roster.cert
                  ? config
                  : null,
              connected: (id) =>
                node !== null &&
                config?.enabled === true &&
                (id === environmentId ||
                  node.getDirectory().some((m) => m.id === id && m.connected)),
            })
          : undefined,
      conversations.accept,
    ).pipe(Effect.provide(dependencies), Effect.result);
    if (result._tag === "Failure") {
      problem = result.failure;
      return;
    }
    node = result.success.node;
    launched = node;
    activeBotRoster = roster.version === 2 ? roster : null;
    connector = result.success.connector;
    environmentId = result.success.id;
    if (roster.version === 1) legacyPin = result.success.pin ?? null;
    conversations.refresh();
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
  const stopNode = Effect.fn("PersonalCluster.stopNode")(function* () {
    conversations.reset();
    const closing = node;
    if (closing) yield* Effect.promise(() => closing.close());
    node = null;
    activeBotRoster = null;
    connected.clear();
  });
  const clearNetworkAccess = () => {
    access = null;
    conversations.accessChanged();
    for (const grant of consents.values()) Deferred.doneUnsafe(grant, Effect.void);
    consents.clear();
  };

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
        activeBotRoster = null;
        connected.clear();
      }),
    ),
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      await workflow?.close();
    }),
  );

  const loaded = yield* readConfig().pipe(Effect.provide(dependencies), Effect.result);
  if (loaded._tag === "Failure") problem = loaded.failure;
  else {
    config = loaded.success;
    if (!config || !("role" in config)) problem = "not-configured";
    else {
      environmentId = yield* identity.getEnvironmentId;
      const fs = yield* FileSystem.FileSystem;
      if (config.version === 1) {
        legacyPin = yield* fs
          .readFileString(path.join(stateDir, "personal-network", "node.pem"))
          .pipe(
            Effect.flatMap((cert) =>
              Effect.try({
                try: () => networkCertificatePin(cert),
                catch: (): Problem => "invalid-config",
              }),
            ),
            Effect.orElseSucceed(() => null),
          );
      }
      const stored = yield* fs
        .readFileString(path.join(stateDir, "personal-network", "conversation-access.json"))
        .pipe(Effect.orElseSucceed(() => ""));
      const authority = currentAuthority();
      if (authority && stored === `${authority}\n`) access = authority;
      if (config.enabled) yield* Effect.uninterruptible(launch(config));
    }
  }

  const setEnabledGuarded = Effect.fn("PersonalCluster.setEnabled")(
    function* (enabled: boolean, guard: () => boolean = () => true) {
      if (!guard()) return snapshot();
      if (!enabled) workflow?.reset();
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
        conversations.reset();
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
        activeBotRoster = null;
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
    Effect.tap(() => Effect.sync(changed)),
  );

  const enrollGuarded = Effect.fn("PersonalCluster.enroll")(
    function* (action: EnrollmentAction, guard: () => boolean = () => true) {
      if (!guard())
        return {
          ok: false,
          message: "Invitation no longer active.",
          identity: yield* getIdentity,
          bundle: null,
        };
      if (action.type === "remove" || action.type === "listen") workflow?.reset();
      // Do not overwrite a pending, unpersisted disable with an older snapshot from disk.
      if (dirty)
        return {
          ok: false,
          message: "Save the current network switch setting before changing membership.",
          identity: yield* getIdentity,
          bundle: null,
        };
      if (action.type === "remove" && config?.version === 2 && config.role === "member") {
        access = null;
        conversations.accessChanged();
      }
      const changed = yield* changeEnrollment(action).pipe(
        Effect.provide(dependencies),
        Effect.result,
      );
      if (changed._tag === "Failure") {
        if (!isEnrollmentError(changed.failure)) {
          // An atomic rename can succeed before directory sync fails. Never retain old trust on an ambiguous write.
          if (action.type === "retire-gateway") {
            clearNetworkAccess();
            workflow?.reset();
          }
          yield* stopNode();
          const loaded = yield* readConfig().pipe(Effect.provide(dependencies), Effect.result);
          config = loaded._tag === "Success" ? loaded.success : null;
          problem = "persist-failed";
        }
        return {
          ok: false,
          ...(isEnrollmentError(changed.failure) &&
            changed.failure.reason && { reason: changed.failure.reason }),
          message: isEnrollmentError(changed.failure)
            ? changed.failure.message
            : "Could not persist enrollment. Check the local state and retry.",
          identity: yield* getIdentity,
          bundle: null,
        };
      }
      const { state, bundle, restart } = changed.success;
      if (action.type === "retire-gateway") {
        clearNetworkAccess();
        config = state;
        workflow?.reset();
      }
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
    Effect.tap(() => Effect.sync(changed)),
  );
  const setAccess = Effect.fn("PersonalCluster.setConversationAccess")(
    function* (allow: boolean, guard: () => boolean = () => true) {
      if (!guard() || !config || !("role" in config) || (allow && !allowsRemoteClients(policy)))
        return false;
      const authority = allow ? currentAuthority() : null;
      if (allow && !authority) return false;
      if (!allow) {
        access = null;
        conversations.accessChanged();
      }
      const result = yield* saveConversationAccess(authority).pipe(
        Effect.provide(dependencies),
        Effect.result,
      );
      if (result._tag === "Failure") return false;
      access = authority;
      if (allow) conversations.accessChanged();
      return true;
    },
    Effect.uninterruptible,
    lock.withPermits(1),
    Effect.tap(() => Effect.sync(changed)),
  );
  workflow = createJoinWorkflow({
    label,
    getRoster: () => (config?.version === 2 ? config : null),
    tls: (roster) => run(tlsForEnrollment(roster, roster.id).pipe(Effect.provide(dependencies))),
    enroll: (action, guard) => run(enrollGuarded(action, guard)),
    allowConversations: (guard) => run(setAccess(true, guard)),
    enable: (guard) =>
      run(setEnabledGuarded(true, guard)).then((status) => status.running && status.enabled),
    allowed: () => allowsRemoteClients(policy),
    changed,
  });
  const activeWorkflow = workflow;
  const join = (action: PersonalClusterJoinAction) => {
    if (action.type === "conversations")
      return setAccess(action.allow).pipe(
        Effect.map((ok) => ({
          ok,
          message: ok ? null : "Could not save conversation access.",
          capsule: null,
          gateway: null,
        })),
      );
    if (action.type === "cancel")
      return Effect.sync(activeWorkflow.prepareCancellation).pipe(
        lock.withPermits(1),
        Effect.flatMap((finish) => Effect.promise(finish)),
        Effect.uninterruptible,
      );
    return Effect.promise(() => activeWorkflow.handle(action));
  };
  const openMember = (
    id: string,
    session: AuthenticatedSession,
    callbacks: { message: (text: string) => void; closed: () => void },
  ) =>
    Effect.tryPromise({
      try: async (signal) => {
        const active = node;
        if (
          !active ||
          !connector ||
          !config?.enabled ||
          !isPairedFullBrowser(session) ||
          !allowsRemoteClients(policy)
        )
          throw new Error();
        const channel = await active.openEnvironment(id, connector.sign(id, session), callbacks);
        if (signal.aborted || active !== node || !config.enabled) {
          channel.close();
          throw new Error();
        }
        return channel;
      },
      catch: () => "Member connection unavailable",
    });
  const memberDescriptor = (id: string, session: AuthenticatedSession) =>
    Effect.tryPromise({
      try: async () => {
        const active = node;
        if (
          !active ||
          !config?.enabled ||
          !isPairedFullBrowser(session) ||
          !allowsRemoteClients(policy) ||
          !active.getDirectory().some((d) => d.id === id && d.nativeRoute && d.connected)
        )
          return null;
        const parsed = decodeDescriptor(await active.callApplication(id, descriptorRequest));
        return active === node && config.enabled && parsed.environmentId === id ? parsed : null;
      },
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));

  const webAccess = (_session: AuthSessionId, _input: PersonalClusterWebAccessInput) =>
    Effect.succeed({
      ok: false,
      error: "Personal network web grants are unavailable.",
      bundle: null,
      grants: [],
    } satisfies PersonalClusterWebAccessResult);
  const webProjects = (_session: AuthSessionId, _input: PersonalClusterWebProjectsInput) =>
    Effect.succeed({
      ok: false,
      error: "Personal network web grants are unavailable.",
      projects: [],
      nextCursor: null,
    } satisfies PersonalClusterWebProjectsResult);
  return PersonalCluster.of({
    conversations: conversations.service,
    botCarrier: botCarrier.service,
    botPeerChanges,
    getStatus: Effect.sync(snapshot),
    setEnabled: setEnabledGuarded,
    getIdentity,
    enroll: enrollGuarded,
    members,
    join,
    memberDescriptor,
    openMember,
    isRouteSession: (id) => !!node && !!connector?.isRouteSession(id),
    consent: Effect.fn("PersonalCluster.consent")((session: AuthenticatedSession, allow: boolean) =>
      Effect.sync(() => {
        const previous = consents.get(session.sessionId);
        if (!allow || !isPairedFullBrowser(session) || !allowsRemoteClients(policy)) {
          consents.delete(session.sessionId);
          if (previous) Deferred.doneUnsafe(previous, Effect.void);
        } else if (!previous && consents.size < 256)
          consents.set(session.sessionId, Deferred.makeUnsafe<void>());
        changed();
        return { allowed: consents.has(session.sessionId) };
      }),
    ),
    browserHttpAllowed: (id) => consents.has(id),
    awaitBrowserHttpRevocation: Effect.fn("PersonalCluster.awaitBrowserHttpRevocation")(
      (id: AuthSessionId) =>
        Effect.suspend(() => {
          const grant = consents.get(id);
          return grant ? Deferred.await(grant) : Effect.void;
        }),
    ),
    webAccess,
    webProjects,
  });
});

export const layer = Layer.effect(PersonalCluster, make);
