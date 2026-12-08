import { EnvironmentId } from "@t3tools/contracts";
import type {
  PreviewStreamControl,
  PreviewStreamEvents,
  PreviewStreamInput,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  createClient: vi.fn<(target: unknown, handlers: PreviewStreamEvents) => unknown>(),
  sent: [] as PreviewStreamInput[],
  access: { url: "ws://preview.test", token: "test" },
  painted: null as (() => void) | null,
}));

vi.mock(import("@t3tools/client-runtime/preview/server-browser-stream"), async (original) => ({
  ...(await original()),
  createPreviewStreamClient: mocks.createClient as never,
  createPreviewFramePainter: (_canvas, onPainted) => {
    mocks.painted = onPainted ?? null;
    return { paint: () => undefined, stop: () => undefined };
  },
}));

vi.mock(import("~/state/previewStream"), async (original) => ({
  ...(await original()),
  usePreviewStreamAccess: () => mocks.access as never,
}));

import { ServerBrowserSurface } from "./ServerBrowserSurface";

function setup() {
  mocks.sent.length = 0;
  mocks.painted = null;
  mocks.createClient.mockReset().mockImplementation(() => ({
    send: (input: PreviewStreamInput) => {
      mocks.sent.push(input);
      return true;
    },
    stop: () => undefined,
  }));
}

async function renderSurface(controller: PreviewStreamControl["controller"]) {
  const container = document.createElement("div");
  container.style.cssText = "width: 400px; height: 300px; display: flex;";
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("environment-copy")}
        threadId="thread-copy"
        tabId="tab-copy"
        visible
        followSize={false}
        className="flex-1"
      />,
      { container },
    ),
  );
  await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalled());
  const handlers = mocks.createClient.mock.calls.at(-1)![1];
  await act(() =>
    handlers.onControl?.({ canOperate: true, controller, generation: 1, dialog: null }),
  );
  mocks.sent.length = 0;
  const input = container.querySelector("textarea")!;
  const canvas = container.querySelector("canvas")!;
  stack.move();
  return { screen, input, canvas };
}

const keys = () => mocks.sent.filter((input) => input.type === "key");

describe("ServerBrowserSurface clipboard commands", () => {
  it("sends a keyboard Copy or Cut once and leaves menu Copy working after any shortcut", async () => {
    setup();
    const { screen, input, canvas } = await renderSurface("you");
    await using _screen = screen;
    await userEvent.click(canvas);
    input.focus();
    const prevented: boolean[] = [];
    const onKeyDown = (event: KeyboardEvent) => {
      if (/^[cx]$/i.test(event.key)) prevented.push(event.defaultPrevented);
    };
    window.addEventListener("keydown", onKeyDown);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("keydown", onKeyDown) };

    // An unprevented copy or cut key also makes the browser fire copy or cut: here Chromium's
    // Ctrl key binding, on macOS Electron's menu after the Meta keyup.
    for (const [shortcut, cancels] of [
      ["{Control>}x{/Control}", true],
      ["{Control>}c{/Control}", true],
      ["{Meta>}{x>}{/Meta}{/x}", true],
      ["{Control>}{Shift>}c{/Shift}{/Control}", false],
      ["{Control>}{Alt>}x{/Alt}{/Control}", false],
    ] as const) {
      mocks.sent.length = 0;
      prevented.length = 0;
      await userEvent.keyboard(shortcut);
      expect(prevented, shortcut).toEqual([cancels]);
      expect(keys().filter((key) => /^[cx]$/i.test(key.key)).length, shortcut).toBe(2);
      expect(input.value).toBe("\u200b");

      mocks.sent.length = 0;
      expect(document.execCommand("copy")).toBe(true);
      expect(keys(), shortcut).toEqual([
        { type: "key", action: "down", key: "c", code: "KeyC", keyCode: 67, modifiers: 2 },
        { type: "key", action: "up", key: "c", code: "KeyC", keyCode: 67, modifiers: 2 },
      ]);
    }
  });
});

describe("ServerBrowserSurface picking", () => {
  it("consumes the click and rejects stale picks after control, viewport, navigation or visibility changes", async () => {
    setup();
    const onPickElement = vi.fn();
    const container = document.createElement("div");
    container.style.cssText = "width: 400px; height: 300px; display: flex;";
    const view = (visible: boolean, pageLoading = false) => (
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("environment-pick")}
        threadId="thread-pick"
        tabId="tab-pick"
        visible={visible}
        followSize={false}
        className="flex-1"
        pickActive
        pageUrl="https://example.com/"
        pageLoading={pageLoading}
        onPickElement={onPickElement}
      />
    );
    await using screen = await render(view(true), { container });
    await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalled());
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    await act(() => {
      handlers.onControl?.({
        canOperate: true,
        controller: "you",
        generation: 1,
        dialog: null,
        canPickElement: true,
      });
      handlers.onViewport({ width: 300, height: 150 });
      mocks.painted?.();
    });
    const canvas = container.querySelector("canvas")!;
    mocks.sent.length = 0;
    await userEvent.click(canvas);
    const pick = mocks.sent.find((input) => input.type === "pickElement");
    expect(pick).toMatchObject({
      type: "pickElement",
      generation: 1,
      pageUrl: "https://example.com/",
    });
    expect(mocks.sent.some((input) => input.type === "mouse" || input.type === "probe")).toBe(
      false,
    );
    await act(() => handlers.onViewport({ width: 250, height: 150 }));
    expect(onPickElement).toHaveBeenCalledWith(null);
    onPickElement.mockClear();
    if (pick?.type === "pickElement")
      await act(() => handlers.onPickElement?.({ requestId: pick.requestId, annotation: null }));
    expect(onPickElement).not.toHaveBeenCalled();
    await screen.rerender(view(true, true));
    expect(onPickElement).toHaveBeenCalledWith(null);
    onPickElement.mockClear();
    await act(() =>
      handlers.onControl?.({
        canOperate: true,
        controller: "you",
        generation: 2,
        dialog: null,
        canPickElement: true,
      }),
    );
    expect(onPickElement).toHaveBeenCalledWith(null);
    onPickElement.mockClear();
    await screen.rerender(view(false, true));
    expect(onPickElement).toHaveBeenCalledWith(null);
  });
});

describe("ServerBrowserSurface frames", () => {
  it("reports a connected stream that never delivers a frame until one arrives", async () => {
    setup();
    const onNoFrames = vi.fn();
    const container = document.createElement("div");
    container.style.cssText = "width: 400px; height: 300px; display: flex;";
    await using _screen = await render(
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("environment-frames")}
        threadId="thread-frames"
        tabId="tab-frames"
        visible
        followSize={false}
        onNoFrames={onNoFrames}
        className="flex-1"
      />,
      { container },
    );
    await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalled());
    using _timers = fakeTimers();
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    await act(() => handlers.onConnectedChange(true));
    await act(() => vi.advanceTimersByTime(9_999));
    expect(onNoFrames).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();

    await act(() => vi.advanceTimersByTime(1));
    expect(onNoFrames).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("not drawing it");

    await act(() => mocks.painted?.());
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
