import { ThreadId, type ProjectThreadLineageNode } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  LINEAGE_NODE_HEIGHT,
  LINEAGE_NODE_WIDTH,
  layoutLineageCanvas,
  type LineageTreeItem,
} from "./ThreadLineageCanvasLayout";

const node = (id: string): ProjectThreadLineageNode => ({
  threadId: ThreadId.make(id),
  title: id,
  parentThreadId: null,
  relationship: null,
  sourceUnavailable: false,
  tags: [],
  visibilityParentThreadId: null,
  visibilitySourceUnavailable: false,
  archived: false,
  worktree: false,
  running: false,
  createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
});

const item = (id: string, children: LineageTreeItem[] = [], hidden = 0): LineageTreeItem => ({
  node: node(id),
  children,
  hidden,
});

const centerY = (item: { y: number; height: number }) => item.y + item.height / 2;

describe("thread lineage canvas layout", () => {
  it("puts forks in the next column and centers the source between them", () => {
    const layout = layoutLineageCanvas([item("root", [item("first"), item("second")])]);
    const byId = new Map(layout.items.map((entry) => [entry.id, entry]));
    const root = byId.get("root")!;
    const first = byId.get("first")!;
    const second = byId.get("second")!;
    expect(root.x).toBe(0);
    expect(first.x).toBe(LINEAGE_NODE_WIDTH + 80);
    expect(second.y).toBeGreaterThan(first.y);
    expect(second.y - first.y).toBeGreaterThanOrEqual(LINEAGE_NODE_HEIGHT);
    expect(centerY(root)).toBeCloseTo((centerY(first) + centerY(second)) / 2);
    expect(layout.width).toBe(LINEAGE_NODE_WIDTH * 2 + 80);
    expect(layout.edges.map((edge) => [edge.from, edge.to])).toEqual([
      ["root", "first"],
      ["root", "second"],
    ]);
  });

  it("places a hidden branch chip after the visible children", () => {
    const layout = layoutLineageCanvas([item("root", [item("first")], 4)]);
    const chip = layout.items.find((entry) => entry.id === "root:more")!;
    const first = layout.items.find((entry) => entry.id === "first")!;
    expect(chip.threadId).toBeNull();
    expect(chip.hidden).toBe(4);
    expect(chip.x).toBe(first.x);
    expect(chip.y).toBeGreaterThan(first.y);
    expect(layout.edges.some((edge) => edge.to === "root:more")).toBe(true);
  });

  it("keeps separate roots apart and never overlaps nodes in one column", () => {
    const layout = layoutLineageCanvas([
      item("root", [item("left"), item("right", [item("deep")])]),
      item("other"),
    ]);
    const columns = new Map<number, typeof layout.items>();
    for (const entry of layout.items) {
      columns.set(entry.x, [...(columns.get(entry.x) ?? []), entry]);
    }
    for (const entries of columns.values()) {
      const sorted = [...entries].sort((a, b) => a.y - b.y);
      for (let index = 1; index < sorted.length; index++) {
        expect(sorted[index]!.y).toBeGreaterThanOrEqual(
          sorted[index - 1]!.y + sorted[index - 1]!.height,
        );
      }
    }
    const other = layout.items.find((entry) => entry.id === "other")!;
    expect(other.y).toBeGreaterThan(layout.items.find((entry) => entry.id === "deep")!.y);
  });
});
