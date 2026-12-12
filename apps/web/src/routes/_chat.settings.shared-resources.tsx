import { createFileRoute } from "@tanstack/react-router";
import { SharedResourcesSettings } from "../components/settings/SharedResourcesSettings";

export const Route = createFileRoute("/_chat/settings/shared-resources")({
  component: SharedResourcesSettings,
});
