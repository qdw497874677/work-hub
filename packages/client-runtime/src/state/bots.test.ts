import { CommandId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { createBotCommandIdCache, requiresBotScheduleEditor } from "./bots.ts";

describe("bot commands", () => {
  it("retains an id per intent until acknowledgement, isolating actions and hosts", () => {
    let next = 0;
    const cache = createBotCommandIdCache(() => CommandId.make(`command-${++next}`));
    const first = cache.forInput("post", { environmentId: "one", text: "hi" });
    expect(cache.forInput("post", { text: "hi", environmentId: "one" })).toBe(first);
    expect(cache.forInput("post", { text: "hi", environmentId: "one", commandId: "old" })).toBe(
      first,
    );
    expect(cache.forInput("post", { environmentId: "two", text: "hi" })).not.toBe(first);
    expect(cache.forInput("stop", { environmentId: "one", text: "hi" })).not.toBe(first);
    expect(cache.forInput("post", { environmentId: "one", text: "hi" })).toBe(first);
    const otherIntent = { environmentId: "one", text: "other" };
    const second = cache.forInput("post", otherIntent);
    cache.clear("post", second);
    expect(cache.forInput("post", { environmentId: "one", text: "hi" })).toBe(first);
    const third = cache.forInput("post", otherIntent);
    expect(third).not.toBe(second);
    cache.clear("post", second);
    expect(cache.forInput("post", otherIntent)).toBe(third);
    cache.clear("post", first);
    expect(cache.forInput("post", { environmentId: "one", text: "hi" })).not.toBe(first);
  });

  it("protects bot-specific schedules, including skip, from the generic editor", () => {
    expect(requiresBotScheduleEditor(null)).toBe(false);
    expect(requiresBotScheduleEditor({ schedule: { type: "work_accepted" } } as never)).toBe(true);
    expect(
      requiresBotScheduleEditor({
        schedule: { type: "interval" },
        botSchedule: { missedRunPolicy: "skip" },
      } as never),
    ).toBe(true);
    expect(
      requiresBotScheduleEditor({
        schedule: { type: "interval" },
        botSchedule: { action: "propose_memory" },
      } as never),
    ).toBe(true);
    expect(
      requiresBotScheduleEditor({ schedule: { type: "interval" }, botSchedule: {} } as never),
    ).toBe(false);
  });
});
