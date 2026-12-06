import type { ThreadId } from "@t3tools/contracts";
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

type Session = {
  state: LineageSessionState;
  positions: Record<string, { left: number; top: number }>;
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
    positions: {},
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

export function saveLineagePosition(
  key: string | undefined,
  groupId: ThreadId,
  left: number,
  top: number,
) {
  if (key) getLineageSession(key).positions[groupId] = { left, top };
}

export function getLineagePosition(key: string | undefined, groupId: ThreadId) {
  return key ? getLineageSession(key).positions[groupId] : undefined;
}
