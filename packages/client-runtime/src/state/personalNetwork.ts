import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createPersonalNetworkEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const status = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:personal-network:status",
    tag: WS_METHODS.personalNetworkStatus,
  });
  const identity = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:personal-network:identity",
    tag: WS_METHODS.personalNetworkIdentity,
  });
  return {
    status,
    identity,
    webAccess: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:personal-network:web-access",
      tag: WS_METHODS.personalNetworkWebAccess,
    }),
    webProjects: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:personal-network:web-projects",
      tag: WS_METHODS.personalNetworkWebProjects,
    }),
    enroll: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:personal-network:enroll",
      tag: WS_METHODS.personalNetworkEnroll,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(status({ environmentId, input: {} }));
          registry.refresh(identity({ environmentId, input: {} }));
        }),
    }),
    setEnabled: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:personal-network:set-enabled",
      tag: WS_METHODS.personalNetworkSetEnabled,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(status({ environmentId, input: {} }));
          registry.refresh(identity({ environmentId, input: {} }));
        }),
    }),
  };
}
