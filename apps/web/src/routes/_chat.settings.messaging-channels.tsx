import { createFileRoute } from "@tanstack/react-router";
import { MessagingChannelsSettings } from "../components/bots/BotMessagingPanel";

export const Route = createFileRoute("/_chat/settings/messaging-channels")({
  component: MessagingChannelsSettings,
});
