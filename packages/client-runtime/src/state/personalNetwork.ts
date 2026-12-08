import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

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
    consent: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:personal-network:consent",
      tag: WS_METHODS.personalNetworkConsent,
    }),
    members: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:personal-network:members",
      tag: WS_METHODS.personalNetworkMembers,
      idleTtlMs: 0,
    }),
    join: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:personal-network:join",
      tag: WS_METHODS.personalNetworkJoin,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(status({ environmentId, input: {} }));
          registry.refresh(identity({ environmentId, input: {} }));
        }),
    }),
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
