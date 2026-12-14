import type { ThreadId } from "@t3tools/contracts";
import type { CanvasView } from "~/lib/canvasView";
import type { LineageFilter } from "./ThreadLineageCanvasGraph";

export type LineageSessionState = {
  focus: ThreadId | null;
  branch: ThreadId | null;
  preview: boolean;
  filter: LineageFilter;
  collapsed: ReadonlySet<ThreadId>;
  limits: Readonly<Record<string, number>>;
  budget: number;
};

export const NODE_PAGE = 150;
export const EMPTY_FILTER: LineageFilter = { query: "", status: "all" };

export type LineageView = CanvasView;

type Session = {
  state: LineageSessionState;
  pages: number;
  views: Record<string, LineageView>;
};
const sessions = new Map<string, Session>();
const MAX_SESSIONS = 20;

export function getLineageSession(key: string | undefined): Session {
  const existing = key ? sessions.get(key) : undefined;
  if (existing && key) {
    sessions.delete(key);
    sessions.set(key, existing);
    return existing;
  }
  const session: Session = {
    pages: 1,
    state: {
      focus: null,
      branch: null,
      preview: false,
      filter: EMPTY_FILTER,
      collapsed: new Set(),
      limits: {},
      budget: NODE_PAGE,
    },
    views: {},
  };
  if (key) {
    sessions.set(key, session);
    if (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest) sessions.delete(oldest);
    }
  }
  return session;
}

export function setLineageSessionState(key: string | undefined, state: LineageSessionState) {
  if (key) getLineageSession(key).state = state;
}

export function saveLineageView(key: string | undefined, groupId: string, view: LineageView) {
  if (key) getLineageSession(key).views[groupId] = view;
}

export function getLineageView(key: string | undefined, groupId: string) {
  return key ? getLineageSession(key).views[groupId] : undefined;
}
