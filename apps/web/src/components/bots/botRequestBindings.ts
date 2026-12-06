import type { BotId, ThreadId } from "@t3tools/contracts";

export async function loadBotRequestBindings(
  ids: readonly ThreadId[],
  fetchBatch: (input: {
    threadIds: readonly ThreadId[];
  }) => Promise<readonly { botId: BotId; threadId: ThreadId }[]>,
) {
  const uniqueIds = [...new Set(ids)];
  const batches = [];
  for (let offset = 0; offset < uniqueIds.length; offset += 200) {
    batches.push(fetchBatch({ threadIds: uniqueIds.slice(offset, offset + 200) }));
  }
  return (await Promise.all(batches)).flat();
}
