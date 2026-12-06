import { CommandId } from "@t3tools/contracts";
import { randomUUID } from "~/lib/utils";

export function createRetryableItemCommand() {
  let pending: { key: string; commandId: CommandId } | null = null;
  let running = false;

  return {
    invalidate() {
      pending = null;
    },
    async run<Input extends object, Output>(
      input: Input,
      send: (input: Input & { commandId: CommandId }) => Promise<Output>,
    ): Promise<Output> {
      if (running) throw new Error("Command already in progress");
      const key = JSON.stringify(input);
      if (!pending || pending.key !== key)
        pending = { key, commandId: CommandId.make(randomUUID()) };
      const attempt = pending;
      running = true;
      try {
        const result = await send({ ...input, commandId: attempt.commandId });
        if (pending === attempt) pending = null;
        return result;
      } finally {
        running = false;
      }
    },
  };
}
