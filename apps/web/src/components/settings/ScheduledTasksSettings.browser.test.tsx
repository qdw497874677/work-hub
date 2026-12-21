import { RegistryContext } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import {
  DEFAULT_UNIFIED_SETTINGS,
  BotId,
  type BotDetail,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  type ServerProvider,
  type UnifiedSettings,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
  type ScheduledTask,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { createModelCapabilities } from "@t3tools/shared/model";
import { act, render } from "../../../test/render";
import {
  ScheduledTaskEditorDialog,
  ScheduledTaskRow,
  ScheduledTasksSettings,
} from "./ScheduledTasksSettings";
import { ConfirmDialogHost } from "../ConfirmDialogHost";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");
const task: ScheduledTask = {
  id: ScheduledTaskId.make("nightly"),
  title: "Review issues",
  prompt: "Review open issues",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId,
  threadId: ThreadId.make("older-thread"),
  sendMode: "queue",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-09-17T00:00:00.000Z",
  updatedAt: "2026-09-17T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};

// Stands in for the thread family read the editor makes when the shell lacks the bound thread.
const threadFamilyRead = {
  snapshotSequence: 1,
  threads: [
    {
      id: task.threadId,
      title: "Fix login bug",
      projectId,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
    },
  ],
};

const state = vi.hoisted(() => ({
  connected: true,
  tasksLoaded: true,
  remove: vi.fn(),
  tasks: [] as ScheduledTask[],
  secondary: false,
  workSchedules: false,
  botMemory: false,
  eventPermission: null as unknown as Atom.Writable<boolean>,
  providers: null as unknown as Atom.Writable<ReadonlyArray<ServerProvider>>,
  settings: null as unknown as UnifiedSettings,
  upsert: vi.fn(),
}));
const secondaryId = EnvironmentId.make("secondary");
const permissions = new Map<string, Atom.Writable<boolean>>();
type TaskList = { readonly tasks: ReadonlyArray<ScheduledTask>; readonly timeZone: string };
// The list each machine streams when several are in scope; unset machines are still loading.
const taskLists = new Map<string, Atom.Writable<AsyncResult.AsyncResult<TaskList>>>();
function taskList(id: string) {
  const existing = taskLists.get(id);
  if (existing) return existing;
  const created = Atom.make<AsyncResult.AsyncResult<TaskList>>(AsyncResult.initial());
  taskLists.set(id, created);
  return created;
}

function setup() {
  state.connected = true;
  state.tasksLoaded = true;
  state.remove.mockReset().mockReturnValue(Effect.succeed({ id: task.id }));
  state.tasks = [task];
  state.secondary = false;
  state.workSchedules = false;
  state.botMemory = false;
  state.eventPermission = Atom.make(true);
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([]);
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.upsert.mockReset().mockReturnValue(Effect.succeed({ id: task.id }));
  permissions.clear();
  taskLists.clear();
  permissions.set(environmentId, Atom.make(true));
  permissions.set(secondaryId, Atom.make(true));
  permissions.set("", Atom.make(false));
}

function secondaryEnvironment() {
  return { ...environment(), environmentId: secondaryId, label: "Secondary" };
}

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));

function environment() {
  return {
    environmentId,
    label: "Laptop",
    entry: { target: { _tag: "PrimaryConnectionTarget" } },
    connection: { phase: state.connected ? "connected" : "disconnected" },
    serverConfig: state.connected
      ? {
          environment: {
            platform: "linux",
            capabilities: {
              oneTimeSchedules: true,
              botWorkSchedules: state.workSchedules,
              botScheduleReviews: state.botMemory,
              botAutomaticMemory: state.botMemory,
            },
          },
        }
      : null,
  };
}

vi.mock(import("./SettingsScopeContext"), async (original) => {
  const scope = () => {
    const entry = environment();
    return {
      scope: { kind: "all", label: "All", members: [], environmentIds: [environmentId] },
      environments: state.secondary ? [entry, secondaryEnvironment()] : [entry],
      connectedEnvironments: state.connected
        ? state.secondary
          ? [entry, secondaryEnvironment()]
          : [entry]
        : [],
      environment: entry,
      target: null,
      targets: [],
    };
  };
  return {
    ...(await original()),
    useSettingsScope: scope as never,
  };
});
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();

  return {
    ...actual,
    providersIgnoringCheckedAtAtom: (() => state.providers) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      deleteScheduledTask: {
        ...actual.serverEnvironment.deleteScheduledTask,
        run: state.remove,
      },
      scheduledTasksLive: (({ environmentId }: { environmentId: string }) =>
        taskList(environmentId)) as never,
      upsertScheduledTask: {
        ...actual.serverEnvironment.upsertScheduledTask,
        run: state.upsert,
        permissionAtom: (id: string | null, input?: unknown) =>
          typeof input === "object" &&
          input !== null &&
          "schedule" in input &&
          typeof input.schedule === "object" &&
          input.schedule !== null &&
          "type" in input.schedule &&
          input.schedule.type === "work_accepted"
            ? state.eventPermission
            : permissions.get(id ?? "")!,
      },
    },
  };
});
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    threadFamilies: { ...actual.threadFamilies, familyAtom: (() => threadFamilyRead) as never },
  };
});
// Mirrors the real query: a null request (disconnected environment) has no data.
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((request: unknown) => ({
    data:
      request === null || request === threadFamilyRead
        ? request
        : { tasks: state.tasksLoaded ? state.tasks : [] },
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((id: EnvironmentId) =>
    id === secondaryId ? secondaryEnvironment() : environment()) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [{ id: projectId, environmentId, title: "Project" }]) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => state.settings) as never,
}));

function setupEffortTask() {
  setup();
  const selection = {
    ...task.modelSelection,
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  state.tasks = [{ ...task, threadId: null, modelSelection: selection }];
  state.settings = { ...DEFAULT_UNIFIED_SETTINGS, defaultModelSelection: selection };
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([
    {
      instanceId: selection.instanceId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-03T00:00:00.000Z",
      models: [
        {
          slug: selection.model,
          name: "GPT-5.4",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning effort",
                type: "select",
                options: [
                  { id: "low", label: "Low", isDefault: true },
                  { id: "high", label: "High" },
                ],
                currentValue: "low",
              },
            ],
          }),
        },
        { slug: "plain", name: "Plain model", isCustom: false, capabilities: null },
        { slug: "gpt-5.5", name: "Bound model", isCustom: false, capabilities: null },
      ],
      skills: [],
      slashCommands: [],
    },
  ]);
  return selection;
}

async function fillTitleAndPrompt() {
  await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Effort task");
  await userEvent.fill(page.getByRole("textbox", { name: "Prompt", exact: true }), "Review issues");
}

function botDetail(): BotDetail {
  return {
    bot: {
      id: BotId.make("bot-1"),
      handle: "helper",
      displayName: "Helper",
      avatar: "",
      purpose: "Help",
      modelSelection: task.modelSelection,
      runtimeMode: "full-access",
      paused: false,
      homeThreadId: null,
      createdAt: task.createdAt,
    },
    homeProjectId: ProjectId.make("bot-home:helper"),
    chats: [],
    grants: [],
  };
}

describe("ScheduledTasksSettings", () => {
  it("requires an explicit Bot conversation for an accepted-result trigger", async () => {
    setupEffortTask();
    state.workSchedules = true;
    const chat = {
      threadId: ThreadId.make("chat"),
      kind: "chat" as const,
      createdAt: task.createdAt,
    };
    const bot = { ...botDetail(), chats: [chat] };
    await using _screen = await render(
      <ScheduledTaskEditorDialog
        initialEnvironmentId={environmentId}
        task={null}
        bot={bot}
        onClose={() => {}}
      />,
    );
    await fillTitleAndPrompt();
    await page.getByRole("button", { name: "When the owner accepts a worker result" }).click();
    await expect.element(page.getByRole("button", { name: "Create task" })).toBeDisabled();
    await expect
      .element(page.getByText("Choose an existing conversation for this trigger."))
      .toBeVisible();
    await page.getByRole("combobox", { name: "Send to" }).click();
    await page.getByRole("option", { name: /^Chat ·/ }).click();
    await page.getByRole("button", { name: "Create task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          schedule: { type: "work_accepted" },
          botSchedule: {
            botId: bot.bot.id,
            target: { type: "thread", threadId: chat.threadId },
            resultTarget: null,
          },
        }),
      }),
    );
  });

  it.each(["capability", "permission"])(
    "does not offer accepted-result triggers without %s",
    async (missing) => {
      setupEffortTask();
      state.workSchedules = missing !== "capability";
      if (missing === "permission") state.eventPermission = Atom.make(false);
      await using _screen = await render(
        <ScheduledTaskEditorDialog
          initialEnvironmentId={environmentId}
          task={null}
          bot={botDetail()}
          onClose={() => {}}
        />,
      );
      expect(
        page.getByRole("button", { name: "When the owner accepts a worker result" }).query(),
      ).toBeNull();
    },
  );

  it("does not open an accepted-result task from a Settings deep link", async () => {
    setup();
    state.tasks = [{ ...task, schedule: { type: "work_accepted" } }];
    await using _screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    expect(page.getByRole("dialog").query()).toBeNull();
  });

  it("blocks a stale Bot draft when another client switched to owner acceptance", async () => {
    setupEffortTask();
    state.workSchedules = true;
    const bot = botDetail();
    const chat = {
      threadId: ThreadId.make("bot-chat"),
      kind: "chat" as const,
      createdAt: task.createdAt,
    };
    const original: ScheduledTask = {
      ...task,
      threadId: null,
      projectId: bot.homeProjectId,
      botSchedule: { botId: bot.bot.id, target: { type: "thread", threadId: chat.threadId } },
    };
    state.tasks = [{ ...original, schedule: { type: "work_accepted" } }];
    await using _screen = await render(
      <ScheduledTaskEditorDialog
        initialEnvironmentId={environmentId}
        task={original}
        bot={{ ...bot, chats: [chat] }}
        onClose={() => {}}
      />,
    );
    await expect.element(page.getByText(/Settings changed elsewhere/)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Save task" })).toBeDisabled();
  });

  it("blocks stale automatic memory edits after the schedule is paused elsewhere", async () => {
    setupEffortTask();
    state.botMemory = true;
    const bot = botDetail();
    const original: ScheduledTask = {
      ...task,
      projectId: bot.homeProjectId,
      threadId: null,
      schedule: {
        type: "fixed_time",
        timeOfDay: TrimmedNonEmptyString.make("09:00"),
        weekdays: [1],
      },
      botSchedule: {
        botId: bot.bot.id,
        target: { type: "thread", threadId: ThreadId.make("older-thread") },
        resultTarget: null,
        missedRunPolicy: "skip",
        action: "auto_save_memory",
      },
    };
    state.tasks = [{ ...original, enabled: false }];
    await using _screen = await render(
      <ScheduledTaskEditorDialog
        initialEnvironmentId={environmentId}
        task={original}
        bot={bot}
        onClose={() => {}}
      />,
    );
    await expect.element(page.getByText(/Settings changed elsewhere/)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Save task" })).toBeDisabled();
    expect(state.upsert).not.toHaveBeenCalled();
  });

  it("submits the opening enabled state when an automatic memory schedule is edited", async () => {
    setupEffortTask();
    state.botMemory = true;
    const chat = {
      threadId: ThreadId.make("older-thread"),
      kind: "home" as const,
      createdAt: task.createdAt,
    };
    const bot = {
      ...botDetail(),
      homeProjectId: projectId,
      bot: { ...botDetail().bot, homeThreadId: chat.threadId },
      chats: [chat],
    };
    const original: ScheduledTask = {
      ...task,
      threadId: null,
      enabled: false,
      schedule: {
        type: "fixed_time",
        timeOfDay: TrimmedNonEmptyString.make("09:00"),
        weekdays: [1],
      },
      botSchedule: {
        botId: bot.bot.id,
        target: { type: "thread", threadId: chat.threadId },
        resultTarget: null,
        missedRunPolicy: "skip",
        action: "auto_save_memory",
      },
    };
    state.tasks = [original];
    await using _screen = await render(
      <>
        <ScheduledTaskEditorDialog
          initialEnvironmentId={environmentId}
          task={original}
          bot={bot}
          onClose={() => {}}
        />
        <ConfirmDialogHost />
      </>,
    );
    await page.getByRole("switch", { name: "Enabled" }).click();
    await page.getByRole("button", { name: "Save task" }).click();
    await page.getByRole("button", { name: "Confirm", exact: true }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          expectedBotEnabled: false,
          enabled: true,
          confirmAutomaticMemory: true,
        }),
      }),
    );
  });

  it("keeps a prompt schedule's result destination when changing its trigger", async () => {
    setupEffortTask();
    const chat = {
      threadId: ThreadId.make("result-chat"),
      kind: "chat" as const,
      createdAt: task.createdAt,
    };
    const bot = { ...botDetail(), chats: [chat] };
    const original: ScheduledTask = {
      ...task,
      projectId: bot.homeProjectId,
      threadId: null,
      schedule: {
        type: "fixed_time",
        timeOfDay: TrimmedNonEmptyString.make("09:00"),
        weekdays: [1],
      },
      botSchedule: {
        botId: bot.bot.id,
        target: { type: "current_home" },
        resultTarget: { type: "thread", threadId: chat.threadId },
      },
    };
    state.tasks = [original];
    await using _screen = await render(
      <ScheduledTaskEditorDialog
        initialEnvironmentId={environmentId}
        task={original}
        bot={bot}
        onClose={() => {}}
      />,
    );
    await page.getByRole("button", { name: "Every interval" }).click();
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          botSchedule: {
            botId: bot.bot.id,
            target: { type: "current_home" },
            resultTarget: { type: "thread", threadId: chat.threadId },
          },
        }),
      }),
    );
    expect(state.upsert.mock.calls[0]?.[1].input).not.toHaveProperty("expectedBotEnabled");
  });

  it("offers deletion but not edit or run in the generic event task menu", async () => {
    setup();
    const eventTask: ScheduledTask = { ...task, schedule: { type: "work_accepted" } };
    await using screen = await render(
      <ScheduledTaskRow
        environmentId={environmentId}
        task={eventTask}
        timeZone={undefined}
        onEdit={() => {}}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Actions for Review issues" }));
    await expect.element(page.getByRole("menuitem", { name: "Delete" })).toBeVisible();
    expect(page.getByRole("menuitem", { name: "Edit" }).query()).toBeNull();
    expect(page.getByRole("menuitem", { name: "Run now" }).query()).toBeNull();
  });
  it("creates a Bot schedule before its home project or first chat exists", async () => {
    setupEffortTask();
    const bot = botDetail();
    await using _screen = await render(
      <ScheduledTaskEditorDialog
        initialEnvironmentId={environmentId}
        task={null}
        bot={bot}
        onClose={() => {}}
      />,
    );
    await expect
      .element(page.getByRole("combobox", { name: "Send to" }))
      .toHaveTextContent("Current Home chat");
    await expect
      .element(page.getByRole("combobox", { name: "Send result to" }))
      .toHaveTextContent("No result destination");
    await fillTitleAndPrompt();
    await page.getByRole("button", { name: "Every interval" }).click();
    await page.getByRole("button", { name: "Create task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          projectId: bot.homeProjectId,
          workspaceStrategy: { type: "root" },
          botSchedule: { botId: bot.bot.id, target: { type: "current_home" }, resultTarget: null },
          schedule: { type: "interval", everyMs: 900_000 },
        }),
      }),
    );
  });

  it("retargets a signed webhook without clearing its security or recreating it", async () => {
    setupEffortTask();
    const bot = botDetail();
    const missingThread = ThreadId.make("missing");
    const webhookTask: ScheduledTask = {
      ...task,
      projectId: bot.homeProjectId,
      threadId: null,
      schedule: {
        type: "webhook",
        signature: { header: "x-signature", encoding: "hex", prefix: "sha256=" },
        maxDeliveryAgeMinutes: null,
      },
      webhook: { hasSecret: true, path: "/webhook", url: null },
      botSchedule: {
        botId: bot.bot.id,
        target: { type: "thread", threadId: missingThread },
        resultTarget: null,
      },
    };
    state.tasks = [webhookTask];
    await using _screen = await render(
      <ScheduledTaskEditorDialog
        initialEnvironmentId={environmentId}
        task={webhookTask}
        bot={bot}
        onClose={() => {}}
      />,
    );
    await expect
      .element(page.getByText("The conversation target is no longer available. Choose another."))
      .toBeVisible();
    await expect
      .element(page.getByRole("combobox", { name: "Send to" }))
      .toHaveTextContent("Unavailable");
    await page.getByRole("combobox", { name: "Send to" }).click();
    await page.getByRole("option", { name: "Current Home chat" }).click();
    await expect
      .element(page.getByRole("combobox", { name: "Send to" }))
      .toHaveTextContent("Current Home chat");
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          id: task.id,
          requireExisting: true,
          expectedBotTrigger: "other",
          botSchedule: { botId: bot.bot.id, target: { type: "current_home" }, resultTarget: null },
          schedule: expect.objectContaining({
            signature: { header: "x-signature", encoding: "hex", prefix: "sha256=" },
          }),
        }),
      }),
    );
  });
  it("shows readable labels for saved and newly selected Bot chats", async () => {
    setupEffortTask();
    const home = {
      threadId: ThreadId.make("internal-home-id"),
      kind: "home" as const,
      createdAt: task.createdAt,
    };
    const chat = {
      threadId: ThreadId.make("internal-chat-id"),
      kind: "chat" as const,
      createdAt: task.createdAt,
    };
    const bot = { ...botDetail(), chats: [home, chat] };
    const botTask: ScheduledTask = {
      ...task,
      projectId: bot.homeProjectId,
      threadId: null,
      botSchedule: {
        botId: bot.bot.id,
        target: { type: "thread", threadId: home.threadId },
        resultTarget: { type: "thread", threadId: chat.threadId },
      },
    };
    state.tasks = [botTask];
    await using _screen = await render(
      <ScheduledTaskEditorDialog
        initialEnvironmentId={environmentId}
        task={botTask}
        bot={bot}
        onClose={() => {}}
      />,
    );
    expect(page.getByRole("combobox", { name: "Send to" }).element().textContent).toContain(
      "Home chat ·",
    );
    expect(page.getByRole("combobox", { name: "Send result to" }).element().textContent).toContain(
      "Chat ·",
    );
    await page.getByRole("combobox", { name: "Send to" }).click();
    await page.getByRole("option", { name: /^Chat ·/ }).click();
    expect(page.getByRole("combobox", { name: "Send to" }).element().textContent).toContain(
      "Chat ·",
    );
  });
  it("only deletes a scheduled task after confirmation, including after cancelling", async () => {
    setup();
    await using screen = await render(
      <>
        <ScheduledTasksSettings />
        <ConfirmDialogHost />
      </>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Actions for Review issues" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    expect(state.remove).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    expect(state.remove).not.toHaveBeenCalled();
    await expect
      .element(screen.getByRole("button", { name: "Actions for Review issues" }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Actions for Review issues" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await userEvent.click(page.getByRole("button", { name: "Confirm", exact: true }));
    await vi.waitFor(() =>
      expect(state.remove).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { id: task.id },
      }),
    );
  });

  it.each([false])(
    "keeps model options when the same model is reselected (existing task: %s)",
    async (editing) => {
      const selection = setupEffortTask();
      await using screen = await render(
        <ScheduledTasksSettings {...(editing ? { taskId: task.id } : {})} />,
      );
      if (!editing) {
        await screen.getByRole("button", { name: "New task" }).click();
        await page.getByRole("combobox", { name: "Workspace" }).click();
        await page.getByRole("option", { name: "Use the project checkout" }).click();
      }
      await fillTitleAndPrompt();
      await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
      await page.getByRole("option", { name: /GPT-5.4/ }).click();
      await expect.element(page.getByRole("button", { name: "High", exact: true })).toBeVisible();
      await page.getByRole("button", { name: editing ? "Save task" : "Create task" }).click();
      await vi.waitFor(() =>
        expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
          environmentId,
          input: expect.objectContaining({ modelSelection: selection }),
        }),
      );
    },
  );

  it("saves a changed effort and drops options when switching models", async () => {
    const selection = setupEffortTask();
    await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await fillTitleAndPrompt();
    await page.getByRole("button", { name: "High", exact: true }).click();
    await page.getByRole("menuitemradio", { name: /^Low/ }).click();
    await expect.element(page.getByRole("button", { name: "Low", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          modelSelection: {
            ...selection,
            options: expect.arrayContaining([{ id: "reasoningEffort", value: "low" }]),
          },
        }),
      }),
    );

    await screen.rerender(<ScheduledTasksSettings />);
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);
    await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
    await page.getByRole("option", { name: /Plain model/ }).click();
    expect(page.getByRole("button", { name: "High", exact: true }).query()).toBeNull();
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          modelSelection: { instanceId: selection.instanceId, model: "plain" },
        }),
      }),
    );
  });
  it("creates on a permitted secondary and reacts to permission changes", async () => {
    setup();
    state.secondary = true;
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    registry.set(permissions.get(environmentId)!, false);
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ScheduledTasksSettings />
      </RegistryContext.Provider>,
    );
    const create = screen.getByRole("button", { name: "New task" });
    await expect.element(create).toBeEnabled();
    await act(() => registry.set(permissions.get(secondaryId)!, false));
    await expect.element(create).toBeDisabled();
    await act(() => registry.set(permissions.get(secondaryId)!, true));
    await expect.element(create).toBeEnabled();
    await create.click();
    await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Secondary");
  });
});
