import { describe, expect, it } from "vite-plus/test";

import { deriveWsBaseUrl, environmentEndpointUrl, normalizeHttpBaseUrl } from "./endpoint.ts";

describe("advertised endpoint helpers", () => {
  it("preserves only a canonical member mount", () => {
    expect(
      environmentEndpointUrl(
        "https://a.test/api/personal-network/members/env%2Fone",
        "/.well-known/t3/environment",
      ),
    ).toBe("https://a.test/api/personal-network/members/env%2Fone/.well-known/t3/environment");
    expect(environmentEndpointUrl("https://a.test/unrelated/path", "/ws")).toBe(
      "https://a.test/ws",
    );
    expect(
      environmentEndpointUrl("https://a.test/api/personal-network/members/a/extra", "/ws"),
    ).toBe("https://a.test/ws");
  });
  it("normalizes HTTP and WebSocket base URLs", () => {
    expect(normalizeHttpBaseUrl("https://example.com/path?x=1#hash")).toBe("https://example.com/");
    expect(normalizeHttpBaseUrl("wss://example.com/socket")).toBe("https://example.com/");
    expect(deriveWsBaseUrl("https://example.com/api")).toBe("wss://example.com/");
    expect(deriveWsBaseUrl("http://127.0.0.1:3773")).toBe("ws://127.0.0.1:3773/");
  });
});
