import type { BotId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useState } from "react";
import { useBotCommands } from "./botCommands";
import { useBotEnvironmentIds } from "./useBotEnvironmentIds";

export type CanvasBotBinding = { botId: BotId; name: string; role: "coordinator" | "worker" };

export function useCanvasBotBindings(environmentId: EnvironmentId, threadIds: readonly ThreadId[]) {
  const enabled = useBotEnvironmentIds().includes(environmentId);
  const commands = useBotCommands(enabled ? environmentId : null);
  const [loaded, setLoaded] = useState<{
    key: string;
    bindings: Map<ThreadId, CanvasBotBinding[]>;
    failed: boolean;
  } | null>(null);
  const key = JSON.stringify([environmentId, threadIds]);
  const readBatches = useEffectEvent(() => {
    const batches: ThreadId[][] = [];
    for (let i = 0; i < threadIds.length; i += 200) batches.push(threadIds.slice(i, i + 200));
    return batches;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh batched bindings when the visible canvas or bot data changes
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let sequence = 0;
    const load = () => {
      sequence = sequence + 1;
      const request = sequence;
      const batches = readBatches();
      setLoaded(null);
      void Promise.all([
        commands.list(),
        Promise.all(batches.map((ids) => commands.threadBindings({ threadIds: ids }))),
      ]).then(
        ([bots, pages]) => {
          if (!active || request !== sequence) return;
          const profiles = new Map(bots.map((bot) => [bot.id, bot]));
          const bindings = new Map<ThreadId, CanvasBotBinding[]>();
          for (const binding of pages.flat()) {
            if (binding.role !== "coordinator" && binding.role !== "worker") continue;
            const bot = profiles.get(binding.botId);
            if (
              !bot ||
              (binding.role === "coordinator" && (bot.paused || bot.archivedAt !== undefined))
            )
              continue;
            const rows = bindings.get(binding.threadId) ?? [];
            if (!rows.some((row) => row.botId === binding.botId && row.role === binding.role))
              rows.push({ botId: binding.botId, name: bot.displayName, role: binding.role });
            bindings.set(binding.threadId, rows);
          }
          setLoaded({ key, bindings, failed: false });
        },
        () => {
          if (active && request === sequence) setLoaded({ key, bindings: new Map(), failed: true });
        },
      );
    };
    const unsubscribe = commands.watch(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [commands, enabled, key]);
  return enabled && loaded?.key === key ? loaded : null;
}
