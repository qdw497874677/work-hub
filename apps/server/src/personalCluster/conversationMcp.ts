import {
  EnvironmentId,
  isManagedSettingPath,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadListInput,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadWaitInput,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import { assertLiveCaller, readCaller, unavailable } from "../mcp/threadAccess.ts";
import { callerLinkOrigin } from "../mcp/linkOrigin.ts";
import * as PersonalCluster from "./runtime.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";

export const readConversationCaller = Effect.fn("conversationMcp.readCaller")(function* () {
  const context = yield* readCaller();
  if (
    context.scope.client !== undefined ||
    context.caller === undefined ||
    callerLinkOrigin(context) !== undefined
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only a live local thread can use personal-cluster conversations.",
    });
  }
  yield* assertLiveCaller(context);
  return { caller: context.caller, limits: context.limits };
});

const envelope = {
  sender: Schema.Struct({ threadId: ThreadId, title: Schema.String }),
  limits: Schema.Struct({ runtimeMode: RuntimeMode, interactionMode: ProviderInteractionMode }),
};
const decodeEnvelope = Schema.decodeUnknownEffect(
  Schema.Union([
    Schema.Struct({
      ...envelope,
      tool: Schema.Literal("t3_thread_list"),
      arguments: OrchestratorMcpThreadListInput,
    }),
    Schema.Struct({
      ...envelope,
      tool: Schema.Literal("t3_thread_search"),
      arguments: ThreadToolkit.tools.t3_thread_search.parametersSchema,
    }),
    Schema.Struct({
      ...envelope,
      tool: Schema.Literal("t3_thread_read"),
      arguments: OrchestratorMcpThreadReadInput,
    }),
    Schema.Struct({
      ...envelope,
      tool: Schema.Literal("t3_thread_send"),
      arguments: Schema.Struct({
        threadId: ThreadId,
        message: OrchestratorMcpThreadSendInput.fields.message,
        mode: Schema.optional(Schema.Literals(["auto", "queue", "steer"])),
        clientRequestId: OrchestratorMcpClientRequestId,
      }),
    }),
    Schema.Struct({
      ...envelope,
      tool: Schema.Literal("t3_thread_wait"),
      arguments: OrchestratorMcpThreadWaitInput,
    }),
  ]),
);
const decodeSource = Schema.decodeEffect(EnvironmentId);

const invalid = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "Invalid cluster conversation request.",
  });

export const decodeConversationRequest = Effect.fn("conversationMcp.decodeRequest")(function* (
  input: unknown,
) {
  const decoded = yield* decodeEnvelope(input, {
    onExcessProperty: "error",
  }).pipe(Effect.mapError(invalid));
  if ("environmentId" in decoded.arguments || "viaCluster" in decoded.arguments)
    return yield* invalid();
  return decoded;
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const cluster = yield* Effect.serviceOption(PersonalCluster.PersonalCluster);
    if (Option.isNone(cluster) || cluster.value.conversations === undefined) return;
    const conversations = cluster.value.conversations;
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const searchOption = yield* Effect.serviceOption(ThreadSearch.ThreadSearch);
    const identityOption = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity);
    if (Option.isNone(searchOption) || Option.isNone(identityOption)) {
      return yield* Effect.die(
        "Cluster conversations require ThreadSearch and ServerEnvironmentIdentity.",
      );
    }
    const search = searchOption.value;
    const identity = identityOption.value;
    const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    yield* conversations.register((sourceId, raw) =>
      Effect.gen(function* () {
        if (
          Option.isSome(settings) &&
          settings.value.managedPolicy !== undefined &&
          isManagedSettingPath(settings.value.managedPolicy, "linkedEnvironmentsEnabled")
        ) {
          const enabled = yield* settings.value.getSettings.pipe(
            Effect.map((current) => current.linkedEnvironmentsEnabled),
            Effect.orElseSucceed(() => false),
          );
          if (!enabled)
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "Cluster conversations are disabled by administrator policy.",
            });
        }
        const request = yield* decodeConversationRequest(raw);
        const environmentId = yield* identity.getEnvironmentId.pipe(Effect.mapError(unavailable));
        const source = yield* decodeSource(sourceId).pipe(Effect.mapError(invalid));
        const scope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
          requestNamespace: `cluster:${encodeURIComponent(source)}:${encodeURIComponent(request.sender.threadId)}`,
          thread: undefined,
          client: undefined,
          clusterConversation: {
            limits: request.limits,
            sender: { environmentId: source, ...request.sender },
          },
        };
        switch (request.tool) {
          case "t3_thread_list": {
            return yield* service.listThreads(scope, request.arguments);
          }
          case "t3_thread_read": {
            return yield* service.readThread(scope, request.arguments);
          }
          case "t3_thread_send": {
            const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
            return yield* service
              .sendToThread(scope, request.arguments)
              .pipe(Effect.provideService(DispatchModeLimit, { ...request.limits, refused }));
          }
          case "t3_thread_wait": {
            return yield* service.waitForThread(scope, request.arguments);
          }
          case "t3_thread_search": {
            const { matches } = yield* search
              .searchThreads(request.arguments)
              .pipe(Effect.mapError(unavailable));
            return {
              currentThreadId: null,
              matches: matches.map((match) => ({
                ...match,
                link: McpInvocationContext.threadLinkFor(scope, match.threadId, match.title),
              })),
            };
          }
        }
      }),
    );
  }),
);
