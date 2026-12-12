import { ProjectId, SharedResourceError, type SharedResourceAvailable } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PersonalNetwork from "../personalNetwork/runtime.ts";
import * as Registry from "./Registry.ts";

type Resolved = ReadonlyArray<SharedResourceAvailable[number] & { readonly body: string }>;

export class SharedResourceEffective extends Context.Service<
  SharedResourceEffective,
  {
    readonly forProject: (projectId: string) => Effect.Effect<Resolved, SharedResourceError>;
  }
>()("work-hub/sharedResources/Effective/SharedResourceEffective") {}

export const layerEmpty = Layer.succeed(SharedResourceEffective, {
  forProject: Effect.fn("SharedResourceEffective.forProject")(() => Effect.succeed([])),
});

const make = Effect.gen(function* () {
  const registry = yield* Registry.SharedResourceRegistry;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const network = yield* PersonalNetwork.PersonalNetwork;
  return SharedResourceEffective.of({
    forProject: Effect.fn("SharedResourceEffective.forProject")(function* (projectId) {
      const status = yield* network.getStatus;
      if (status.role === "member") {
        if (!status.enabled || (yield* network.getIdentity) === null) return [];
        if (!network.resourcePeer)
          return yield* new SharedResourceError({
            reason: "unavailable",
            detail: "The shared resource authority is unavailable.",
          });
        return (yield* network.resourcePeer.effective(ProjectId.make(projectId))).items;
      }
      if (status.problem && status.problem !== "not-configured") {
        return yield* new SharedResourceError({
          reason: "unavailable",
          detail: "Cannot verify the shared resource authority.",
        });
      }
      return yield* registry.resolve({
        environmentId: yield* environment.getEnvironmentId,
        projectId,
      });
    }),
  });
});

export const layer = Layer.effect(SharedResourceEffective, make);
