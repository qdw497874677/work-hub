import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createSharedResourcesEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const revisions = Atom.family((_environmentId: string) => Atom.make(0).pipe(Atom.keepAlive));
  const catalog = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:shared-resources:catalog",
    tag: WS_METHODS.sharedResourcesCatalog,
    staleTimeMs: 0,
    refreshTrigger: ({ environmentId }) => revisions(environmentId),
  });
  const project = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:shared-resources:project",
    tag: WS_METHODS.sharedResourcesProject,
    staleTimeMs: 0,
    refreshTrigger: ({ environmentId }) => revisions(environmentId),
  });
  const available = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:shared-resources:available",
    tag: WS_METHODS.sharedResourcesAvailable,
    staleTimeMs: 0,
    refreshTrigger: ({ environmentId }) => revisions(environmentId),
  });
  const preview = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:shared-resources:preview",
    tag: WS_METHODS.sharedResourcesPreview,
    staleTimeMs: 0,
    idleTtlMs: 0,
    refreshTrigger: ({ environmentId }) => revisions(environmentId),
  });
  return {
    catalog,
    project,
    available,
    preview,
    administer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shared-resources:administer",
      tag: WS_METHODS.sharedResourcesAdminister,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => registry.update(revisions(environmentId), (revision) => revision + 1)),
    }),
    editProject: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shared-resources:edit-project",
      tag: WS_METHODS.sharedResourcesEditProject,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => registry.update(revisions(environmentId), (revision) => revision + 1)),
    }),
  };
}
