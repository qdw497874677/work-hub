import type { ProjectThreadLineageNode, ThreadId } from "@t3tools/contracts";

export interface LineageGroup {
  id: ThreadId;
  roots: readonly ProjectThreadLineageNode[];
  nodes: readonly ProjectThreadLineageNode[];
}

export function buildLineageGraph(nodes: readonly ProjectThreadLineageNode[]) {
  const byId = new Map(nodes.map((node) => [node.threadId, node]));
  const children = new Map<ThreadId, ProjectThreadLineageNode[]>();
  const leaders = new Map(nodes.map((node) => [node.threadId, node.threadId]));
  function leader(id: ThreadId): ThreadId {
    let current = id;
    while (leaders.get(current) !== current) current = leaders.get(current) ?? current;
    let cursor = id;
    while (cursor !== current) {
      const next = leaders.get(cursor) ?? current;
      leaders.set(cursor, current);
      cursor = next;
    }
    return current;
  }
  for (const node of nodes) {
    if (
      !node.parentThreadId ||
      !byId.has(node.parentThreadId) ||
      node.parentThreadId === node.threadId
    )
      continue;
    const siblings = children.get(node.parentThreadId) ?? [];
    siblings.push(node);
    children.set(node.parentThreadId, siblings);
    const parentLeader = leader(node.parentThreadId);
    const childLeader = leader(node.threadId);
    if (parentLeader !== childLeader) leaders.set(childLeader, parentLeader);
  }
  const grouped = new Map<ThreadId, ProjectThreadLineageNode[]>();
  for (const node of nodes) {
    const key = leader(node.threadId);
    const group = grouped.get(key) ?? [];
    group.push(node);
    grouped.set(key, group);
  }
  const groups: LineageGroup[] = [...grouped.values()].map((members) => {
    const roots = members.filter(
      (node) =>
        !node.parentThreadId ||
        !byId.has(node.parentThreadId) ||
        node.parentThreadId === node.threadId,
    );
    const safeRoots = roots.length ? roots : members.slice(0, 1);
    return { id: safeRoots[0]!.threadId, roots: safeRoots, nodes: members };
  });
  return { byId, children, groups };
}

export function lineagePath(
  threadId: ThreadId,
  byId: ReadonlyMap<ThreadId, ProjectThreadLineageNode>,
) {
  const path = new Set<ThreadId>();
  let current = byId.get(threadId);
  while (current && !path.has(current.threadId)) {
    path.add(current.threadId);
    current = current.parentThreadId ? byId.get(current.parentThreadId) : undefined;
  }
  return path;
}

export type LineageDisclosure = Readonly<Record<string, boolean>>;

export function lineageBranchKey(id: ThreadId, relation: string) {
  return `${id}:${relation}`;
}

export function revealLineageFocus(
  focus: ThreadId,
  previousFocus: ThreadId,
  byId: ReadonlyMap<ThreadId, ProjectThreadLineageNode>,
  disclosure: LineageDisclosure,
) {
  const next = { ...disclosure };
  for (const id of lineagePath(previousFocus, byId)) {
    const key = lineageBranchKey(id, "fork");
    if (next[key] === undefined) next[key] = true;
  }
  const key = lineageBranchKey(focus, "fork");
  if (next[key] === undefined) next[key] = true;
  return next;
}

export function findLineageGroup(groups: readonly LineageGroup[], anchor: ThreadId | null) {
  return anchor
    ? groups.find((group) => group.nodes.some((node) => node.threadId === anchor))
    : undefined;
}

export function visibleLineageChildren(
  children: readonly ProjectThreadLineageNode[],
  parentId: ThreadId,
  focusId: ThreadId,
  path: ReadonlySet<ThreadId>,
  disclosure: LineageDisclosure,
  limit: number,
) {
  const eligible = children.filter((child) => {
    if (path.has(child.threadId)) return true;
    const relation = child.relationship ?? "fork";
    const expanded = disclosure[lineageBranchKey(parentId, relation)];
    return expanded ?? (relation === "fork" && (parentId === focusId || path.has(parentId)));
  });
  const first = new Set(eligible.slice(0, limit).map((node) => node.threadId));
  return eligible.filter((node) => first.has(node.threadId) || path.has(node.threadId));
}
