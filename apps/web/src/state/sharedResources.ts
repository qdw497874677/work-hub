import { createSharedResourcesEnvironmentAtoms } from "@t3tools/client-runtime/state/shared-resources";
import { connectionAtomRuntime } from "../connection/runtime";

export const sharedResources = createSharedResourcesEnvironmentAtoms(connectionAtomRuntime);
