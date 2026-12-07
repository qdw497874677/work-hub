import { createFileRoute } from "@tanstack/react-router";

// The _chat layout owns ChatView so draft promotion keeps it mounted.
export const Route = createFileRoute("/_chat/$environmentId/$threadId")({
  validateSearch: (search): { view?: "relations" } =>
    search.view === "relations" ? { view: "relations" } : {},
  component: () => null,
});
