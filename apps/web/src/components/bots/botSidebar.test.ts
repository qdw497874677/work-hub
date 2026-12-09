import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyBotThread,
  filterSidebarBotThreads,
  isBackgroundBotThread,
  isBotHomeProjectId,
  type SidebarBotThreadFilterable,
} from "./botSidebar";

const ENV = EnvironmentId.make("env-local");

function makeThread(
  overrides: Omit<Partial<SidebarBotThreadFilterable>, "id"> & { id: string; projectId: string },
): SidebarBotThreadFilterable {
  return {
    environmentId: ENV,
    title: "Thread",
    archivedAt: null,
    pinnedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    ...overrides,
    id: ThreadId.make(overrides.id),
  };
}

describe("botSidebar", () => {
  it("detects synthetic bot-home projects", () => {
    expect(isBotHomeProjectId("bot-home:abc123")).toBe(true);
    expect(isBotHomeProjectId("project-1")).toBe(false);
  });

  it("classifies home, chat, room, worker, and ordinary threads", () => {
    expect(
      classifyBotThread({
        id: "bot-chat-111",
        projectId: "bot-home:bot-1",
        title: "Steward · Home",
      }),
    ).toBe("home");
    expect(
      classifyBotThread({
        id: "bot-chat-222",
        projectId: "bot-home:bot-1",
        title: "Steward · Chat",
      }),
    ).toBe("chat");
    expect(
      classifyBotThread({
        id: "bot-room:abc",
        projectId: "bot-home:bot-1",
        title: "#triage",
      }),
    ).toBe("room");
    expect(
      classifyBotThread({
        id: "bot-worker:xyz",
        projectId: "proj-real",
        title: "Fix bug",
      }),
    ).toBe("worker");
    expect(
      classifyBotThread({
        id: "thread-normal",
        projectId: "proj-real",
        title: "Normal thread",
      }),
    ).toBeNull();
  });

  it("treats only room and worker threads as background bot threads", () => {
    expect(isBackgroundBotThread({ id: "bot-room:1", projectId: "bot-home:1" })).toBe(true);
    expect(isBackgroundBotThread({ id: "bot-worker:1", projectId: "proj-1" })).toBe(true);
    expect(
      isBackgroundBotThread({ id: "bot-chat-1", projectId: "bot-home:1", title: "Bot · Home" }),
    ).toBe(false);
    expect(isBackgroundBotThread({ id: "thread-1", projectId: "proj-1" })).toBe(false);
  });

  it("hides background bot threads by default while keeping direct chats, active, pinned, and pending-action threads", () => {
    const ordinary = makeThread({ id: "thread-1", projectId: "proj-1" });
    const home = makeThread({
      id: "bot-chat-1",
      projectId: "bot-home:1",
      title: "Steward · Home",
    });
    const hiddenRoom = makeThread({ id: "bot-room:1", projectId: "bot-home:1" });
    const hiddenWorker = makeThread({ id: "bot-worker:1", projectId: "proj-1" });
    const activeWorker = makeThread({ id: "bot-worker:active", projectId: "proj-1" });
    const pinnedRoom = makeThread({
      id: "bot-room:pinned",
      projectId: "bot-home:1",
      pinnedAt: "2026-12-09T00:00:00.000Z",
    });
    const approvalWorker = makeThread({
      id: "bot-worker:approval",
      projectId: "proj-1",
      hasPendingApprovals: true,
    });
    const inputRoom = makeThread({
      id: "bot-room:input",
      projectId: "bot-home:1",
      hasPendingUserInput: true,
    });

    const list = [
      ordinary,
      home,
      hiddenRoom,
      hiddenWorker,
      activeWorker,
      pinnedRoom,
      approvalWorker,
      inputRoom,
    ];

    const collapsed = filterSidebarBotThreads(list, {
      showBotBackgroundThreads: false,
      activeThreadKey: `${ENV}:bot-worker:active`,
    });
    expect(collapsed.totalBackgroundCount).toBe(6);
    expect(collapsed.hiddenCount).toBe(2);
    expect(collapsed.threads.map((t) => t.id)).toEqual([
      "thread-1",
      "bot-chat-1",
      "bot-worker:active",
      "bot-room:pinned",
      "bot-worker:approval",
      "bot-room:input",
    ]);

    const expanded = filterSidebarBotThreads(list, {
      showBotBackgroundThreads: true,
      activeThreadKey: null,
    });
    expect(expanded.totalBackgroundCount).toBe(6);
    expect(expanded.hiddenCount).toBe(0);
    expect(expanded.threads).toBe(list);
  });
});
