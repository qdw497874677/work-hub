import type { BotProfile } from "@t3tools/contracts";

export function matchComposerBotItems(
  bots: readonly Pick<BotProfile, "id" | "handle" | "displayName">[],
  query: string,
) {
  const needle = query.trim().toLowerCase();
  return bots
    .filter((bot) => bot.handle.includes(needle) || bot.displayName.toLowerCase().includes(needle))
    .map((bot) => ({
      id: `bot:${bot.id}`,
      type: "bot" as const,
      handle: bot.handle,
      label: `@${bot.handle}`,
      description: bot.displayName,
    }));
}
