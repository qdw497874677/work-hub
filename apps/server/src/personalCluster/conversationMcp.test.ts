import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";

import { decodeConversationRequest, layer } from "./conversationMcp.ts";
import * as PersonalCluster from "./runtime.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";

const request = {
  tool: "t3_thread_send",
  sender: { threadId: "thread:source", title: "Source" },
  limits: { runtimeMode: "auto", interactionMode: "default" },
  arguments: { threadId: "thread:target", message: "hello", clientRequestId: "one" },
};

describe("cluster conversation protocol", () => {
  it.effect("accepts a bounded native send", () =>
    Effect.gen(function* () {
      const decoded = yield* decodeConversationRequest(request);
      expect(decoded.tool).toBe("t3_thread_send");
    }),
  );

  it.effect.each([
    { ...request, tool: "t3_thread_interrupt" },
    { ...request, owner: true },
    { ...request, sender: { ...request.sender, environmentId: "forged" } },
    { ...request, arguments: { ...request.arguments, mode: "restart" } },
    { ...request, arguments: { ...request.arguments, freshContext: false } },
    { ...request, arguments: { ...request.arguments, outputSchema: {} } },
    { ...request, arguments: { ...request.arguments, environmentId: "other" } },
    { ...request, tool: "t3_thread_list", arguments: { viaCluster: true } },
    { ...request, arguments: { threadId: "thread:target", message: "hello" } },
  ])("rejects operations outside the conversation grant: %o", (invalid) =>
    Effect.gen(function* () {
      const result = yield* Effect.flip(decodeConversationRequest(invalid));
      expect(result.code).toBe("invalid_request");
    }),
  );
});

it.effect.each([false, true])(
  "executes native sends with source-scoped IDs and policy lock=%s",
  (locked) =>
    Effect.gen(function* () {
      const sends: Array<ThreadManagement.ThreadManagementSendInput> = [];
      let receive:
        | ((
            source: string,
            request: unknown,
          ) => Effect.Effect<unknown, import("@t3tools/contracts").OrchestratorMcpFailure>)
        | undefined;
      const target = {
        ...liveThreadShell(ThreadId.make("thread:target"), { runtimeMode: "auto" }),
        projectId: ProjectId.make("project:target"),
      };
      const conversations: NonNullable<
        PersonalCluster.PersonalCluster["Service"]["conversations"]
      > = {
        members: () => [],
        call: () => Effect.die("unused"),
        register: (handler: typeof receive) =>
          Effect.sync(() => {
            receive = handler;
          }),
      };
      const fixtures = Layer.mergeAll(
        Layer.mock(PersonalCluster.PersonalCluster)({
          conversations,
          browserHttpAllowed: () => false,
          isRouteSession: () => false,
        }),
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:target")),
        }),
        Layer.mock(ThreadSearch.ThreadSearch)({}),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(target),
          getProjectThreadRecords: () => Effect.succeed({ thread: target } as never),
          sendToThread: (input) =>
            Effect.sync(() => {
              sends.push(input);
              return {
                run: { id: RunId.make("run:one"), status: "running" },
                delivery: "started",
              } as never;
            }),
        }),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        ServerSettings.layerTest(
          { linkedEnvironmentsEnabled: false },
          locked
            ? { organization: "Example", lockedSettings: ["linkedEnvironmentsEnabled"] }
            : undefined,
        ),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        NodeCrypto.layer,
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            layer.pipe(Layer.provide(OrchestratorMcpService.layer), Layer.provide(fixtures)),
          );
          if (receive === undefined) throw new Error("handler not registered");
          const handler = receive;
          if (locked) {
            const denied = yield* Effect.result(handler("environment:source-b", request));
            expect(denied).toMatchObject({
              _tag: "Failure",
              failure: { code: "capability_denied" },
            });
            expect(sends).toHaveLength(0);
            return;
          }
          yield* handler("environment:source-b", request);
          yield* handler("environment:source-b", request);
          yield* handler("environment:source-c", request);
          expect(sends).toHaveLength(3);
          expect(sends[0]?.commandId).toBe(sends[1]?.commandId);
          expect(sends[0]?.commandId).not.toBe(sends[2]?.commandId);
          expect(sends[0]?.linkedSender).toEqual({
            environmentId: "environment:source-b",
            threadId: "thread:source",
            title: "Source",
          });
          const denied = yield* Effect.result(
            handler("environment:source-b", {
              ...request,
              limits: { runtimeMode: "approval-required", interactionMode: "default" },
            }),
          );
          expect(denied).toMatchObject({
            _tag: "Failure",
            failure: { code: "runtime_mode_escalation_denied" },
          });
          expect(sends).toHaveLength(3);
        }),
      );
    }),
);
