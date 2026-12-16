import { createFileRoute } from "@tanstack/react-router";
import { BotsPage } from "../components/bots/BotsPage";

const sections = [
  "directory",
  "attention",
  "rooms",
  "create",
  "home",
  "items",
  "settings",
  "schedules",
] as const;

type BotSearch = {
  env?: string | undefined;
  section?: (typeof sections)[number] | undefined;
  bot?: string | undefined;
  room?: string | undefined;
  root?: string | undefined;
  work?: string | undefined;
};

function target(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export const Route = createFileRoute("/_chat/bots")({
  validateSearch: (raw: Record<string, unknown>): BotSearch => {
    const env = target(raw.env);
    if (!env) return {};
    const section = sections.find((section) => section === raw.section);
    if (section === "rooms") {
      const room = target(raw.room);
      return { env, section, ...(room ? { room, root: target(raw.root) } : {}) };
    }
    if (
      section === "items" ||
      section === "home" ||
      section === "settings" ||
      section === "schedules"
    ) {
      const bot = target(raw.bot);
      return bot
        ? { env, section, bot, ...(section === "items" ? { work: target(raw.work) } : {}) }
        : { env };
    }
    return { env, section };
  },
  component: BotsPage,
});
