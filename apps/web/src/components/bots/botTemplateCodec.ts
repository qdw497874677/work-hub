export type BotTemplate = {
  version: 1;
  displayName: string;
  avatar: string;
  purpose: string;
};

export const BOT_TEMPLATE_MAX_BYTES = 16384;
const STORAGE_KEY = "workhub:bot-templates:v1";

export function parseBotTemplate(text: string): BotTemplate | null {
  if (new TextEncoder().encode(text).length > BOT_TEMPLATE_MAX_BYTES) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = Object.fromEntries(Object.entries(value));
    if (
      record.version !== 1 ||
      typeof record.displayName !== "string" ||
      !record.displayName.trim() ||
      record.displayName.length > 80 ||
      typeof record.avatar !== "string" ||
      record.avatar.length > 64 ||
      typeof record.purpose !== "string" ||
      record.purpose.length > 4000
    )
      return null;
    return {
      version: 1,
      displayName: record.displayName.trim(),
      avatar: record.avatar.trim(),
      purpose: record.purpose.trim(),
    };
  } catch {
    return null;
  }
}

export function readBotTemplates(): BotTemplate[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw || raw.length > 500_000) return [];
    const values: unknown = JSON.parse(raw);
    if (!Array.isArray(values)) return [];
    return values.flatMap((value: unknown) => {
      const parsed = parseBotTemplate(JSON.stringify(value));
      return parsed ? [parsed] : [];
    });
  } catch {
    return [];
  }
}

export function writeBotTemplates(templates: readonly BotTemplate[]) {
  const serialized = JSON.stringify(templates);
  if (serialized.length > 500_000) throw new Error("Template storage limit exceeded");
  window.localStorage.setItem(STORAGE_KEY, serialized);
}
