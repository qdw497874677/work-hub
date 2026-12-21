import type { McpServerConfig } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { configOf, draftOf, draftProblem } from "./mcpServerForm.logic";
import { mcpTransferTemplate, parseMcpImport } from "../assets/mcpImport";

const saved: McpServerConfig = {
  enabled: false,
  transport: {
    type: "http",
    url: "https://tracker.example/mcp",
    headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
    oauth: { clientId: "t3" },
  },
};

describe("MCP server form", () => {
  it("keeps a saved secret, moves it on a rename, and keeps what the form doesn't edit", () => {
    const draft = draftOf("tracker", saved.transport);
    expect(configOf(draft, saved)).toEqual(saved);

    const renamed = {
      ...draft,
      variables: draft.variables.map((variable) => ({ ...variable, name: "X-Api-Key" })),
    };
    expect(configOf(renamed, saved).transport).toMatchObject({
      headers: [
        {
          name: "X-Api-Key",
          valueRedacted: true,
          storedAs: { server: "tracker", variable: "Authorization" },
        },
      ],
    });
  });

  it("keeps arguments exactly unless they're edited", () => {
    const args = ["--label", "", "two\nlines"];
    const draft = draftOf("notes", { type: "stdio", command: "notes-mcp", args, env: [] });
    expect(configOf(draft).transport).toMatchObject({ args });
    expect(configOf({ ...draft, args: "--label\nnew" }).transport).toMatchObject({
      args: ["--label", "new"],
    });
  });

  it("saves a registered OAuth client, keeping its saved secret", () => {
    const withClient: McpServerConfig = {
      enabled: true,
      transport: {
        type: "http",
        url: "https://gmailmcp.googleapis.com/mcp/v1",
        headers: [],
        oauth: {
          clientId: "1234.apps.googleusercontent.com",
          clientSecret: { value: "", sensitive: true, valueRedacted: true },
        },
      },
    };
    expect(configOf(draftOf("gmail", withClient.transport), withClient)).toEqual(withClient);
    const cleared = draftOf("gmail", withClient.transport);
    expect(
      configOf({ ...cleared, oauth: { ...cleared.oauth, manual: false } }).transport,
    ).not.toHaveProperty("oauth");
  });

  it("asks for a value an import left behind", () => {
    const draft = draftOf("tracker", {
      type: "http",
      url: "https://tracker.example/mcp",
      headers: [{ name: "Authorization", value: "", sensitive: true }],
    });
    expect(draftProblem(draft, new Set())).toMatchObject({ field: "variable", reason: "value" });
  });

  it("accepts a URL that comes from an environment variable", () => {
    const draft = draftOf("tracker", {
      type: "http",
      url: "${MCP_URL:-https://tracker.example/mcp}",
      headers: [],
    });
    expect(draftProblem(draft, new Set())).toBeUndefined();
    expect(
      draftProblem({ ...draft, url: "https://mcp.${MCP_DOMAIN}:${MCP_PORT}/mcp" }, new Set()),
    ).toBeUndefined();
    expect(
      draftProblem({ ...draft, url: "https://mcp.1${MCP_DOMAIN}:8${MCP_PORT}/mcp" }, new Set()),
    ).toBeUndefined();
    expect(
      draftProblem({ ...draft, url: "tracker.example/mcp?token=${MCP_TOKEN}" }, new Set()),
    ).toMatchObject({ field: "url", reason: "invalid" });
  });

  it("validates URLs in browsers without URL.canParse", () => {
    const canParse = vi.spyOn(URL, "canParse").mockImplementation(() => {
      throw new TypeError("URL.canParse is not a function");
    });
    try {
      const draft = draftOf("tracker", saved.transport);
      expect(draftProblem(draft, new Set())).toBeUndefined();
      expect(
        draftProblem(
          { ...draft, oauth: { ...draft.oauth, manual: true, issuer: "ftp://issuer.example" } },
          new Set(),
        ),
      ).toMatchObject({ field: "issuer", reason: "invalid" });
    } finally {
      canParse.mockRestore();
    }
  });
});

describe("MCP transfer template", () => {
  it("only carries variable names and requires local addresses and credentials", () => {
    const http = mcpTransferTemplate("remote", {
      enabled: false,
      transport: {
        type: "http",
        url: "https://private.example/mcp?token=secret",
        headers: [
          { name: "Authorization", value: "Bearer ${REMOTE_TOKEN}", sensitive: false },
          {
            name: "X-Key",
            value: "secret",
            sensitive: true,
            valueRedacted: true,
            storedAs: { server: "old", variable: "key" },
          },
        ],
        oauth: { clientId: "private-client", clientSecret: { value: "secret", sensitive: true } },
      },
    });
    expect(http).toEqual({
      name: "remote",
      transport: {
        type: "http",
        url: "",
        headers: [
          { name: "Authorization", value: "", sensitive: true },
          { name: "X-Key", value: "", sensitive: true },
        ],
      },
      valuesToEnter: ["Authorization header", "X-Key header"],
      sources: [],
      dropped: [],
    });
    const httpDraft = draftOf(http.name, http.transport);
    expect(draftProblem(httpDraft, new Set())).toMatchObject({ field: "url", reason: "missing" });
    expect(
      draftProblem({ ...httpDraft, url: "https://local.example/mcp" }, new Set()),
    ).toMatchObject({ field: "variable", reason: "value" });
    expect(
      draftProblem(
        {
          ...httpDraft,
          url: "https://local.example/mcp",
          variables: httpDraft.variables.map((variable) => ({
            ...variable,
            value: "local-secret",
          })),
        },
        new Set(),
      ),
    ).toBeUndefined();

    const stdio = mcpTransferTemplate("local", {
      enabled: true,
      transport: {
        type: "stdio",
        command: "/private/bin/server",
        args: ["--token", "secret"],
        env: [
          {
            name: "TOKEN",
            value: "${REMOTE_TOKEN}",
            sensitive: false,
            storedAs: { server: "old", variable: "token" },
          },
        ],
      },
    });
    expect(stdio).toEqual({
      name: "local",
      transport: {
        type: "stdio",
        command: "",
        args: [],
        env: [{ name: "TOKEN", value: "", sensitive: true }],
      },
      valuesToEnter: ["TOKEN"],
      sources: [],
      dropped: [],
    });
    const stdioDraft = draftOf(stdio.name, stdio.transport);
    expect(draftProblem(stdioDraft, new Set())).toMatchObject({
      field: "command",
      reason: "missing",
    });
    expect(draftProblem({ ...stdioDraft, command: "local-server" }, new Set())).toMatchObject({
      field: "variable",
      reason: "value",
    });
    expect(
      draftProblem(
        {
          ...stdioDraft,
          command: "local-server",
          variables: stdioDraft.variables.map((variable) => ({
            ...variable,
            value: "local-secret",
          })),
        },
        new Set(),
      ),
    ).toBeUndefined();
  });
});

describe("pasted MCP import", () => {
  it("prepares configs for review without carrying written variable secrets or sources", () => {
    const servers = parseMcpImport(
      JSON.stringify({
        mcpServers: {
          remote: {
            url: "https://example.com/mcp",
            headers: {
              Authorization: "Bearer literal-secret",
              "X-Env": "Bearer ${TOKEN}",
              "X-Fallback": "${TOKEN:-secret}",
              "X-Newline": "${TOKEN}\n",
            },
            timeout: 5,
          },
          local: {
            command: "mcp-server",
            args: ["--key", "argument-for-review"],
            env: { TOKEN: "literal-secret", PASS: "${env:PASS}" },
          },
        },
      }),
    );
    expect(servers).toEqual([
      {
        name: "remote",
        transport: {
          type: "http",
          url: "https://example.com/mcp",
          headers: [
            { name: "Authorization", value: "", sensitive: true },
            { name: "X-Env", value: "Bearer ${TOKEN}", sensitive: false },
            { name: "X-Fallback", value: "", sensitive: true },
            { name: "X-Newline", value: "", sensitive: true },
          ],
        },
        valuesToEnter: ["Authorization header", "X-Fallback header", "X-Newline header"],
        dropped: ["timeout"],
        sources: [],
      },
      {
        name: "local",
        transport: {
          type: "stdio",
          command: "mcp-server",
          args: ["--key", "argument-for-review"],
          env: [
            { name: "TOKEN", value: "", sensitive: true },
            { name: "PASS", value: "${env:PASS}", sensitive: false },
          ],
        },
        valuesToEnter: ["TOKEN"],
        dropped: [],
        sources: [],
      },
    ]);
    expect(JSON.stringify(servers)).not.toContain("literal-secret");
    expect(JSON.stringify(servers)).not.toContain("TOKEN:-secret");
  });

  it("rejects malformed or unsafe imports as a whole", () => {
    for (const json of [
      "not json",
      "{}",
      '{"mcpServers":[]}',
      '{"mcpServers":{}}',
      ...[
        { url: "https://user:password@example.com/mcp" },
        { url: "https://@example.com/mcp" },
        { url: "https:\\\\@example.com/mcp" },
        { url: "https://example.com/mcp?token=secret" },
        { url: "https://example.com/mcp?" },
        { url: "ftp://example.com" },
        { url: "not-a-url" },
        { command: "<redacted>" },
        { command: "node", args: ["<redacted>"] },
        { command: "node", args: [1] },
        { command: "node", env: { TOKEN: 1 } },
        { url: "https://example.com", headers: { Authorization: "a", authorization: "b" } },
        { command: "node", url: "https://example.com" },
      ].map((server) =>
        JSON.stringify({ mcpServers: { valid: { command: "node" }, invalid: server } }),
      ),
      JSON.stringify({
        mcpServers: Object.fromEntries(
          Array.from({ length: 101 }, (_, i) => [`s${i}`, { command: "node" }]),
        ),
      }),
      JSON.stringify({
        mcpServers: { one: { command: "node", args: Array.from({ length: 129 }, () => "x") } },
      }),
      " ".repeat(256 * 1024 + 1),
    ])
      expect(parseMcpImport(json)).toBeNull();
  });
});
