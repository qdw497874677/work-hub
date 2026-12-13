import {
  EnvironmentId,
  isManagedSettingPath,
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
import { unavailable } from "../mcp/threadAccess.ts";
import * as PersonalCluster from "./runtime.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";

const tools = {
  t3_thread_list: OrchestratorMcpThreadListInput,
  t3_thread_search: ThreadToolkit.tools.t3_thread_search.parametersSchema,
  t3_thread_read: OrchestratorMcpThreadReadInput,
  t3_thread_send: OrchestratorMcpThreadSendInput,
  t3_thread_wait: OrchestratorMcpThreadWaitInput,
} as const;

const envelope = Schema.Struct({
  tool: Schema.Literals(Object.keys(tools) as Array<keyof typeof tools>),
  sender: Schema.Struct({ threadId: ThreadId, title: Schema.String }),
  limits: Schema.Struct({ runtimeMode: RuntimeMode, interactionMode: ProviderInteractionMode }),
  arguments: Schema.Unknown,
});
const decodeEnvelope = Schema.decodeUnknownEffect(envelope);
const decodeSource = Schema.decodeEffect(EnvironmentId);
const decoders = {
  t3_thread_list: Schema.decodeUnknownEffect(tools.t3_thread_list),
  t3_thread_search: Schema.decodeUnknownEffect(tools.t3_thread_search),
  t3_thread_read: Schema.decodeUnknownEffect(tools.t3_thread_read),
  t3_thread_send: Schema.decodeUnknownEffect(tools.t3_thread_send),
  t3_thread_wait: Schema.decodeUnknownEffect(tools.t3_thread_wait),
};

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
  if (
    typeof decoded.arguments !== "object" ||
    decoded.arguments === null ||
    Array.isArray(decoded.arguments)
  )
    return yield* invalid();
  const args = decoded.arguments as Record<string, unknown>;
  if (
    "environmentId" in args ||
    (decoded.tool === "t3_thread_send" &&
      (args.mode === "restart" ||
        "freshContext" in args ||
        "outputSchema" in args ||
        typeof args.clientRequestId !== "string"))
  )
    return yield* invalid();
  const options = { onExcessProperty: "error" } as const;
  switch (decoded.tool) {
    case "t3_thread_list":
      return {
        ...decoded,
        tool: decoded.tool,
        arguments: yield* decoders.t3_thread_list(args, options).pipe(Effect.mapError(invalid)),
      };
    case "t3_thread_search":
      return {
        ...decoded,
        tool: decoded.tool,
        arguments: yield* decoders.t3_thread_search(args, options).pipe(Effect.mapError(invalid)),
      };
    case "t3_thread_read":
      return {
        ...decoded,
        tool: decoded.tool,
        arguments: yield* decoders.t3_thread_read(args, options).pipe(Effect.mapError(invalid)),
      };
    case "t3_thread_send":
      return {
        ...decoded,
        tool: decoded.tool,
        arguments: yield* decoders.t3_thread_send(args, options).pipe(Effect.mapError(invalid)),
      };
    case "t3_thread_wait":
      return {
        ...decoded,
        tool: decoded.tool,
        arguments: yield* decoders.t3_thread_wait(args, options).pipe(Effect.mapError(invalid)),
      };
  }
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
