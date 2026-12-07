import { BotId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { groupAttentionRequests } from "./botAttentionRequests";

it("includes unbound native requests in All and narrows by bot without duplicates", () => {
  const bound = ThreadId.make("bound");
  const ordinary = ThreadId.make("ordinary");
  const bot = { id: BotId.make("bot"), displayName: "Bot" };
  const bindings = [
    { threadId: bound, botId: bot.id },
    { threadId: bound, botId: bot.id },
  ];
  expect([...groupAttentionRequests([bound, ordinary, ordinary], bindings, [bot], "all")]).toEqual([
    [bound, [bot]],
    [ordinary, []],
  ]);
  expect([...groupAttentionRequests([bound, ordinary], bindings, [bot], bot.id)]).toEqual([
    [bound, [bot]],
  ]);
  expect([...groupAttentionRequests([ordinary], bindings, [bot], bot.id)]).toEqual([]);
});
