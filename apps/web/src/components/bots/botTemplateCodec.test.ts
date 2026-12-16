import { describe, expect, it } from "vite-plus/test";
import { BOT_TEMPLATE_MAX_BYTES, parseBotTemplate } from "./botTemplateCodec";

describe("portable bot templates", () => {
  it("only imports whitelisted fields, even when untrusted input has private data", () => {
    expect(
      parseBotTemplate(
        JSON.stringify({
          version: 1,
          displayName: "  Helper  ",
          avatar: "🤖",
          purpose: " Review ",
          id: "private-id",
          model: "secret-model",
          memory: "secret",
        }),
      ),
    ).toEqual({ version: 1, displayName: "Helper", avatar: "🤖", purpose: "Review" });
  });
  it("rejects malformed, unsupported, missing and oversized input", () => {
    for (const input of [
      "{",
      "null",
      JSON.stringify({ version: 2, displayName: "Bot", avatar: "", purpose: "" }),
      JSON.stringify({ version: 1, displayName: "", avatar: "", purpose: "" }),
      JSON.stringify({ version: 1, displayName: "Bot", avatar: "", purpose: "x".repeat(4001) }),
      " ".repeat(BOT_TEMPLATE_MAX_BYTES + 1),
    ]) {
      expect(parseBotTemplate(input)).toBeNull();
    }
  });
});
