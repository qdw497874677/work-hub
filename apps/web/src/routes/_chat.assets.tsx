import { createFileRoute } from "@tanstack/react-router";
import { AssetsPage } from "../components/assets/AssetsPage";

export const Route = createFileRoute("/_chat/assets")({
  validateSearch: (raw: Record<string, unknown>) => ({
    env: typeof raw.env === "string" && raw.env.trim() ? raw.env : undefined,
    project: typeof raw.project === "string" && raw.project.trim() ? raw.project : undefined,
  }),
  component: AssetsPage,
});
