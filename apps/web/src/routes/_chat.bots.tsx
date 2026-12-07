import { createFileRoute } from "@tanstack/react-router";
import { BotsPage } from "../components/bots/BotsPage";

export const Route = createFileRoute("/_chat/bots")({
  validateSearch: (raw: Record<string, unknown>) => ({
    env: typeof raw.env === "string" && raw.env.trim() ? raw.env : undefined,
  }),
  component: BotsPage,
});
