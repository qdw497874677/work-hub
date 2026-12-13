// @effect-diagnostics nodeBuiltinImport:off -- Allocate an unused loopback port for the center.
import * as NodeNet from "node:net";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  OrchestratorMcpThreadSendResult,
  type PersonalClusterMembers,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as Harness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../orchestration-v2/testkit/CapturingCodexAdapter.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Cluster from "./runtime.ts";
import * as ConversationMcp from "./conversationMcp.ts";

const host = "127.0.0.1";
const isSendResult = Schema.is(OrchestratorMcpThreadSendResult);
const decodeSendResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadSendResult);
const freePort = Effect.promise(
  () =>
    new Promise<number>((resolve, reject) => {
      const socket = NodeNet.createServer();
      socket.once("error", reject);
      socket.listen(0, host, () => {
        const address = socket.address();
        socket.close(() => {
          if (address && typeof address === "object") resolve(address.port);
          else reject(new Error("No loopback address"));
        });
      });
    }),
);

const device = Effect.fn("test.device")(function* (name: string) {
  const config = yield* Harness.makeReplayServerConfig(name);
  const identity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make(name)),
  });
  const cluster = Cluster.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(identity),
    Layer.provide(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
  );
  const context = yield* Layer.build(cluster);
  const service = Context.get(context, Cluster.PersonalCluster);
  const until = (predicate: (s: PersonalClusterMembers) => boolean) =>
    service
      .members(AuthSessionId.make("owner"))
      .pipe(
        Stream.filter(predicate),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.timeout("15 seconds"),
      );
  return { name, service, until, context, config };
});

const member = Effect.fn("test.member")(function* (name: string) {
  const local = yield* device(name);
  const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  const adapter = ProviderAdapterRegistry.layerSingle(
    makeCapturingCodexAdapter(captured, {
      response: `${name} replied.`,
      modelSelection,
    }),
  );
  const db = Sqlite.layerMemory;
  const orchestration = Harness.layerWithRegistry(
    { name, runtimePolicyOverride: { cwd: local.config.stateDir } },
    adapter,
    { databaseLayer: db },
  );
  const threads = ThreadManagement.layer.pipe(
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(db))),
    Layer.provideMerge(orchestration),
    Layer.provideMerge(ServerSettings.layerTest()),
  );
  const runtime = ConversationMcp.layer.pipe(
    Layer.provide(OrchestratorMcpService.layer),
    Layer.provideMerge(threads),
    Layer.provide(ThreadSearch.layer.pipe(Layer.provide(db))),
    Layer.provideMerge(ProjectStore.layer.pipe(Layer.provide(db))),
    Layer.provide(
      Layer.mergeAll(
        adapter,
        NodeCrypto.layer,
        NodeServices.layer,
        Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
      ),
    ),
  );
  const acknowledged = yield* Deferred.make<OrchestratorMcpThreadSendResult>();
  let holdNextReceipt = false;
  const conversations = local.service.conversations!;
  const withReceiptGate = Context.add(local.context, Cluster.PersonalCluster, {
    ...local.service,
    conversations: {
      ...conversations,
      register: (receive) =>
        conversations.register((source, request) =>
          receive(source, request).pipe(
            Effect.tap((result) => {
              if (!holdNextReceipt || !isSendResult(result)) return Effect.void;
              holdNextReceipt = false;
              return Deferred.succeed(acknowledged, result).pipe(Effect.andThen(Effect.never));
            }),
          ),
        ),
    },
  });
  const context = yield* Layer.build(runtime).pipe(Effect.provide(withReceiptGate));
  const orchestrator = Context.get(context, Orchestrator.OrchestratorV2);
  const threadId = ThreadId.make(`thread:${name}`);
  const title = `Build on ${name}`;
  const projectId = ProjectId.make(`project:${name}`);
  const occurredAt = "2026-01-01T00:00:00.000Z";
  yield* Context.get(context, ProjectStore.ProjectStoreV2).apply({
    sequence: 0,
    eventId: EventId.make(`created:${name}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: name,
      workspaceRoot: local.config.stateDir,
      defaultModelSelection: null,
      scripts: [],
      createdAt: occurredAt,
      updatedAt: occurredAt,
    },
  });
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${name}`),
    threadId,
    title,
    projectId,
    modelSelection,
    runtimeMode: "auto",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const call = (target: string, tool: string, args: unknown) =>
    local.service.conversations!.call(target, {
      tool,
      sender: { threadId, title },
      limits: { runtimeMode: "auto", interactionMode: "default" },
      arguments: args,
    });
  return {
    ...local,
    threadId,
    captured,
    call,
    projection: orchestrator.getThreadProjection(threadId),
    holdReceipt: () => {
      holdNextReceipt = true;
    },
    acknowledged: Deferred.await(acknowledged),
  };
});

it.live(
  "contacts both original threads through a TLS center without a peer link, and honors revocation and receipts",
  () =>
    Effect.gen(function* () {
      const center = yield* device("center");
      const b = yield* member("laptop");
      const c = yield* member("workstation");
      expect(
        (yield* center.service.enroll({
          type: "init",
          role: "gateway",
          listen: { host, port: yield* freePort },
        })).ok,
      ).toBe(true);
      expect((yield* center.service.setEnabled(true)).running).toBe(true);
      for (const target of [b, c]) {
        const invitation = yield* center.service.join({
          type: "create",
          advertisedHost: host,
          includeLabels: true,
        });
        const capsule = invitation.capsule!;
        const inspected = yield* target.service.join({ type: "inspect", capsule });
        expect(inspected.gateway?.label).toBe("center");
        expect(
          (yield* target.service.join({
            type: "join",
            capsule,
            expectedGatewayPin: inspected.gateway!.pin,
            allowConversations: target === b,
          })).ok,
        ).toBe(true);
        const pending = (yield* center.until((s) => s.pending.length > 0)).pending[0]!;
        expect(pending.memberId).toBe(target.name);
        expect(
          (yield* center.service.join({
            type: "approve",
            requestDigest: pending.requestDigest,
            expectedMemberPin: pending.memberPin,
          })).ok,
        ).toBe(true);
        yield* target.until(
          (s) => s.running && s.members.some((m) => m.connected && m.role === "gateway"),
        );
      }
      yield* b.until((s) =>
        s.members.some((m) => m.id === c.name && m.conversationState === "denied"),
      );
      const read = b.call(c.name, "t3_thread_read", { threadId: c.threadId });
      expect(yield* Effect.result(read)).toMatchObject({
        _tag: "Failure",
        failure: { code: "capability_denied" },
      });
      expect((yield* c.service.join({ type: "conversations", allow: true })).ok).toBe(true);
      yield* b.until((s) =>
        s.members.some((m) => m.id === c.name && m.conversationState === "allowed"),
      );
      for (const [from, to] of [
        [b, c],
        [c, b],
      ] as const) {
        const threadId = to.threadId;
        expect(yield* from.call(to.name, "t3_thread_list", { allProjects: true })).toMatchObject({
          threads: [{ threadId }],
        });
        expect(yield* from.call(to.name, "t3_thread_search", { query: to.name })).toMatchObject({
          matches: [{ threadId }],
        });
        const send = from.call(to.name, "t3_thread_send", {
          threadId,
          message: "Check the build",
          clientRequestId: "check",
        });
        const sent = yield* decodeSendResult(yield* send);
        expect(
          yield* from.call(to.name, "t3_thread_wait", {
            threadId,
            runId: sent.runId,
            timeoutMs: 10000,
          }),
        ).toMatchObject({ status: "completed", timedOut: false });
        const reply = yield* from.call(to.name, "t3_thread_read", { threadId });
        expect(JSON.stringify(reply)).toContain(`${to.name} replied.`);
        expect(yield* send).toMatchObject({ messageId: sent.messageId, runId: sent.runId });
        expect(yield* Ref.get(to.captured)).toHaveLength(1);
        expect((yield* to.projection).runs).toHaveLength(1);
      }
      c.holdReceipt();
      const interrupted = b.call(c.name, "t3_thread_send", {
        threadId: c.threadId,
        message: "One more check",
        clientRequestId: "lost-receipt",
      });
      const sending = yield* Effect.forkChild(Effect.result(interrupted));
      const committed = yield* c.acknowledged.pipe(Effect.timeout("10 seconds"));
      expect((yield* center.service.setEnabled(false)).running).toBe(false);
      expect(yield* Fiber.join(sending).pipe(Effect.timeout("10 seconds"))).toMatchObject({
        _tag: "Failure",
        failure: { code: "orchestration_error" },
      });
      yield* b.until((s) => !s.members.some((m) => m.connected && m.id === c.name));
      expect(yield* Effect.result(read)).toMatchObject({
        _tag: "Failure",
        failure: { code: "orchestration_error" },
      });
      expect((yield* center.service.setEnabled(true)).running).toBe(true);
      yield* b.until((s) =>
        s.members.some((m) => m.id === c.name && m.conversationState === "allowed"),
      );
      expect(JSON.stringify(yield* read)).toContain("One more check");
      expect(yield* interrupted).toMatchObject({
        messageId: committed.messageId,
        runId: committed.runId,
      });
      expect(
        yield* b.call(c.name, "t3_thread_wait", {
          threadId: c.threadId,
          runId: committed.runId,
          timeoutMs: 10000,
        }),
      ).toMatchObject({ status: "completed", timedOut: false });
      expect(yield* Ref.get(c.captured)).toHaveLength(2);
      expect((yield* c.projection).runs).toHaveLength(2);
      expect((yield* c.service.join({ type: "conversations", allow: false })).ok).toBe(true);
      expect(yield* Effect.result(read)).toMatchObject({
        _tag: "Failure",
        failure: { code: "capability_denied" },
      });
    }).pipe(Effect.provide(NodeServices.layer)),
);
