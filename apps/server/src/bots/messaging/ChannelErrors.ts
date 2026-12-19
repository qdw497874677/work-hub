import { BotError } from "@t3tools/contracts";

export const unavailable = () =>
  new BotError({ reason: "unavailable", detail: "Messaging channels are unavailable." });
export const stale = new BotError({
  reason: "conflict",
  detail: "Refresh the channel and try again.",
});
