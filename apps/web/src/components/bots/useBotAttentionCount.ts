import { RegistryContext } from "@effect/atom-react";
import type { BotAttentionSnapshot, EnvironmentId } from "@t3tools/contracts";
import { useContext, useEffect, useState } from "react";

import { useQuietThreadShells } from "../../state/entities";
import { fetchBotAttentionFailures, subscribeBotEnvironmentWatch } from "./botCommands";
import { classifyBotThread } from "./botSidebar";

function countBotAttentionSnapshot(snapshot: BotAttentionSnapshot | null): number {
  if (!snapshot) return 0;
  return snapshot.failures.length + snapshot.waitingItems.length + snapshot.pausedRoots.length;
}

export function useBotAttentionCount(environmentIds: readonly EnvironmentId[]): number {
  const registry = useContext(RegistryContext);
  const envKey = environmentIds.join("\0");
  const [countsByEnv, setCountsByEnv] = useState<Readonly<Record<string, number>>>({});
  const shells = useQuietThreadShells();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe to server bot watch streams for sidebar attention badge
  useEffect(() => {
    const activeEnvIds = envKey ? (envKey.split("\0") as EnvironmentId[]) : [];
    if (activeEnvIds.length === 0) return;
    let active = true;
    const unsubscribers: Array<() => void> = [];
    const sequences = new Map<EnvironmentId, number>();

    for (const environmentId of activeEnvIds) {
      const load = () => {
        const nextSequence = (sequences.get(environmentId) ?? 0) + 1;
        sequences.set(environmentId, nextSequence);
        void fetchBotAttentionFailures(registry, environmentId)
          .then((snapshot) => {
            if (!active || sequences.get(environmentId) !== nextSequence) return;
            const count = countBotAttentionSnapshot(snapshot);
            setCountsByEnv((prev) =>
              prev[environmentId] === count ? prev : { ...prev, [environmentId]: count },
            );
          })
          .catch(() => {
            if (!active || sequences.get(environmentId) !== nextSequence) return;
            setCountsByEnv((prev) =>
              prev[environmentId] === 0 ? prev : { ...prev, [environmentId]: 0 },
            );
          });
      };
      load();
      unsubscribers.push(subscribeBotEnvironmentWatch(registry, environmentId, load));
    }

    return () => {
      active = false;
      for (const unsubscribe of unsubscribers) unsubscribe();
    };
  }, [registry, envKey]);

  if (environmentIds.length === 0) return 0;

  const envSet = new Set(environmentIds);
  let total = 0;
  for (const envId of environmentIds) {
    total += countsByEnv[envId] ?? 0;
  }
  for (const shell of shells) {
    if (!envSet.has(shell.environmentId)) continue;
    if (!shell.hasPendingApprovals && !shell.hasPendingUserInput) continue;
    if (classifyBotThread(shell) !== null) {
      total += 1;
    }
  }
  return total;
}
