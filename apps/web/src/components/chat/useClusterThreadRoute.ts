import type { EnvironmentId } from "@t3tools/contracts";
import { useEnvironment } from "../../state/environments";

export function useClusterThreadRoute(environmentId: EnvironmentId) {
  return useEnvironment(environmentId)?.entry.target._tag === "PersonalClusterConnectionTarget";
}
