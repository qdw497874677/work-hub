import type { ThreadId } from "@t3tools/contracts";
import type { CanvasView } from "~/lib/canvasView";
import type { LineageDisclosure } from "./ThreadLineageCanvasGraph";

export type LineageGroupState = {
  focus: ThreadId;
  disclosure: LineageDisclosure;
  limits: Readonly<Record<string, number>>;
  budget: number;
};

export type LineageSessionState = {
  selectedId: ThreadId | null;
  groups: Record<string, LineageGroupState>;
  groupLimit: number;
};

export type LineageView = CanvasView;

type Session = {
  state: LineageSessionState;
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
    state: { selectedId: null, groups: {}, groupLimit: 20 },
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

export function saveLineageView(key: string | undefined, groupId: ThreadId, view: LineageView) {
  if (key) getLineageSession(key).views[groupId] = view;
}

export function getLineageView(key: string | undefined, groupId: ThreadId) {
  return key ? getLineageSession(key).views[groupId] : undefined;
}
