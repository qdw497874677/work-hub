import { createFileRoute } from "@tanstack/react-router";
import { PersonalNetworkPage } from "../components/settings/PersonalNetworkSettings";

export const Route = createFileRoute("/_chat/settings/labs_/personal-network")({
  component: PersonalNetworkPage,
});
