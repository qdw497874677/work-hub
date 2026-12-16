import {
  BotId,
  EnvironmentId,
  ThreadId,
  ScheduledTaskId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  allowed: true,
  cluster: false,
  query: vi.fn(),
  toggle: vi.fn(),
  run: vi.fn(),
  task: null as ScheduledTask | null,
}));
vi.mock(import("./useClusterThreadRoute"), () => ({ useClusterThreadRoute: () => state.cluster }));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => state.allowed,
  readEnvironmentScope: () => state.allowed,
}));
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => state.allowed) as never,
}));
vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => vi.fn(),
}));
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => {
  const { serverEnvironment } = await import("../../state/server");
  return {
    ...(await importOriginal()),
    useAtomCommand: ((command: unknown) =>
      command === serverEnvironment.setScheduledTaskEnabled ? state.toggle : state.run) as never,
  };
});
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => {
    state.query();
    return {
      data: { tasks: [state.task ?? task] },
      error: null,
    };
  }) as never,
}));

import { act, render as renderUi } from "../../../test/render";
import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";
const environmentId = EnvironmentId.make("remote");
const threadId = ThreadId.make("thread");
const task = {
  id: ScheduledTaskId.make("task"),
  threadId,
  title: "Daily review",
  enabled: true,
  schedule: { type: "interval", everyMs: 60000 },
  lastRunStatus: "never",
} as ScheduledTask;

async function setup() {
  state.allowed = true;
  state.cluster = false;
  state.task = null;
  state.query.mockReset();
  state.toggle.mockReset().mockResolvedValue({ _tag: "Success" });
  state.run.mockReset().mockResolvedValue({ _tag: "Success" });

  await using stack = new AsyncDisposableStack();
  const screen = stack.use(await renderUi(null));
  const container = screen.container;
  async function renderPanel() {
    await act(
      async () =>
        await screen.rerender(
          <ThreadAutomationsPanel environmentId={environmentId} threadId={threadId} />,
        ),
    );
  }

  const byLabel = (label: string) =>
    container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;

  const environment = stack.move();
  return {
    renderPanel,
    byLabel,
    container,
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
  };
}
it("does not fetch or show automations over a cluster route and restores them on direct", async () => {
  await using fixture = await setup();
  state.cluster = true;
  await fixture.renderPanel();
  expect(state.query).not.toHaveBeenCalled();
  expect(fixture.container.querySelector("[data-thread-automations-panel]")).toBeNull();
  state.cluster = false;
  await fixture.renderPanel();
  expect(state.query).toHaveBeenCalled();
  expect(fixture.container.querySelector("[data-thread-automations-panel]")).not.toBeNull();
});
it.each([true, false])("runs scheduled work only with task permission (%s)", async (allowed) => {
  await using fixture = await setup();
  const { renderPanel, byLabel } = fixture;
  state.allowed = allowed;
  await renderPanel();
  await act(async () => byLabel("Run Daily review now").click());
  expect(state.run).toHaveBeenCalledTimes(allowed ? 1 : 0);
});

it("shows an accepted-result automation without edit or run controls", async () => {
  await using fixture = await setup();
  state.task = { ...task, schedule: { type: "work_accepted" } };
  await fixture.renderPanel();
  expect(fixture.container.textContent).toContain("When the owner accepts a worker result");
  expect(fixture.container.querySelector('[aria-label="Run Daily review now"]')).toBeNull();
  expect(fixture.container.querySelector('[aria-label="Edit Daily review"]')).toBeNull();
  await act(async () => fixture.byLabel("Pause Daily review").click());
  expect(state.toggle).toHaveBeenCalledWith({
    environmentId,
    input: { id: task.id, enabled: false },
  });
});

it("allows pausing automatic memory but not resuming it without confirmation", async () => {
  await using fixture = await setup();
  state.task = {
    ...task,
    schedule: { type: "fixed_time", timeOfDay: "08:00" },
    botSchedule: {
      botId: BotId.make("review"),
      target: { type: "thread", threadId },
      action: "auto_save_memory",
      missedRunPolicy: "skip",
    },
  };
  await fixture.renderPanel();
  expect(fixture.byLabel("Run Daily review now")).toBeNull();
  expect(fixture.byLabel("Edit Daily review")).toBeNull();
  await act(async () => fixture.byLabel("Pause Daily review").click());
  expect(state.toggle).toHaveBeenCalledWith({
    environmentId,
    input: { id: task.id, enabled: false },
  });
  state.task = { ...state.task, enabled: false };
  await fixture.renderPanel();
  await act(async () => fixture.byLabel("Resume Daily review").click());
  expect(state.toggle).toHaveBeenCalledTimes(1);
});
