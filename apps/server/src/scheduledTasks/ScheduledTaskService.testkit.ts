import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as BotSchedule from "../bots/BotSchedule.ts";

// Fixtures using this layer contain no Bot projects or conversations.
export const noBotTargets = Layer.succeed(BotSchedule.BotsForSchedule, {
  ...BotSchedule.BotsForSchedule.defaultValue(),
  classifyTarget: () => Effect.succeed(false),
});
