import { ThreadId, type ProjectThreadLineageNode } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  BRANCH_PAGE,
  buildLineageGraph,
  lineagePath,
  lineageTree,
} from "./ThreadLineageCanvasGraph";
import { EMPTY_FILTER, NODE_PAGE } from "./ThreadLineageCanvasSession";

const node = (
  id: string,
  parent: string | null,
  relationship: ProjectThreadLineageNode["relationship"] = "fork",
): ProjectThreadLineageNode => ({
  threadId: ThreadId.make(id),
  title: id,
  parentThreadId: parent ? ThreadId.make(parent) : null,
  relationship,
  sourceUnavailable: false,
  tags: [],
  visibilityParentThreadId: null,
  visibilitySourceUnavailable: false,
  archived: false,
  worktree: false,
  running: false,
  createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
});

describe("thread lineage graph", () => {
  const root = node("root", null, null);
  const forks = Array.from({ length: 15 }, (_, i) => node(`fork-${i}`, "root"));
  const agent = { ...node("agent", "fork-14", "subagent"), running: true };
  const side = node("aside", "fork-14", "sideChat");
  const independent = node("independent", null, null);
  const all = [root, ...forks, agent, side, independent];

  it("keeps separate roots and reveals the focused path through collapsed, paged and budget-limited branches", () => {
    const graph = buildLineageGraph(all, null, EMPTY_FILTER);
    expect(graph.roots).toEqual([root, independent]);
    const path = lineagePath(agent.threadId, graph.byId);
    const { tree, truncated } = lineageTree(graph, path, new Set([root.threadId]), {}, 1);
    expect(truncated).toBe(true);
    expect(tree[0]!.children.map((child) => child.node)).toEqual([forks[14]]);
    expect(tree[0]!.children[0]!.children.map((child) => child.node)).toEqual([agent]);
    const visible = lineageTree(graph, path, new Set(), {}, NODE_PAGE).tree[0]!;
    expect(visible.children).toHaveLength(BRANCH_PAGE + 1);
    expect(visible.hidden).toBe(2);
    const expanded = lineageTree(graph, path, new Set(), { root: BRANCH_PAGE * 2 }, NODE_PAGE);
    expect(expanded.tree[0]!.children.map((child) => child.node)).toEqual(forks);
    expect(expanded.tree[0]!.hidden).toBe(0);
  });

  it("keeps the ancestors and descendants of a branch, but never its siblings; reconnects late parents", () => {
    const anchor = forks[14]!.threadId;
    const partial = buildLineageGraph([agent, forks[14]!], anchor, EMPTY_FILTER);
    expect(partial.roots).toEqual([forks[14]]);
    const graph = buildLineageGraph(all, anchor, EMPTY_FILTER);
    expect(graph.roots).toEqual([root]);
    expect(graph.matches).toEqual([root, forks[14], agent, side]);
  });

  it("counts only hits while retaining their ancestry through collapsed branches", () => {
    const graph = buildLineageGraph(all, null, { query: "AGE", status: "running" });
    expect(graph.matches).toEqual([agent]);
    const { tree } = lineageTree(
      graph,
      lineagePath(agent.threadId, graph.byId),
      new Set([root.threadId]),
      {},
      NODE_PAGE,
    );
    expect(tree[0]!.node).toBe(root);
    expect(tree[0]!.children[0]!.children.map((item) => item.node)).toEqual([agent]);
    expect(buildLineageGraph(all, null, { query: "agent", status: "idle" }).roots).toEqual([]);
  });
});
