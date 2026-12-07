import { describe, expect, it } from "vite-plus/test";

import { isRoomNoReply, resolveRoomMentions } from "./RoomMentions.ts";

const members = [
  { botId: "a", handle: "alice", displayName: "Alice Helper" },
  { botId: "b", handle: "bob", displayName: "Bob Builder" },
  { botId: "c", handle: "charlie", displayName: "Bob Builder" },
];

describe("room mention routing", () => {
  it("uses defaults only in the absence of explicit mentions", () => {
    expect(
      resolveRoomMentions({ text: "hello", members, defaultReply: { mode: "everyone" } }),
    ).toEqual({ recipientBotIds: ["a", "b", "c"], unresolvedMentions: [] });
    expect(
      resolveRoomMentions({
        text: "hello",
        members,
        defaultReply: { mode: "designated", botId: "b" },
      }).recipientBotIds,
    ).toEqual(["b"]);
    expect(
      resolveRoomMentions({
        text: "hello",
        members,
        defaultReply: { mode: "designated", botId: "missing" },
      }).recipientBotIds,
    ).toEqual([]);
    expect(
      resolveRoomMentions({ text: "hello", members, defaultReply: { mode: "mention-only" } })
        .recipientBotIds,
    ).toEqual([]);
    expect(
      resolveRoomMentions({ text: "@missing", members, defaultReply: { mode: "everyone" } }),
    ).toEqual({ recipientBotIds: [], unresolvedMentions: ["@missing"] });
  });

  it("resolves explicit handles and unique display names, reporting ambiguous or missing names", () => {
    expect(
      resolveRoomMentions({
        text: "@BOB @Alice Helper @bob @Bob Builder @missing",
        members,
        defaultReply: { mode: "everyone" },
      }),
    ).toEqual({ recipientBotIds: ["b", "a"], unresolvedMentions: ["@Bob Builder", "@missing"] });
    expect(
      resolveRoomMentions({
        text: "@everyone @alice",
        members,
        defaultReply: { mode: "mention-only" },
      }).recipientBotIds,
    ).toEqual(["a", "b", "c"]);
    expect(
      resolveRoomMentions({ text: "@alice.", members, defaultReply: { mode: "mention-only" } })
        .recipientBotIds,
    ).toEqual(["a"]);
    expect(
      resolveRoomMentions({
        text: "@bob",
        members: [...members, { botId: "d", handle: "dan", displayName: "bob" }],
        defaultReply: { mode: "mention-only" },
      }).recipientBotIds,
    ).toEqual(["b"]);
  });

  it("allows only explicit bot handoffs, never self-wakes or broadcasts", () => {
    expect(
      resolveRoomMentions({
        text: "hello",
        members,
        senderBotId: "a",
        defaultReply: { mode: "everyone" },
      }).recipientBotIds,
    ).toEqual([]);
    expect(
      resolveRoomMentions({
        text: "@everyone @alice @bob",
        members,
        senderBotId: "a",
        defaultReply: { mode: "everyone" },
      }).recipientBotIds,
    ).toEqual(["b"]);
  });

  it("reports explicit unavailable members without waking them through broadcast or defaults", () => {
    const availability = members.map((member) => ({ ...member, available: member.botId !== "b" }));
    expect(
      resolveRoomMentions({
        text: "@Bob Builder @bob @alice `@bob`",
        members: availability,
        defaultReply: { mode: "everyone" },
      }),
    ).toEqual({ recipientBotIds: ["a"], unresolvedMentions: ["@Bob Builder", "@bob"] });
    expect(
      resolveRoomMentions({
        text: "@everyone",
        members: availability,
        defaultReply: { mode: "mention-only" },
      }).recipientBotIds,
    ).toEqual(["a", "c"]);
    expect(
      resolveRoomMentions({
        text: "hello",
        members: availability,
        defaultReply: { mode: "everyone" },
      }).recipientBotIds,
    ).toEqual(["a", "c"]);
    expect(
      resolveRoomMentions({
        text: "hello",
        members: availability,
        defaultReply: { mode: "designated", botId: "b" },
      }).recipientBotIds,
    ).toEqual([]);
    expect(
      resolveRoomMentions({
        text: "@bob @alice",
        members: availability,
        senderBotId: "a",
        defaultReply: { mode: "everyone" },
      }),
    ).toEqual({ recipientBotIds: [], unresolvedMentions: ["@bob"] });
  });

  it("ignores mentions in code, quotations, URLs, email addresses and paths", () => {
    const text = [
      "`@alice` and \"@bob\" and '@charlie' and “@alice”",
      "> @bob",
      "```ts",
      "@alice",
      "```",
      "~~~",
      "@bob",
      "~~~",
      "https://example.com/@alice alice@example.com src/@bob /tmp/@charlie @/tmp/file @bob/file",
      "@charlie",
    ].join("\n");
    expect(resolveRoomMentions({ text, members, defaultReply: { mode: "everyone" } })).toEqual({
      recipientBotIds: ["c"],
      unresolvedMentions: [],
    });
    expect(
      resolveRoomMentions({
        text: "`@alice`",
        members,
        defaultReply: { mode: "designated", botId: "b" },
      }).recipientBotIds,
    ).toEqual(["b"]);
    expect(
      resolveRoomMentions({
        text: "```\n@alice\n~~~\n@bob\n```\n@charlie",
        members,
        defaultReply: { mode: "mention-only" },
      }).recipientBotIds,
    ).toEqual(["c"]);
  });

  it("recognizes only the complete, case-sensitive no-reply marker", () => {
    expect(isRoomNoReply(" \nNO_REPLY\t")).toBe(true);
    for (const text of ["no_reply", "NO_REPLY please", "`NO_REPLY`", ""]) {
      expect(isRoomNoReply(text)).toBe(false);
    }
  });
});
