import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";

export type BotThreadKind = "home" | "chat" | "room" | "worker";

const SHOW_BOT_BACKGROUND_THREADS_STORAGE_KEY = "workhub:sidebar-show-bot-activity:v1";

const BOT_HOME_PROJECT_PREFIX = "bot-home:";
const BOT_CHAT_THREAD_PREFIX = "bot-chat-";
const BOT_ROOM_THREAD_PREFIX = "bot-room:";
const BOT_WORKER_THREAD_PREFIX = "bot-worker:";

export function isBotHomeProjectId(projectId: string): boolean {
  return projectId.startsWith(BOT_HOME_PROJECT_PREFIX);
}

export function classifyBotThread(thread: {
  readonly id: string;
  readonly projectId: string;
  readonly title?: string | null;
}): BotThreadKind | null {
  if (thread.id.startsWith(BOT_ROOM_THREAD_PREFIX)) return "room";
  if (thread.id.startsWith(BOT_WORKER_THREAD_PREFIX)) return "worker";
  if (thread.id.startsWith(BOT_CHAT_THREAD_PREFIX)) {
    return thread.title?.trim().endsWith("· Home") ? "home" : "chat";
  }
  if (isBotHomeProjectId(thread.projectId)) return "chat";
  return null;
}

export function isBackgroundBotThread(thread: {
  readonly id: string;
  readonly projectId: string;
  readonly title?: string | null;
}): boolean {
  const kind = classifyBotThread(thread);
  return kind === "room" || kind === "worker";
}

export interface SidebarBotThreadFilterable {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly projectId: string;
  readonly title?: string | null;
  readonly archivedAt?: string | null;
  readonly pinnedAt?: string | null;
  readonly hasPendingApprovals?: boolean;
  readonly hasPendingUserInput?: boolean;
}

export function filterSidebarBotThreads<T extends SidebarBotThreadFilterable>(
  threads: readonly T[],
  options: {
    readonly showBotBackgroundThreads: boolean;
    readonly activeThreadKey: string | null;
  },
): {
  readonly threads: readonly T[];
  readonly hiddenCount: number;
  readonly totalBackgroundCount: number;
} {
  let totalBackgroundCount = 0;
  let hiddenCount = 0;
  const kept: T[] = [];

  for (const thread of threads) {
    if (!isBackgroundBotThread(thread)) {
      kept.push(thread);
      continue;
    }
    if (thread.archivedAt != null) {
      kept.push(thread);
      continue;
    }
    totalBackgroundCount += 1;
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const mustKeepVisible =
      options.showBotBackgroundThreads ||
      key === options.activeThreadKey ||
      thread.pinnedAt != null ||
      thread.hasPendingApprovals === true ||
      thread.hasPendingUserInput === true;
    if (mustKeepVisible) {
      kept.push(thread);
    } else {
      hiddenCount += 1;
    }
  }

  return {
    threads: hiddenCount === 0 ? threads : kept,
    hiddenCount,
    totalBackgroundCount,
  };
}

export function useShowBotBackgroundThreads() {
  return useLocalStorage(SHOW_BOT_BACKGROUND_THREADS_STORAGE_KEY, false, Schema.Boolean);
}
