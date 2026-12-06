import type { ProjectThreadLineageNode, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CrosshairIcon, GitForkIcon, MaximizeIcon, MinusIcon, PlusIcon } from "lucide-react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  fitCanvasView,
  nextCanvasRect,
  zoomCanvasView,
  type CanvasDirection,
} from "~/lib/canvasView";
import { cn } from "~/lib/utils";
import {
  buildLineageGraph,
  findLineageGroup,
  lineageBranchKey,
  lineagePath,
  revealLineageFocus,
  visibleLineageChildren,
} from "./ThreadLineageCanvasGraph";
import { edgePath, layoutLineageCanvas, type LineageTreeItem } from "./ThreadLineageCanvasLayout";
import { ThreadLineageNodeCard } from "./ThreadLineageNodeCard";
import {
  getLineageSession,
  getLineageView,
  saveLineageView,
  setLineageSessionState,
  type LineageGroupState,
  type LineageSessionState,
  type LineageView,
} from "./ThreadLineageCanvasSession";

type Relation = "fork" | "subagent" | "sideChat";
type GroupState = LineageGroupState;
const PAGE = 12;
const GROUP_PAGE = 20;
const NODE_PAGE = 150;

function RelationName({ relation }: { relation: Relation }) {
  if (relation === "subagent") return <T>Agents</T>;
  if (relation === "sideChat") return <T>Side chats</T>;
  return <T>Forks</T>;
}

function makeTree(
  roots: readonly ProjectThreadLineageNode[],
  children: ReadonlyMap<ThreadId, ProjectThreadLineageNode[]>,
  state: LineageGroupState,
  path: ReadonlySet<ThreadId>,
) {
  let remaining = state.budget;
  let truncated = false;
  const visited = new Set<ThreadId>();
  function visit(node: ProjectThreadLineageNode): LineageTreeItem | null {
    if (visited.has(node.threadId)) return null;
    if (remaining <= 0 && !path.has(node.threadId)) {
      truncated = true;
      return null;
    }
    visited.add(node.threadId);
    remaining--;
    const all = children.get(node.threadId) ?? [];
    const shown = visibleLineageChildren(
      all,
      node.threadId,
      state.focus,
      path,
      state.disclosure,
      state.limits[node.threadId] ?? PAGE,
    );
    const descendants = shown.flatMap((child) => {
      const item = visit(child);
      return item ? [item] : [];
    });
    return {
      node,
      children: descendants,
      hidden: Math.max(
        0,
        all.filter((child) => {
          if (path.has(child.threadId)) return true;
          return (
            state.disclosure[lineageBranchKey(node.threadId, child.relationship ?? "fork")] ??
            ((child.relationship ?? "fork") === "fork" && path.has(node.threadId))
          );
        }).length - shown.length,
      ),
    };
  }
  return {
    tree: roots.flatMap((root) => {
      const item = visit(root);
      return item ? [item] : [];
    }),
    truncated,
  };
}

const ARROW_ROVE: Record<string, CanvasDirection> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
};

function LineageCanvasSurface({
  groupId,
  sessionKey,
  layout,
  path,
  centerRequest,
  renderThread,
  onShowMore,
  truncated,
}: {
  groupId: ThreadId;
  sessionKey: string | undefined;
  layout: ReturnType<typeof layoutLineageCanvas>;
  path: ReadonlySet<ThreadId>;
  centerRequest: { threadId: ThreadId; nonce: number } | null;
  renderThread: (threadId: ThreadId) => ReactNode;
  onShowMore: () => void;
  truncated: boolean;
}) {
  const gt = useGT();
  const frame = useRef<HTMLDivElement | null>(null);
  const layer = useRef<HTMLDivElement | null>(null);
  const view = useRef<LineageView>({ x: 0, y: 0, scale: 1 });
  const drag = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    x: number;
    y: number;
    moved: boolean;
  } | null>(null);
  const appliedCenter = useRef(0);
  const framed = useRef(false);

  function applyView(next: LineageView, persist: boolean) {
    view.current = next;
    if (layer.current)
      layer.current.style.transform = `translate3d(${next.x}px, ${next.y}px, 0) scale(${next.scale})`;
    const element = frame.current;
    if (element) {
      element.style.backgroundSize = `${24 * next.scale}px ${24 * next.scale}px`;
      element.style.backgroundPosition = `${next.x}px ${next.y}px`;
    }
    if (persist) saveLineageView(sessionKey, groupId, next);
  }

  function fit(persist: boolean) {
    const element = frame.current;
    if (!element) return;
    const { width, height } = element.getBoundingClientRect();
    applyView(fitCanvasView(layout, { width, height }), persist);
  }

  function zoomBy(factor: number) {
    const element = frame.current;
    if (!element) return;
    const { width, height } = element.getBoundingClientRect();
    applyView(zoomCanvasView(view.current, factor, { x: width / 2, y: height / 2 }), true);
  }

  function centerOn(threadId: ThreadId) {
    const element = frame.current;
    const item = layer.current?.querySelector<HTMLElement>(
      `[data-lineage-id="${CSS.escape(threadId)}"]`,
    );
    if (!element || !item) return;
    const { width, height } = element.getBoundingClientRect();
    const { scale } = view.current;
    applyView(
      {
        scale,
        x: width / 2 - (item.offsetLeft + item.offsetWidth / 2) * scale,
        y: height / 2 - (item.offsetTop + item.offsetHeight / 2) * scale,
      },
      true,
    );
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Frames the saved view or the whole graph once the canvas has a size.
  useLayoutEffect(() => {
    if (framed.current) return;
    framed.current = true;
    const saved = getLineageView(sessionKey, groupId);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Framing is keyed on the group and content size, not on the view helpers.
    if (saved) applyView(saved, false);
    else fit(false);
  }, [groupId, layout.width, layout.height, sessionKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Recenters after the header's locate action, including after a group switch.
  useLayoutEffect(() => {
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Recentering is keyed on the request and content size.
    if (!centerRequest || centerRequest.nonce === appliedCenter.current) return;
    appliedCenter.current = centerRequest.nonce;
    centerOn(centerRequest.threadId);
  }, [centerRequest, layout.width, layout.height]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- React registers wheel listeners as passive, so the canvas listens natively to stop the page zooming on a pinch.
  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      // A pinch or Ctrl/Cmd + wheel zooms the canvas; plain scrolling stays the page's.
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The listener reads the current view and viewport, and is replaced only when the group changes.
      applyView(
        zoomCanvasView(view.current, Math.exp(-event.deltaY * 0.01), {
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
        }),
        true,
      );
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [groupId, sessionKey]);

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    const target = event.target;
    const element = frame.current;
    if (!element || !(target instanceof Element)) return;
    if (target.closest("[data-lineage-node], [data-lineage-control]")) return;
    element.setPointerCapture(event.pointerId);
    drag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      x: view.current.x,
      y: view.current.y,
      moved: false,
    };
    element.dataset.dragging = "true";
    event.preventDefault();
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const state = drag.current;
    if (!state || state.pointerId !== event.pointerId) return;
    const dx = event.clientX - state.startX;
    const dy = event.clientY - state.startY;
    if (!state.moved && Math.hypot(dx, dy) > 3) state.moved = true;
    if (state.moved)
      applyView({ x: state.x + dx, y: state.y + dy, scale: view.current.scale }, false);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      zoomBy(1.25);
      return;
    }
    if (event.key === "-" || event.key === "_") {
      event.preventDefault();
      zoomBy(0.8);
      return;
    }
    if (event.key === "0") {
      event.preventDefault();
      fit(true);
      return;
    }
    const direction = ARROW_ROVE[event.key];
    const from = (event.target as HTMLElement).closest<HTMLElement>("[data-lineage-node]");
    if (direction === undefined || from === null) return;
    event.preventDefault();
    const next = nextCanvasRect(itemRects, from.dataset.lineageId ?? "", direction);
    if (next === null) return;
    layer.current
      ?.querySelector<HTMLElement>(`[data-lineage-id="${CSS.escape(next)}"] [data-lineage-title]`)
      ?.focus({ preventScroll: true });
    reveal(next);
  }

  function reveal(itemId: string) {
    const element = frame.current;
    const item = layout.items.find((candidate) => candidate.id === itemId);
    if (!element || !item) return;
    const { width, height } = element.getBoundingClientRect();
    const { x, y, scale } = view.current;
    const left = item.x * scale + x;
    const top = item.y * scale + y;
    if (
      left >= 0 &&
      top >= 0 &&
      left + item.width * scale <= width &&
      top + item.height * scale <= height
    )
      return;
    applyView(
      {
        scale,
        x: width / 2 - (item.x + item.width / 2) * scale,
        y: height / 2 - (item.y + item.height / 2) * scale,
      },
      true,
    );
  }

  function endDrag(event: PointerEvent<HTMLDivElement>) {
    const state = drag.current;
    if (!state || state.pointerId !== event.pointerId) return;
    drag.current = null;
    if (frame.current) delete frame.current.dataset.dragging;
    if (state.moved) applyView(view.current, true);
  }

  const arrowId = useId();
  const threadIds = new Map(layout.items.map((item) => [item.id, item.threadId]));
  const itemRects = new Map(
    layout.items
      .filter((item) => item.threadId !== null)
      .map((item) => [item.id, { x: item.x, y: item.y, width: item.width, height: item.height }]),
  );

  return (
    <div
      ref={frame}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      className="relative min-h-0 min-w-0 flex-1 cursor-grab touch-none overflow-hidden overscroll-contain bg-background/50 select-none data-dragging:cursor-grabbing"
      style={{
        backgroundImage: "radial-gradient(circle, var(--border) 1px, transparent 1.5px)",
        backgroundSize: "24px 24px",
        backgroundPosition: "0px 0px",
      }}
      aria-label={gt`Thread relationship canvas`}
    >
      <div
        ref={layer}
        className="absolute top-0 left-0 origin-top-left will-change-transform"
        style={{ transform: "translate3d(0, 0, 0) scale(1)" }}
      >
        <svg
          width={Math.max(layout.width, 1)}
          height={Math.max(layout.height, 1)}
          className="pointer-events-none absolute top-0 left-0 overflow-visible"
          aria-hidden="true"
        >
          <defs>
            <marker
              id={`${arrowId}-idle`}
              viewBox="0 0 8 8"
              refX="7"
              refY="4"
              markerWidth="5"
              markerHeight="5"
              orient="auto"
            >
              <path d="M0,0 L8,4 L0,8 Z" className="fill-border" />
            </marker>
            <marker
              id={`${arrowId}-active`}
              viewBox="0 0 8 8"
              refX="7"
              refY="4"
              markerWidth="5"
              markerHeight="5"
              orient="auto"
            >
              <path d="M0,0 L8,4 L0,8 Z" className="fill-primary/70" />
            </marker>
          </defs>
          {layout.edges.map((edge) => {
            const fromId = threadIds.get(edge.to);
            const active =
              path.has(edge.from) && fromId !== null && fromId !== undefined && path.has(fromId);
            const d = edgePath(edge, layout.items);
            return (
              <path
                key={edge.id}
                d={d ?? undefined}
                fill="none"
                strokeWidth={active ? 2 : 1.5}
                markerEnd={`url(#${arrowId}-${active ? "active" : "idle"})`}
                className={active ? "stroke-primary/70" : "stroke-border"}
              />
            );
          })}
        </svg>
        {layout.items.map((item) => (
          <div
            key={item.id}
            data-lineage-node="true"
            data-lineage-id={item.id}
            className="absolute"
            onFocus={() => {
              if (item.threadId) reveal(item.id);
            }}
            style={{
              left: item.x,
              top: item.y,
              width: item.width,
              height: item.height,
            }}
          >
            {item.threadId ? (
              renderThread(item.threadId)
            ) : (
              <Button size="sm" variant="outline" className="h-full w-full" onClick={onShowMore}>
                <T>Show more</T> ({item.hidden})
              </Button>
            )}
          </div>
        ))}
      </div>

      <div
        data-lineage-control="true"
        className="absolute right-3 bottom-3 flex items-center gap-1 rounded-lg border border-border/60 bg-popover/90 p-0.5 shadow-xs/5"
      >
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Zoom out`}
          onClick={() => zoomBy(0.8)}
        >
          <MinusIcon />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Zoom in`}
          onClick={() => zoomBy(1.25)}
        >
          <PlusIcon />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Fit to view`}
          onClick={() => fit(true)}
        >
          <MaximizeIcon />
        </Button>
      </div>

      {truncated && (
        <div data-lineage-control="true" className="absolute bottom-3 left-3">
          <Button variant="outline" size="sm" onClick={onShowMore}>
            <T>Show more threads</T>
          </Button>
        </div>
      )}
    </div>
  );
}

export function ThreadLineageCanvas({
  activeThreadId,
  nodes,
  onOpenThread,
  onRefresh,
  refreshing = false,
  sessionKey,
}: {
  activeThreadId: ThreadId;
  nodes: readonly ProjectThreadLineageNode[];
  onOpenThread: (threadId: ThreadId) => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  sessionKey?: string;
}) {
  const gt = useGT();
  const graph = buildLineageGraph(nodes);
  const activeGroup = findLineageGroup(graph.groups, activeThreadId);
  const [sessionState, setSessionState] = useState<LineageSessionState>(
    () => getLineageSession(sessionKey).state,
  );
  const { selectedId, groups: states, groupLimit } = sessionState;
  const [centerRequest, setCenterRequest] = useState<{
    threadId: ThreadId;
    nonce: number;
  } | null>(null);
  const centerNonce = useRef(0);
  const group =
    findLineageGroup(graph.groups, selectedId) ??
    findLineageGroup(graph.groups, selectedId ? (states[selectedId]?.focus ?? null) : null) ??
    activeGroup ??
    graph.groups[0];
  if (!group) {
    return (
      <div className="p-6 text-sm text-muted-foreground">
        <T>No threads to show.</T>
      </div>
    );
  }
  const stateKey =
    selectedId &&
    (findLineageGroup([group], selectedId) ||
      findLineageGroup([group], states[selectedId]?.focus ?? null))
      ? selectedId
      : (group.nodes.find((node) => Object.hasOwn(states, node.threadId))?.threadId ?? group.id);
  const state = states[stateKey] ??
    states[group.id] ?? {
      focus: group.nodes.some((node) => node.threadId === activeThreadId)
        ? activeThreadId
        : group.roots[0]!.threadId,
      disclosure: {},
      limits: {},
      budget: NODE_PAGE,
    };
  const focus = group.nodes.some((node) => node.threadId === state.focus)
    ? state.focus
    : group.roots[0]!.threadId;
  const current = { ...state, focus };
  const path = lineagePath(focus, graph.byId);
  const { tree, truncated } = makeTree(group.roots, graph.children, current, path);
  const layout = layoutLineageCanvas(tree);
  const listed = graph.groups.filter(
    (item, index) => index < groupLimit || item.id === group.id || item.id === activeGroup?.id,
  );

  function commit(next: LineageSessionState) {
    setLineageSessionState(sessionKey, next);
    setSessionState(next);
  }
  function update(next: GroupState) {
    commit({ ...sessionState, selectedId: stateKey, groups: { ...states, [stateKey]: next } });
  }
  function selectGroup(id: ThreadId) {
    const target = graph.groups.find((item) => item.id === id);
    const savedKey = target?.nodes.find((node) => Object.hasOwn(states, node.threadId))?.threadId;
    commit({ ...sessionState, selectedId: savedKey ?? id });
  }
  function locate() {
    if (!group || !activeGroup) return;
    const targetKey =
      group.id === activeGroup.id
        ? stateKey
        : (activeGroup.nodes.find((node) => Object.hasOwn(states, node.threadId))?.threadId ??
          activeGroup.id);
    const old = states[targetKey];
    commit({
      ...sessionState,
      selectedId: targetKey,
      groups: {
        ...states,
        [targetKey]: {
          focus: activeThreadId,
          disclosure: revealLineageFocus(
            activeThreadId,
            old?.focus ?? activeThreadId,
            graph.byId,
            old?.disclosure ?? {},
          ),
          limits: old?.limits ?? {},
          budget: old?.budget ?? NODE_PAGE,
        },
      },
    });
    centerNonce.current += 1;
    setCenterRequest({ threadId: activeThreadId, nonce: centerNonce.current });
  }
  function renderThread(threadId: ThreadId) {
    const node = graph.byId.get(threadId);
    if (!node) return null;
    const all = graph.children.get(node.threadId) ?? [];
    const branches =
      all.length === 0 ? null : (
        <div className="mt-1 flex h-7 shrink-0 items-center gap-1 overflow-hidden border-t border-border/60 pt-1">
          {(["fork", "subagent", "sideChat"] as const).map((relation) => {
            const count = all.filter((child) => (child.relationship ?? "fork") === relation).length;
            if (!count) return null;
            const key = lineageBranchKey(node.threadId, relation);
            const expanded =
              current.disclosure[key] ?? (relation === "fork" && path.has(node.threadId));
            return (
              <Button
                key={relation}
                size="xs"
                variant="ghost-muted"
                aria-expanded={expanded}
                onClick={() =>
                  update({
                    ...current,
                    disclosure: { ...current.disclosure, [key]: !expanded },
                  })
                }
              >
                <span aria-hidden="true">{expanded ? "−" : "+"}</span>
                <RelationName relation={relation} /> {count}
              </Button>
            );
          })}
        </div>
      );
    return (
      <ThreadLineageNodeCard
        node={node}
        active={node.threadId === activeThreadId}
        focused={focus === node.threadId}
        onTitleClick={() => {
          if (focus === node.threadId && !node.archived) onOpenThread(node.threadId);
          else
            update({
              ...current,
              focus: node.threadId,
              disclosure: revealLineageFocus(node.threadId, focus, graph.byId, current.disclosure),
            });
        }}
        onOpen={() => onOpenThread(node.threadId)}
        branches={branches}
        tabStop={focus === node.threadId}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-background">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="flex items-center gap-2 text-sm font-medium">
          <GitForkIcon className="size-4 text-muted-foreground" />
          <T>Thread relationships</T>
        </div>
        <div className="flex items-center gap-1">
          {onRefresh !== undefined && (
            <SharedTooltipTrigger
              label={<T>Refresh</T>}
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Refresh`}
                  disabled={refreshing}
                  onClick={onRefresh}
                />
              }
            >
              <RefreshIcon refreshing={refreshing} size="sm" />
            </SharedTooltipTrigger>
          )}
          <Button variant="outline" size="sm" onClick={locate} disabled={!activeGroup}>
            <CrosshairIcon />
            <T>Locate open conversation</T>
          </Button>
        </div>
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row">
        <aside
          aria-label={gt`Thread groups`}
          className="max-h-44 min-w-0 shrink-0 overflow-auto border-b border-border p-3 md:max-h-none md:w-56 md:border-r md:border-b-0"
        >
          <div className="mb-2 px-2 text-2xs font-semibold tracking-wider text-muted-foreground uppercase">
            <T>Thread groups</T>
          </div>
          <div className="flex gap-1 md:flex-col">
            {listed.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => selectGroup(item.id)}
                aria-current={item.id === group.id ? "true" : undefined}
                className={cn(
                  "w-36 shrink-0 cursor-pointer rounded-md px-2 py-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:w-auto",
                  item.id === group.id && "bg-accent",
                )}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-medium">{item.roots[0]?.title}</span>
                  {item.id === activeGroup?.id && (
                    <span
                      data-active-group-dot="true"
                      role="img"
                      aria-label={gt`Current conversation`}
                      className="size-1.5 shrink-0 rounded-full bg-primary"
                    />
                  )}
                </span>
              </button>
            ))}
            {graph.groups.length > listed.length && (
              <Button
                variant="ghost"
                size="xs"
                onClick={() => commit({ ...sessionState, groupLimit: groupLimit + GROUP_PAGE })}
              >
                <T>Show more groups</T>
              </Button>
            )}
          </div>
        </aside>
        <LineageCanvasSurface
          key={stateKey}
          groupId={stateKey}
          sessionKey={sessionKey}
          layout={layout}
          path={path}
          centerRequest={centerRequest}
          renderThread={renderThread}
          onShowMore={() => update({ ...current, budget: current.budget + NODE_PAGE })}
          truncated={truncated}
        />
      </div>
    </div>
  );
}
