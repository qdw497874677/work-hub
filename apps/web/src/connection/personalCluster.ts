import { useAtomValue } from "@effect/atom-react";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult } from "effect/reactivity";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { connectionAtomRuntime } from "./runtime";

const choices = connectionAtomRuntime.atom(
  Stream.unwrap(
    EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.map((registry) => SubscriptionRef.changes(registry.clusterRouteChoices)),
    ),
  ),
  {
    initialValue: new Map<EnvironmentId, "cluster" | "direct">() as ReadonlyMap<
      EnvironmentId,
      "cluster" | "direct"
    >,
  },
);

const selectRoute = createRuntimeCommand(connectionAtomRuntime, {
  label: "personal-cluster:select-route",
  execute: (input: {
    readonly environmentId: EnvironmentId;
    readonly route: "cluster" | "direct";
  }) =>
    EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.flatMap((registry) => registry.selectClusterRoute(input.environmentId, input.route)),
    ),
});

export function useClusterRouteChoices() {
  const result = useAtomValue(choices);
  return AsyncResult.getOrElse(result, () => new Map<EnvironmentId, "cluster" | "direct">());
}

export function useClusterRouteChoice(environmentId: EnvironmentId): {
  route: "cluster" | "direct";
  select: (route: "cluster" | "direct") => Promise<void>;
} | null {
  const route = useClusterRouteChoices().get(environmentId);
  return route === undefined
    ? null
    : {
        route,
        select: (route) =>
          Effect.runPromise(selectRoute.run(appAtomRegistry, { environmentId, route })),
      };
}
