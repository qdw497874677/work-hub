import { BotId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { matchComposerBotItems } from "./composerBotMentions";

it("finds stable handles by handle or display name, including after a rename", () => {
  const bot = { id: BotId.make("bot-1"), handle: "builder", displayName: "Build Expert" };
  expect(matchComposerBotItems([bot], "EXPERT")).toEqual([
    {
      id: "bot:bot-1",
      type: "bot",
      handle: "builder",
      label: "@builder",
      description: "Build Expert",
    },
  ]);
  expect(matchComposerBotItems([{ ...bot, displayName: "Engineer" }], "build")[0]?.label).toBe(
    "@builder",
  );
  expect(matchComposerBotItems([bot], "missing")).toEqual([]);
});
