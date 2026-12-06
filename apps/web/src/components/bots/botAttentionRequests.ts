import type { BotId, BotProfile, ThreadId } from "@t3tools/contracts";

export function groupAttentionRequests<T extends Pick<BotProfile, "id" | "displayName">>(
  pendingIds: readonly ThreadId[],
  bindings: readonly { botId: BotId; threadId: ThreadId }[],
  bots: readonly T[],
  filter: string,
) {
  const pending = new Set(pendingIds);
  const groups = new Map<ThreadId, T[]>();
  for (const binding of bindings) {
    if (!pending.has(binding.threadId) || (filter !== "all" && binding.botId !== filter)) continue;
    const bot = bots.find((candidate) => candidate.id === binding.botId);
    if (!bot) continue;
    const group = groups.get(binding.threadId) ?? [];
    if (!group.some((candidate) => candidate.id === bot.id)) group.push(bot);
    groups.set(binding.threadId, group);
  }
  if (filter === "all") for (const id of pending) if (!groups.has(id)) groups.set(id, []);
  return groups;
}
