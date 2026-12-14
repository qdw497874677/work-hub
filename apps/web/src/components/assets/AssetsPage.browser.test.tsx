import { createMemoryHistory } from "@tanstack/react-router";
import { WS_METHODS, type AssetLibraryChange } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import appCss from "../../index.css?inline";
import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import "./AssetsPage";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

it("preserves the selected project's identity, inherited state and revision when switching a tool", async () => {
  await page.viewport(1440, 900);
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const library = {
    revision: 8,
    favorites: ["skill:review"],
    groups: [{ name: "Development", items: ["skill:review", "mcp:docs"] }],
    bindings: [{ projectId: PROJECT_ID, groups: ["Development"] }],
  };
  using _env = installFakeEnvironment([threadWithHistory("working", 1)], {
    settings: {
      mcpServers: {
        docs: { transport: { type: "stdio", command: "docs-mcp" } },
        design: { transport: { type: "http", url: "https://example.org/mcp" } },
      },
      assetLibrary: library,
      projectSettingsOverrides: { [PROJECT_ID]: { disabledSkills: { review: true } } },
    },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const skill = {
    name: "review",
    source: "directory",
    description: "Review a change before release.",
    version: "b7fd01bd".repeat(8),
    files: ["SKILL.md", "guides/checks.md"],
    installed: true,
  };
  using _packages = answerRpc(WS_METHODS.toolsListPackages, () => Effect.succeed([skill]));
  using _agents = answerRpc(WS_METHODS.toolsAgentMcpServers, () => Effect.succeed({ servers: [] }));
  using _gateway = answerRpc(WS_METHODS.mcpGatewayServers, () =>
    Effect.succeed({
      enabled: true,
      servers: [
        { name: "docs", summary: "docs-mcp", unavailable: "runs-locally", signIn: "no-sign-in" },
        { name: "design", summary: "https://example.org/mcp", signIn: "signed-out" },
      ],
    }),
  );
  const change = vi.fn((_input: AssetLibraryChange) => Effect.succeed(library));
  using _changes = answerRpc(WS_METHODS.toolsUpdateLibrary, change);
  using _install = answerRpc(WS_METHODS.toolsManagePackage, () =>
    Effect.succeed({ skill, readme: "Review a change before release." }),
  );
  const router = getRouter(createMemoryHistory({ initialEntries: ["/assets"] }));
  await router.load();
  await using _app = await render(
    <div className="h-screen">
      <AppRoot router={router} />
    </div>,
    { router: false },
  );
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await expect.element(page.getByText("review", { exact: true }).first()).toBeVisible();
  await userEvent.click(button("Groups"));
  await expect.element(page.getByText("Development").first()).toBeVisible();
  await userEvent.click(button("Project"));
  const toggle = page.getByRole("switch", { name: "Enable review in project" });
  await expect.element(toggle).toHaveAttribute("aria-checked", "false");
  await userEvent.click(toggle);
  await expect
    .poll(() => change.mock.calls[0]?.[0])
    .toEqual({
      revision: 8,
      action: {
        type: "switch",
        projectId: PROJECT_ID,
        key: "skill:review",
        expected: false,
        enabled: true,
      },
    });
  await page.viewport(390, 810);
  await expect
    .element(page.getByRole("combobox", { name: "Select project" }))
    .toHaveTextContent("render");
  await userEvent.click(button("Add asset"));
  await userEvent.click(button("Import MCP JSON"));
  const json = page.getByRole("textbox", { name: /Paste an mcpServers/ });
  await userEvent.fill(json, "{");
  await userEvent.click(button("Review server configuration"));
  await expect.element(page.getByText("Invalid MCP configuration.")).toBeVisible();
  await userEvent.fill(
    json,
    JSON.stringify({ mcpServers: { example: { url: "https://example.org/mcp" } } }),
  );
  await userEvent.click(button("Review server configuration"));
  await userEvent.click(button("example"));
  await expect.element(page.getByRole("textbox", { name: "Name" })).toHaveValue("example");
  await userEvent.click(button("Cancel"));
  await userEvent.click(button("Add asset"));
  await userEvent.click(button("Import a Skill"));
  await userEvent.fill(
    page.getByRole("textbox", { name: "Directory path on the environment" }),
    "/fixture",
  );
  await userEvent.click(button("Preview package"));
  await expect.element(button("Confirm installation")).toBeVisible();
});
