import type { ProjectThreadLineageNode, ThreadId } from "@t3tools/contracts";
import type { LineageTreeItem } from "./ThreadLineageCanvasLayout";

export function lineageStatus(node: ProjectThreadLineageNode) {
  if (node.archived) return "archived";
  return node.facts?.status ?? (node.running ? "running" : "idle");
}

export type LineageFilter = {
  query: string;
  status: "all" | ReturnType<typeof lineageStatus>;
};

export const BRANCH_PAGE = 12;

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

function indexChildren(nodes: readonly ProjectThreadLineageNode[]) {
  const children = new Map<ThreadId, ProjectThreadLineageNode[]>();
  for (const node of nodes) {
    if (!node.parentThreadId || node.parentThreadId === node.threadId) continue;
    const siblings = children.get(node.parentThreadId) ?? [];
    siblings.push(node);
    children.set(node.parentThreadId, siblings);
  }
  return children;
}

export function buildLineageGraph(
  nodes: readonly ProjectThreadLineageNode[],
  branch: ThreadId | null,
  filter: LineageFilter,
) {
  const byId = new Map(nodes.map((node) => [node.threadId, node]));
  let scope = nodes;
  if (branch && byId.has(branch)) {
    const included = lineagePath(branch, byId);
    const children = indexChildren(nodes);
    const queue = [branch];
    for (const id of queue) {
      for (const child of children.get(id) ?? []) {
        if (included.has(child.threadId)) continue;
        included.add(child.threadId);
        queue.push(child.threadId);
      }
    }
    scope = nodes.filter((node) => included.has(node.threadId));
  }
  const query = filter.query.trim().toLowerCase();
  const filtering = query !== "" || filter.status !== "all";
  const matches = filtering
    ? scope.filter((node) => {
        if (filter.status !== "all" && lineageStatus(node) !== filter.status) return false;
        if (!query) return true;
        const facts = node.facts;
        return [
          node.title,
          ...node.tags,
          facts?.model,
          facts?.provider,
          facts?.preview,
          facts?.lastUserMessage,
          facts?.lastAssistantMessage,
          facts?.handoff?.from,
          facts?.handoff?.to,
        ].some((text) => text?.toLowerCase().includes(query));
      })
    : scope;
  const included = new Set<ThreadId>();
  const roots: ProjectThreadLineageNode[] = [];
  // Keep the path to each hit, including a temporary root if its parent is on another page.
  for (const match of matches) {
    let current = match;
    const path = new Set<ThreadId>();
    while (!included.has(current.threadId)) {
      included.add(current.threadId);
      path.add(current.threadId);
      const parent = current.parentThreadId && byId.get(current.parentThreadId);
      if (!parent || path.has(parent.threadId)) {
        roots.push(current);
        break;
      }
      current = parent;
    }
  }
  const children = indexChildren(scope.filter((node) => included.has(node.threadId)));
  return { byId, roots, children, matches, filtering, included };
}

export function lineageTree(
  graph: ReturnType<typeof buildLineageGraph>,
  path: ReadonlySet<ThreadId>,
  collapsed: ReadonlySet<ThreadId>,
  limits: Readonly<Record<string, number>>,
  budget: number,
) {
  const visited = new Set<ThreadId>();
  let truncated = false;
  function visit(node: ProjectThreadLineageNode): LineageTreeItem[] {
    const id = node.threadId;
    if (visited.has(id)) return [];
    if (visited.size >= budget && !path.has(id)) {
      truncated = true;
      return [];
    }
    visited.add(id);
    const children = graph.children.get(id) ?? [];
    const expanded = graph.filtering || !collapsed.has(id);
    const limit = limits[id] ?? BRANCH_PAGE;
    const shown = children.filter(
      (child, index) => (expanded && index < limit) || path.has(child.threadId),
    );
    return [
      {
        node,
        children: shown.flatMap(visit),
        hidden: expanded ? children.length - shown.length : 0,
      },
    ];
  }
  return { tree: graph.roots.flatMap(visit), truncated };
}
