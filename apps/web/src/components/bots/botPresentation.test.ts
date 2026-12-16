import { BotId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  botAvatarGlyph,
  botDirectoryAttentionCounts,
  findRoomMentionQuery,
  insertRoomMention,
  suggestBotHandle,
} from "./botPresentation";

describe("botPresentation", () => {
  it("suggests valid handles while stripping leading non-ascii or punctuation", () => {
    expect(suggestBotHandle("测试bot")).toBe("bot");
    expect(suggestBotHandle("Code Reviewer")).toBe("code-reviewer");
    expect(suggestBotHandle("123_helper")).toBe("helper");
    expect(suggestBotHandle("测试")).toBe("bot");
    expect(suggestBotHandle("测试", ["bot", "bot-2"])).toBe("bot-3");
    expect(suggestBotHandle("everyone")).toBe("everyone-2");
  });

  it("uses explicit avatar or display initial as glyph", () => {
    expect(botAvatarGlyph({ avatar: "🤖", displayName: "Ops", handle: "ops" })).toBe("🤖");
    expect(botAvatarGlyph({ avatar: "", displayName: "Ops", handle: "ops" })).toBe("O");
    expect(botAvatarGlyph({ avatar: " ", displayName: "", handle: "ops" })).toBe("O");
  });

  it("counts per-bot attention across waiting items, failures, and pending bindings", () => {
    const botA = BotId.make("bot-a");
    const botB = BotId.make("bot-b");
    const counts = botDirectoryAttentionCounts(
      {
        waitingItems: [
          {
            id: "w1" as never,
            botId: botA,
            title: "t",
            waitingReason: null,
          },
        ],
        failures: [
          {
            kind: "action",
            id: "r1",
            botId: botA,
            sourceThreadId: "t1" as never,
            runId: "run1" as never,
            detail: "err",
          },
          {
            kind: "action",
            id: "r2",
            botId: null,
            sourceThreadId: "t2" as never,
            runId: "run2" as never,
            detail: "err",
          },
        ],
        pausedRoots: [],
        rootParticipants: [],
        reviews: [{ workId: "review" as never, botId: botA, title: "Review" }],
        inspections: [
          {
            workId: "inspect" as never,
            botId: botB,
            projectId: "project" as never,
            title: "Inspect",
            reason: "idle",
            evidence: "evidence",
          },
        ],
      },
      [{ botId: botB }],
    );
    expect(counts.get(botA)).toBe(3);
    expect(counts.get(botB)).toBe(2);
  });

  it("matches and inserts @handle mentions in room composer text", () => {
    const range = findRoomMentionQuery("please check @al", 16);
    expect(range).toEqual({ start: 13, end: 16, query: "al" });
    expect(findRoomMentionQuery("email@domain.com", 16)).toBeNull();
    expect(insertRoomMention("please check @al now", range!, "alice")).toEqual({
      nextText: "please check @alice  now",
      nextCursor: 20,
    });
  });
});
