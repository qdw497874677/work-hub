import { BotId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { loadBotRequestBindings } from "./botRequestBindings";

it("deduplicates native pending threads and respects the binding RPC batch limit", async () => {
  const ids = Array.from({ length: 401 }, (_, index) => ThreadId.make(`thread-${index}`));
  const botId = BotId.make("bot");
  const fetchBatch = vi.fn(async ({ threadIds }: { threadIds: readonly ThreadId[] }) =>
    threadIds.map((threadId) => ({ botId, threadId })),
  );
  const rows = await loadBotRequestBindings([...ids, ids[0]!], fetchBatch);
  expect(fetchBatch.mock.calls.map(([input]) => input.threadIds.length)).toEqual([200, 200, 1]);
  expect(rows.map((row) => row.threadId)).toEqual(ids);
  expect(await loadBotRequestBindings([], fetchBatch)).toEqual([]);
  expect(fetchBatch).toHaveBeenCalledTimes(3);
});
