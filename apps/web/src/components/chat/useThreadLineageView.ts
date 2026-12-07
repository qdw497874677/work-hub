import { useLocation, useNavigate } from "@tanstack/react-router";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useState } from "react";
import { randomUUID } from "../../lib/utils";
import { buildThreadRouteParams, isThreadRoutePathname } from "../../threadRoutes";

declare module "@tanstack/react-router" {
  interface HistoryState {
    threadLineageSession?: string;
  }
}

export function useThreadLineageView(thread: ScopedThreadRef, enabled: boolean) {
  const navigate = useNavigate();
  const threadKey = scopedThreadKey(thread);
  const current = useLocation({
    structuralSharing: true,
    select: (location) =>
      enabled && isThreadRoutePathname(location.pathname, thread)
        ? {
            threadKey,
            relations: location.search.view === "relations",
            sessionKey: location.state.threadLineageSession ?? location.state.__TSR_key ?? null,
          }
        : null,
  });
  // The same thread is still mounted behind Settings and Usage.
  const [last, setLast] = useState(current);
  if (
    current !== null &&
    (last?.threadKey !== current.threadKey ||
      last.relations !== current.relations ||
      last.sessionKey !== current.sessionKey)
  ) {
    setLast(current);
  }
  const shown = enabled && last?.threadKey === threadKey ? (current ?? last) : null;
  const sessionKey = shown?.sessionKey ?? null;
  const relations = shown?.relations ?? false;

  function setRelations(next: boolean) {
    if (next === relations) return;
    const key = sessionKey ?? randomUUID();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(thread),
      search: next ? { view: "relations" } : {},
      hash: true,
      state: (previous) => ({ ...previous, threadLineageSession: key }),
      replace: true,
      resetScroll: false,
    });
  }

  function openThread(threadId: ThreadId) {
    if (threadId === thread.threadId) {
      setRelations(false);
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: thread.environmentId, threadId },
    });
  }

  return { relations, sessionKey: sessionKey ?? threadKey, setRelations, openThread };
}
