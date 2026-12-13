import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createPersonalClusterEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const status = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:personal-network:status",
    tag: WS_METHODS.personalClusterStatus,
  });
  const identity = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:personal-network:identity",
    tag: WS_METHODS.personalClusterIdentity,
  });
  return {
    status,
    identity,
    consent: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:personal-network:consent",
      tag: WS_METHODS.personalClusterConsent,
    }),
    members: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:personal-network:members",
      tag: WS_METHODS.personalClusterMembers,
      idleTtlMs: 0,
    }),
    join: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:personal-network:join",
      tag: WS_METHODS.personalClusterJoin,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(status({ environmentId, input: {} }));
          registry.refresh(identity({ environmentId, input: {} }));
        }),
    }),
    webAccess: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:personal-network:web-access",
      tag: WS_METHODS.personalClusterWebAccess,
    }),
    webProjects: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:personal-network:web-projects",
      tag: WS_METHODS.personalClusterWebProjects,
    }),
    enroll: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:personal-network:enroll",
      tag: WS_METHODS.personalClusterEnroll,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(status({ environmentId, input: {} }));
          registry.refresh(identity({ environmentId, input: {} }));
        }),
    }),
    setEnabled: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:personal-network:set-enabled",
      tag: WS_METHODS.personalClusterSetEnabled,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(status({ environmentId, input: {} }));
          registry.refresh(identity({ environmentId, input: {} }));
        }),
    }),
  };
}
