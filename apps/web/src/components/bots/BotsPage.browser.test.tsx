import { createMemoryHistory } from "@tanstack/react-router";
import {
  WS_METHODS,
  type BotCreateInput,
  type BotOfferDecision,
  type BotWorkAcceptInput,
  type BotWorkLookupInput,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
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
// Compile both lazy routes before the timed interaction, including the thread opened by Create.
import "~/components/ChatView";
import "./BotsPage";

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

it("keeps navigation and delivery on the owning bot environment", async () => {
  await page.viewport(1440, 900);
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const main = threadWithHistory("planner", 1);
  const other = threadWithHistory("topic", 1);
  using _env = installFakeEnvironment([main, other], { settings: { botsEnabled: true } });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const createdAt = "2026-01-01T00:00:00.000Z";
  const bot = {
    id: "review",
    displayName: "Release helper",
    handle: "review",
    purpose: "Review changes",
    avatar: "",
    paused: false,
    homeThreadId: main.id,
    createdAt,
    modelSelection: main.modelSelection,
    runtimeMode: "approval-required",
  };
  const otherBot = { ...bot, id: "links", handle: "links", displayName: "Link checker" };
  const room = { id: "news", name: "Release planning", groupId: "product" };
  const group = {
    id: "product",
    name: "Product",
    botIds: ["review"],
    defaultReply: { mode: "designated", botId: "review" },
    maxRounds: 2,
    maxReplies: 4,
  };
  using _stream = answerRpc(WS_METHODS.botsWatch, () => Stream.make(1));
  using _list = answerRpc(WS_METHODS.botsList, () => Effect.succeed([bot]));
  using _detail = answerRpc(WS_METHODS.botsDetail, (input: { botId: string }) =>
    Effect.succeed({
      bot: input.botId === otherBot.id ? otherBot : bot,
      homeProjectId: PROJECT_ID,
      grants: [],
      chats: [
        { threadId: main.id, kind: "home", createdAt },
        { threadId: other.id, kind: "chat", createdAt },
      ],
    }),
  );
  const readHome = vi.fn((_input: { botId: string; file: string }) =>
    Effect.succeed({ content: "# Soul\n\nCheck release notes.\n", revision: "1" }),
  );
  using _home = answerRpc(WS_METHODS.botsReadHome, readHome);
  const decision = vi.fn((_input: BotOfferDecision) =>
    Effect.succeed({ status: "sent", threadId: main.id }),
  );
  using _decide = answerRpc(WS_METHODS.botsDecideOffer, decision);
  using _att = answerRpc(WS_METHODS.botsAttentionFailures, () =>
    Effect.succeed({
      failures: [],
      waitingItems: [],
      pausedRoots: [],
      rootParticipants: [],
      offers: decision.mock.calls.length
        ? []
        : [
            {
              type: "ask_bot",
              handle: bot.handle,
              botId: bot.id,
              sourceThreadId: other.id,
              receipt: "approval-1",
              runId: "run-topic",
              text: "Check the release plan",
              expiresAt: Date.parse("2030-01-01T00:00:00.000Z"),
            },
          ],
    }),
  );
  using _workers = answerRpc(WS_METHODS.botsActiveWorkers, () => Effect.succeed([]));
  using _bindings = answerRpc(WS_METHODS.botsThreadBindings, () =>
    Effect.succeed([
      { threadId: main.id, botId: bot.id },
      { threadId: main.id, botId: otherBot.id },
    ]),
  );
  const proof = { threadId: other.id, runId: "run-links", revision: "48ba".repeat(16) };
  const item = {
    id: "release-links",
    botId: otherBot.id,
    projectId: PROJECT_ID,
    title: "Check release links",
    acceptance: "Check every release link.",
    status: "open",
    waitingReason: null,
    source: { kind: "thread", threadId: main.id },
    createdAt,
  };
  const accept = vi.fn((_input: BotWorkAcceptInput) =>
    Effect.succeed({ ...item, status: "done", accepted: proof }),
  );
  const currentItem = () =>
    accept.mock.calls.length ? { ...item, status: "done", accepted: proof } : item;
  using _work = answerRpc(WS_METHODS.botsListWork, (input: { botId: string }) =>
    Effect.succeed(input.botId === otherBot.id ? [currentItem()] : []),
  );
  using _workGet = answerRpc(WS_METHODS.botsGetWork, (input: BotWorkLookupInput) =>
    Effect.succeed({
      work: { ...currentItem(), id: input.workId },
      events: [],
      workers: [],
      ...(accept.mock.calls.length ? {} : { review: { proof, result: "All links verified." } }),
    }),
  );
  using _accept = answerRpc(WS_METHODS.botsAcceptWork, accept);
  using _rooms = answerRpc(WS_METHODS.botsRooms, () =>
    Effect.succeed({ groups: [group], rooms: [room] }),
  );
  using _room = answerRpc(WS_METHODS.botsRoom, () =>
    Effect.succeed({
      room,
      posts: [
        {
          id: "post",
          rootId: "post",
          text: "Review complete",
          author: { kind: "bot", botId: bot.id, name: bot.displayName, threadId: main.id },
          createdAt,
          unresolvedMentions: [],
          attachments: [],
        },
      ],
      roots: [],
      pausedRoots: [],
      nextCursor: null,
    }),
  );
  const create = vi.fn((input: BotCreateInput) =>
    Effect.succeed({ ...bot, ...input, id: "newbot", homeThreadId: null }),
  );
  using _create = answerRpc(WS_METHODS.botsCreate, create);
  using _chat = answerRpc(WS_METHODS.botsChat, () =>
    Effect.succeed({ threadId: other.id, kind: "home", createdAt }),
  );
  const router = getRouter(createMemoryHistory({ initialEntries: ["/bots"] }));
  await router.load();
  await using _app = await render(
    <div className="h-screen">
      <AppRoot router={router} />
    </div>,
    // AppRoot provides its own router.
    { router: false },
  );
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await expect.element(button("Open Release helper")).toBeVisible();
  await userEvent.click(button("Expand bot"));
  await expect.element(button("Home conversation")).toBeVisible();
  await userEvent.click(button("Open Release helper"));
  await userEvent.click(button("Settings").last());
  await userEvent.click(page.getByText("Identity and instructions", { exact: true }));
  await expect.element(page.getByRole("textbox", { name: "SOUL.md" })).toBeVisible();
  expect(readHome.mock.calls[0]?.[0]).toEqual({ botId: bot.id, file: "SOUL.md" });
  readHome.mockClear();
  await router.navigate({
    to: "/bots",
    search: {
      env: "environment-render",
      bot: bot.id,
      section: "home",
      layer: `project:${PROJECT_ID}`,
    },
  });
  await expect
    .element(page.getByText("This memory file is unavailable or you no longer have access."))
    .toBeVisible();
  expect(readHome).not.toHaveBeenCalled();
  await userEvent.click(button("Group chats"));
  await userEvent.click(button("Release planning"));
  await expect.element(page.getByText("Review complete")).toBeVisible();
  expect(router.state.location.search).toMatchObject({ room: "news", section: "rooms" });
  await page.viewport(375, 740);
  await userEvent.click(button("New bot").first());
  await userEvent.click(button("Software engineer"));
  const submit = page.getByRole("dialog").getByRole("button", { name: "Create bot", exact: true });
  await expect.element(submit).toBeEnabled();
  await userEvent.click(submit);
  await expect.poll(() => create.mock.calls[0]?.[0].runtimeMode).toBe("full-access");
  await expect.poll(() => router.state.location.pathname).toContain("/environment-render/topic");
  await expect.element(page.getByText("Check the release plan", { exact: true })).toBeVisible();
  expect(decision).not.toHaveBeenCalled();
  await userEvent.click(button("Send message").first());
  await expect.poll(() => router.state.location.pathname).toContain("/environment-render/planner");
  expect(decision.mock.calls).toEqual([
    [
      {
        decision: "send",
        receipt: "approval-1",
        botId: bot.id,
        sourceThreadId: other.id,
      },
    ],
  ]);
  await expect
    .element(page.getByText("Check the release plan", { exact: true }))
    .not.toBeInTheDocument();

  await page.viewport(1440, 900);
  const toggleDetails = button("Toggle thread details panel");
  await expect.element(toggleDetails).toBeVisible();
  if (!page.getByText("Work activity", { exact: true }).query()) {
    await userEvent.click(toggleDetails);
  }
  await expect.element(page.getByText("Check release links", { exact: true })).toBeVisible();
  await userEvent.click(page.getByText("Check release links", { exact: true }));
  await expect.element(page.getByText("All links verified.", { exact: true })).toBeVisible();
  expect(router.state.location.pathname).toContain(`/environment-render/${main.id}`);
  await expect.element(button("Accept result")).toBeEnabled();
  await userEvent.click(button("Accept result"));
  await vi.waitFor(() => expect(accept).toHaveBeenCalledTimes(1));
  expect(accept.mock.calls[0]?.[0]).toEqual({
    commandId: expect.any(String),
    workId: item.id,
    proof,
    comment: "",
  });
  expect(router.state.location.pathname).toContain(`/environment-render/${main.id}`);
});
