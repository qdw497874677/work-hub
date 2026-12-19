import { createFileRoute } from "@tanstack/react-router";
import { BotsPage } from "../components/bots/BotsPage";

const sections = [
  "directory",
  "attention",
  "rooms",
  "create",
  "home",
  "items",
  "memory",
  "settings",
  "schedules",
] as const;

const settingsPanels = [
  "profile",
  "soul",
  "workers",
  "access",
  "template",
  "status",
  "messaging",
] as const;
const memoryTabs = ["settings", "memory", "pending", "history", "run"] as const;

type BotSearch = {
  env?: string | undefined;
  section?: (typeof sections)[number] | undefined;
  bot?: string | undefined;
  room?: string | undefined;
  root?: string | undefined;
  work?: string | undefined;
  layer?: string | undefined;
  panel?: (typeof settingsPanels)[number] | undefined;
  tab?: (typeof memoryTabs)[number] | undefined;
};

function target(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export const Route = createFileRoute("/_chat/bots")({
  validateSearch: (raw: Record<string, unknown>): BotSearch => {
    const env = target(raw.env);
    if (!env) return {};
    const section = sections.find((section) => section === raw.section);
    if (section === "attention") {
      const bot = target(raw.bot);
      return { env, section, ...(bot && bot !== "all" ? { bot } : {}) };
    }
    if (section === "rooms") {
      const room = target(raw.room);
      return { env, section, ...(room ? { room, root: target(raw.root) } : {}) };
    }
    if (
      section === "items" ||
      section === "home" ||
      section === "memory" ||
      section === "settings" ||
      section === "schedules"
    ) {
      const bot = target(raw.bot);
      if (!bot) return { env };
      if (section === "settings") {
        const panel = settingsPanels.find((name) => name === raw.panel);
        return { env, section, bot, panel };
      }
      if (section === "home" || section === "memory") {
        // Preserve bookmarks for the file picker that used to live on Overview.
        const layer = target(raw.layer);
        if (layer === "soul") return { env, section: "settings", bot, panel: "soul" };
        if (
          layer === "bot" ||
          layer === "personal" ||
          (layer?.startsWith("project:") && layer.slice("project:".length).trim())
        ) {
          return { env, section: "memory", bot, layer };
        }
        if (section === "memory") {
          return { env, section, bot, tab: memoryTabs.find((name) => name === raw.tab) };
        }
      }
      return { env, section, bot, ...(section === "items" ? { work: target(raw.work) } : {}) };
    }
    return { env, section };
  },
  component: BotsPage,
});
