import type { ProjectThreadLineageNode, ThreadId } from "@t3tools/contracts";

export const LINEAGE_NODE_WIDTH = 270;
export const LINEAGE_NODE_HEIGHT = 120;
const LINEAGE_MORE_HEIGHT = 40;
const COLUMN_GAP = 80;
const ROW_GAP = 20;
const ROOT_GAP = 32;

export interface LineageTreeItem {
  readonly node: ProjectThreadLineageNode;
  readonly children: readonly LineageTreeItem[];
  readonly hidden: number;
}

export interface LineageCanvasItem {
  readonly id: string;
  readonly threadId: ThreadId | null;
  readonly parentId: ThreadId | null;
  readonly hidden: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface LineageCanvasEdge {
  readonly id: string;
  readonly from: ThreadId;
  readonly to: string;
  readonly relationship?: ProjectThreadLineageNode["relationship"];
}

/** Fixed pitch per depth keeps bands disjoint, so centers never collide in a column. */
export function layoutLineageCanvas(tree: readonly LineageTreeItem[]) {
  const items: LineageCanvasItem[] = [];
  const edges: LineageCanvasEdge[] = [];
  let cursor = 0;

  function place(item: LineageTreeItem, depth: number, parentId: ThreadId | null): number {
    const x = depth * (LINEAGE_NODE_WIDTH + COLUMN_GAP);
    const centers: number[] = [];
    for (const child of item.children) {
      centers.push(place(child, depth + 1, item.node.threadId));
      edges.push({
        id: `${item.node.threadId}:${child.node.threadId}`,
        from: item.node.threadId,
        to: child.node.threadId,
        relationship: child.node.relationship,
      });
    }
    if (item.hidden > 0) {
      const moreId = `${item.node.threadId}:more`;
      const center = cursor + LINEAGE_NODE_HEIGHT / 2;
      items.push({
        id: moreId,
        threadId: null,
        parentId: item.node.threadId,
        hidden: item.hidden,
        x: x + LINEAGE_NODE_WIDTH + COLUMN_GAP,
        y: center - LINEAGE_MORE_HEIGHT / 2,
        width: LINEAGE_NODE_WIDTH,
        height: LINEAGE_MORE_HEIGHT,
      });
      edges.push({ id: `${item.node.threadId}:${moreId}`, from: item.node.threadId, to: moreId });
      centers.push(center);
      cursor += LINEAGE_NODE_HEIGHT + ROW_GAP;
    }
    let center: number;
    if (centers.length > 0) {
      center = (centers[0]! + centers[centers.length - 1]!) / 2;
    } else {
      center = cursor + LINEAGE_NODE_HEIGHT / 2;
      cursor += LINEAGE_NODE_HEIGHT + ROW_GAP;
    }
    items.push({
      id: item.node.threadId,
      threadId: item.node.threadId,
      parentId,
      hidden: 0,
      x,
      y: center - LINEAGE_NODE_HEIGHT / 2,
      width: LINEAGE_NODE_WIDTH,
      height: LINEAGE_NODE_HEIGHT,
    });
    return center;
  }

  const independent = tree.filter((root) => root.children.length === 0 && root.hidden === 0);
  for (const root of tree) {
    if (independent.length > 1 && root.children.length === 0 && root.hidden === 0) continue;
    place(root, 0, null);
    cursor += ROOT_GAP;
  }
  if (independent.length > 1) {
    const columns = Math.ceil(Math.sqrt(independent.length));
    for (let index = 0; index < independent.length; index++) {
      const root = independent[index]!;
      items.push({
        id: root.node.threadId,
        threadId: root.node.threadId,
        parentId: null,
        hidden: 0,
        x: (index % columns) * (LINEAGE_NODE_WIDTH + COLUMN_GAP),
        y: cursor + Math.floor(index / columns) * (LINEAGE_NODE_HEIGHT + ROW_GAP),
        width: LINEAGE_NODE_WIDTH,
        height: LINEAGE_NODE_HEIGHT,
      });
    }
  }

  return {
    items,
    edges,
    width: Math.max(0, ...items.map((item) => item.x + item.width)),
    height: Math.max(0, ...items.map((item) => item.y + item.height)),
  };
}

export function edgePath(
  edge: LineageCanvasEdge,
  items: readonly LineageCanvasItem[] | ReadonlyMap<string, LineageCanvasItem>,
) {
  const byId = Array.isArray(items)
    ? new Map(items.map((item) => [item.id, item]))
    : (items as ReadonlyMap<string, LineageCanvasItem>);
  const from = byId.get(edge.from);
  const to = byId.get(edge.to);
  if (!from || !to) return null;
  const x1 = from.x + from.width;
  const y1 = from.y + from.height / 2;
  const x2 = to.x;
  const y2 = to.y + to.height / 2;
  const bend = Math.max(24, (x2 - x1) / 2);
  return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
}
