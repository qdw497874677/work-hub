import type {
  BotAttentionSnapshot,
  BotId,
  BotProfile,
  ModelSelection,
  ServerProvider,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";

import { resolveEffectiveDefaultModelSelection } from "../../modelSelection";
import {
  resolveProjectDefaultProviderModelSelection,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { scheduledTaskDefaultModel } from "../settings/scheduledTasksSettings.logic";

export const BOT_AVATAR_PRESETS = ["✦", "🤖", "⚡", "🧭", "🛠", "🔍", "📝", "🧪"] as const;

const BOT_TINTS = [
  "border-sky-500/20 bg-sky-500/10 text-sky-600 dark:text-sky-400",
  "border-emerald-500/20 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  "border-violet-500/20 bg-violet-500/10 text-violet-600 dark:text-violet-400",
  "border-amber-500/20 bg-amber-500/10 text-amber-600 dark:text-amber-400",
  "border-rose-500/20 bg-rose-500/10 text-rose-600 dark:text-rose-400",
  "border-teal-500/20 bg-teal-500/10 text-teal-600 dark:text-teal-400",
] as const;

export function botTintClassName(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return BOT_TINTS[hash % BOT_TINTS.length] ?? BOT_TINTS[0];
}

export function botAvatarGlyph(bot: Pick<BotProfile, "avatar" | "displayName" | "handle">): string {
  const explicit = bot.avatar.trim();
  if (explicit.length > 0) return explicit;
  const label = bot.displayName.trim() || bot.handle.trim();
  const first = Array.from(label)[0];
  return first ? first.toUpperCase() : "✦";
}

export function suggestBotHandle(
  displayName: string,
  existingHandles: readonly string[] = [],
): string {
  if (!displayName.trim()) return "";
  const normalized = displayName
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
  const trimmed = normalized.replace(/^[^a-z]+/, "").slice(0, 32);
  const base = trimmed.length >= 2 ? trimmed : "bot";
  const taken = new Set(["everyone", ...existingHandles.map((handle) => handle.toLowerCase())]);
  if (!taken.has(base)) return base;
  let suffix = 2;
  while (taken.has(`${base.slice(0, 32 - String(suffix).length - 1)}-${suffix}`)) suffix += 1;
  return `${base.slice(0, 32 - String(suffix).length - 1)}-${suffix}`;
}

export function resolveBotModelSelection(input: {
  readonly settings: UnifiedSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly current: ModelSelection | null;
}): ModelSelection | null {
  if (input.current) return input.current;
  const scheduledDefault = scheduledTaskDefaultModel(input.settings, null, input.entries);
  if (scheduledDefault) {
    return resolveEffectiveDefaultModelSelection(input.settings, input.providers, scheduledDefault);
  }
  const projectDefault = resolveProjectDefaultProviderModelSelection(
    input.providers,
    input.settings,
    null,
  );
  if (projectDefault) {
    return resolveEffectiveDefaultModelSelection(input.settings, input.providers, projectDefault);
  }
  const firstEnabled = input.entries.find(
    (entry) => entry.enabled && entry.models.some((model) => !model.isLegacy),
  );
  const firstModel =
    firstEnabled?.models.find((model) => model.isDefault && !model.isLegacy) ??
    firstEnabled?.models.find((model) => !model.isLegacy);
  if (firstEnabled && firstModel) {
    return resolveEffectiveDefaultModelSelection(input.settings, input.providers, {
      instanceId: firstEnabled.instanceId,
      model: firstModel.slug,
    });
  }
  return null;
}

export function botDirectoryAttentionCounts(
  attention: BotAttentionSnapshot | null,
  pendingBindings: ReadonlyArray<{ readonly botId: BotId }>,
): ReadonlyMap<BotId, number> {
  const counts = new Map<BotId, number>();
  const bump = (botId: BotId | null) => {
    if (!botId) return;
    counts.set(botId, (counts.get(botId) ?? 0) + 1);
  };
  for (const binding of pendingBindings) bump(binding.botId);
  if (attention) {
    for (const item of attention.waitingItems) bump(item.botId);
    for (const failure of attention.failures) bump(failure.botId);
    for (const review of attention.reviews ?? []) bump(review.botId);
    for (const inspection of attention.inspections ?? []) bump(inspection.botId);
    for (const review of attention.scheduleReviews ?? []) bump(review.botId);
    for (const batch of attention.tidy ?? []) bump(batch.botId);
    for (const offer of attention.offers ?? []) if ("botId" in offer) bump(offer.botId);
  }
  return counts;
}

export interface RoomMentionQuery {
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

export function findRoomMentionQuery(value: string, cursor: number): RoomMentionQuery | null {
  if (cursor < 0 || cursor > value.length) return null;
  const before = value.slice(0, cursor);
  const match = /(?:^|\s)@([a-z0-9_-]{0,32})$/i.exec(before);
  if (!match) return null;
  const atIndex = before.lastIndexOf("@");
  if (atIndex < 0) return null;
  return {
    start: atIndex,
    end: cursor,
    query: (match[1] ?? "").toLowerCase(),
  };
}

export function insertRoomMention(
  value: string,
  range: RoomMentionQuery,
  handle: string,
): { readonly nextText: string; readonly nextCursor: number } {
  const mention = `@${handle} `;
  const nextText = `${value.slice(0, range.start)}${mention}${value.slice(range.end)}`;
  return { nextText, nextCursor: range.start + mention.length };
}
