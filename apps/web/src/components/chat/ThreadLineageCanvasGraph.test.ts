import { ThreadId, type ProjectThreadLineageNode } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  buildLineageGraph,
  findLineageGroup,
  lineageBranchKey,
  lineagePath,
  revealLineageFocus,
  visibleLineageChildren,
} from "./ThreadLineageCanvasGraph";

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
  it("groups by actual connections and preserves the focused path through collapsed and paged branches", () => {
    const root = node("root", null, null);
    const forks = Array.from({ length: 15 }, (_, i) => node(`fork-${i}`, "root"));
    const agent = node("agent", "fork-14", "subagent");
    const independent = node("independent", null, null);
    const graph = buildLineageGraph([root, ...forks, agent, independent]);
    expect(graph.groups.map((group) => group.nodes.length)).toEqual([17, 1]);
    const path = lineagePath(agent.threadId, graph.byId);
    const shown = visibleLineageChildren(
      graph.children.get(root.threadId)!,
      root.threadId,
      agent.threadId,
      path,
      {},
      3,
    );
    expect(shown.map((entry) => entry.threadId)).toEqual([
      forks[0]!.threadId,
      forks[1]!.threadId,
      forks[2]!.threadId,
      forks[14]!.threadId,
    ]);
    const shownAgent = visibleLineageChildren(
      [agent],
      forks[14]!.threadId,
      agent.threadId,
      path,
      { [lineageBranchKey(forks[14]!.threadId, "subagent")]: false },
      3,
    );
    expect(shownAgent).toEqual([agent]);
    const rootPath = lineagePath(root.threadId, graph.byId);
    expect(
      visibleLineageChildren([agent], forks[14]!.threadId, root.threadId, rootPath, {}, 3),
    ).toEqual([]);
  });

  it("keeps prior reveals and explicit collapses when focus changes, and finds a group after its root arrives", () => {
    const root = node("root", null, null);
    const first = node("first", "root");
    const sibling = node("sibling", "root");
    const child = node("child", "first");
    const graph = buildLineageGraph([root, first, sibling, child]);
    const initially = { [lineageBranchKey(first.threadId, "fork")]: false };
    const disclosure = revealLineageFocus(sibling.threadId, first.threadId, graph.byId, initially);
    expect(disclosure[lineageBranchKey(root.threadId, "fork")]).toBe(true);
    expect(disclosure[lineageBranchKey(first.threadId, "fork")]).toBe(false);
    expect(disclosure[lineageBranchKey(sibling.threadId, "fork")]).toBe(true);
    expect(
      visibleLineageChildren(
        [child],
        first.threadId,
        sibling.threadId,
        lineagePath(sibling.threadId, graph.byId),
        disclosure,
        12,
      ),
    ).toEqual([]);
    expect(
      visibleLineageChildren(
        [child],
        first.threadId,
        child.threadId,
        lineagePath(child.threadId, graph.byId),
        disclosure,
        12,
      ),
    ).toEqual([child]);
    const partial = buildLineageGraph([first, child]);
    const merged = buildLineageGraph([root, first, sibling, child]);
    expect(findLineageGroup(merged.groups, partial.groups[0]!.id)?.id).toBe(root.threadId);
  });
});
