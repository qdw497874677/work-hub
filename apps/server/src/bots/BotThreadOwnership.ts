import type { BotError, BotId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

type BotThreadBinding =
  | { readonly kind: "chat" | "room" | "worker"; readonly botId: BotId }
  | { readonly kind: "home-project"; readonly botId: null };

export interface BotThreadOwnershipShape {
  readonly lookup: (
    threadId: ThreadId | null,
    projectId?: ProjectId,
  ) => Effect.Effect<BotThreadBinding | null, BotError>;
  readonly admitOwnerMessage: <A, E, R>(
    threadId: ThreadId,
    effect: Effect.Effect<A, E, R>,
    accepted?: (result: A) => Effect.Effect<void>,
  ) => Effect.Effect<A, E | BotError, R>;
}

export class BotThreadOwnership extends Context.Reference<BotThreadOwnershipShape>(
  "work-hub/bots/BotThreadOwnership",
  {
    defaultValue: () => ({
      lookup: () => Effect.succeed(null),
      admitOwnerMessage: (_threadId, effect) => effect,
    }),
  },
) {}
