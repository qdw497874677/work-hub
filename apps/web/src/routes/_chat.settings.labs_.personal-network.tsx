import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_chat/settings/labs_/personal-network")({
  beforeLoad: () => {
    throw redirect({ to: "/settings/connections", hash: "personal-cluster" });
  },
});
