import type { ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { MaximizeIcon, MinusIcon, PlusIcon } from "lucide-react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { Button } from "../ui/button";
import { observeResize } from "~/lib/observeResize";
import {
  fitCanvasView,
  nextCanvasRect,
  zoomCanvasView,
  type CanvasDirection,
} from "~/lib/canvasView";
import { edgePath, layoutLineageCanvas } from "./ThreadLineageCanvasLayout";
import { getLineageView, saveLineageView, type LineageView } from "./ThreadLineageCanvasSession";

const ARROW_ROVE: Record<string, CanvasDirection> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
};

export function LineageCanvasSurface({
  groupId,
  focusId,
  onSelect,
  sessionKey,
  layout,
  path,
  centerRequest,
  renderThread,
  onShowMore,
  truncated,
}: {
  groupId: string;
  focusId: ThreadId;
  onSelect: (id: ThreadId) => void;
  sessionKey: string | undefined;
  layout: ReturnType<typeof layoutLineageCanvas>;
  path: ReadonlySet<ThreadId>;
  centerRequest: { threadId: ThreadId; nonce: number } | null;
  renderThread: (threadId: ThreadId) => ReactNode;
  onShowMore: (parentId: ThreadId | null) => void;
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
  const framed = useRef<{ sessionKey: string | undefined; groupId: string } | null>(null);
  const zoomLabel = useRef<HTMLSpanElement | null>(null);
  const miniViewport = useRef<SVGRectElement | null>(null);
  const manualView = useRef(false);
  const anchorPending = useRef(false);
  const onResize = useRef<((shrunk: boolean) => void) | null>(null);
  const previousGeometry = useRef<{
    x: number;
    y: number;
    focusId: ThreadId;
  } | null>(null);
  const itemsById = new Map(layout.items.map((item) => [item.id, item]));

  function applyView(next: LineageView, persist: boolean) {
    view.current = next;
    if (layer.current)
      layer.current.style.transform = `translate3d(${next.x}px, ${next.y}px, 0) scale(${next.scale})`;
    const element = frame.current;
    if (element) {
      element.style.backgroundSize = `${24 * next.scale}px ${24 * next.scale}px`;
      element.style.backgroundPosition = `${next.x}px ${next.y}px`;
    }
    if (zoomLabel.current) zoomLabel.current.textContent = `${Math.round(next.scale * 100)}%`;
    if (miniViewport.current && element) {
      miniViewport.current.setAttribute("x", String(-next.x / next.scale));
      miniViewport.current.setAttribute("y", String(-next.y / next.scale));
      miniViewport.current.setAttribute("width", String(element.clientWidth / next.scale));
      miniViewport.current.setAttribute("height", String(element.clientHeight / next.scale));
    }
    if (persist) saveLineageView(sessionKey, groupId, next);
  }

  function reveal(itemId: string) {
    const element = frame.current;
    const item = itemsById.get(itemId);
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
    manualView.current = true;
    applyView(zoomCanvasView(view.current, factor, { x: width / 2, y: height / 2 }), true);
  }

  function centerOn(threadId: ThreadId, persist = true) {
    const element = frame.current;
    const item = itemsById.get(threadId);
    if (!element || !item) return false;
    const { width, height } = element.getBoundingClientRect();
    const scale = Math.max(0.85, view.current.scale);
    applyView(
      {
        scale,
        x: width / 2 - (item.x + item.width / 2) * scale,
        y: height / 2 - (item.y + item.height / 2) * scale,
      },
      persist,
    );
    return true;
  }

  function fitReadable(persist: boolean) {
    const element = frame.current;
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    const fitted = fitCanvasView(layout, rect);
    if (fitted.scale < 0.85) return false;
    const scale = Math.min(1, fitted.scale);
    applyView(
      {
        scale,
        x: (rect.width - layout.width * scale) / 2,
        y: (rect.height - layout.height * scale) / 2,
      },
      persist,
    );
    return true;
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Restore or frame once per view, then anchor user-initiated layout changes.
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const newView = framed.current?.groupId !== groupId || framed.current.sessionKey !== sessionKey;
    if (newView) {
      previousGeometry.current = null;
      anchorPending.current = false;
      const saved = getLineageView(sessionKey, groupId);
      manualView.current = !!saved;
      if (saved) {
        // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Restore only on entering a view.
        applyView(saved, false);
      } else {
        if (!fitReadable(false)) {
          view.current = { x: 0, y: 0, scale: 1 };
          if (!centerOn(focusId, false)) return;
        }
      }
      framed.current = { groupId, sessionKey };
    }
    const locating = centerRequest && centerRequest.nonce !== appliedCenter.current;
    if (
      locating &&
      itemsById.has(centerRequest.threadId) &&
      ((!manualView.current && fitReadable(true)) || centerOn(centerRequest.threadId))
    )
      appliedCenter.current = centerRequest.nonce;
    const item = itemsById.get(focusId);
    const old = previousGeometry.current;
    if (
      !locating &&
      !newView &&
      anchorPending.current &&
      (manualView.current || !fitReadable(false)) &&
      item &&
      old &&
      old.focusId === focusId &&
      (old.x !== item.x || old.y !== item.y)
    ) {
      applyView(
        {
          ...view.current,
          x: view.current.x + (old.x - item.x) * view.current.scale,
          y: view.current.y + (old.y - item.y) * view.current.scale,
        },
        true,
      );
      reveal(item.id);
    }
    anchorPending.current = false;
    applyView(view.current, false);
    previousGeometry.current = item ? { x: item.x, y: item.y, focusId } : null;
    onResize.current = (shrunk) => {
      if (!manualView.current && fitReadable(false)) return;
      if (shrunk) reveal(focusId);
      applyView(view.current, false);
    };
  }, [layout, focusId, centerRequest, groupId, sessionKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A side preview can resize the viewport without changing the graph.
  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    let width = element.clientWidth;
    let height = element.clientHeight;
    return observeResize(element, () => {
      const nextWidth = element.clientWidth;
      const nextHeight = element.clientHeight;
      if (nextWidth !== width || nextHeight !== height) {
        onResize.current?.(nextWidth < width || nextHeight < height);
        width = nextWidth;
        height = nextHeight;
      }
    });
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- React registers wheel listeners as passive, so the canvas listens natively to stop the page zooming on a pinch.
  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      // A pinch or Ctrl/Cmd + wheel zooms the canvas; plain scrolling stays the page's.
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      manualView.current = true;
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
    if (state.moved) {
      manualView.current = true;
      applyView({ x: state.x + dx, y: state.y + dy, scale: view.current.scale }, false);
    }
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
      manualView.current = true;
      fit(true);
      return;
    }
    const target = event.target as HTMLElement;
    if (event.key === " " && target.matches("[data-lineage-title]")) {
      const id = target.closest<HTMLElement>("[data-lineage-node]")?.dataset.lineageId;
      const item = id ? itemsById.get(id) : undefined;
      if (item?.threadId) {
        event.preventDefault();
        onSelect(item.threadId);
      }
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
      onClickCapture={(event) => {
        const target = event.target;
        if (
          target instanceof Element &&
          target.closest(
            "[data-lineage-node] button[aria-expanded], [data-lineage-node] button[data-lineage-more]",
          )
        ) {
          anchorPending.current = true;
        }
      }}
      className="@container relative min-h-0 min-w-0 flex-1 cursor-grab touch-none overflow-hidden overscroll-contain bg-background/50 select-none data-dragging:cursor-grabbing"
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
              <path d="M0,0 L8,4 L0,8 Z" className="fill-muted-foreground/75" />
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
            const d = edgePath(edge, itemsById);
            return (
              <path
                key={edge.id}
                d={d ?? undefined}
                fill="none"
                strokeWidth={active ? 2 : 1.5}
                markerEnd={
                  edge.relationship === "subagent"
                    ? `url(#${arrowId}-${active ? "active" : "idle"})`
                    : undefined
                }
                strokeDasharray={edge.relationship === "sideChat" ? "5 4" : undefined}
                className={active ? "stroke-primary/70" : "stroke-muted-foreground/75"}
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
              <Button
                data-lineage-more="true"
                size="sm"
                variant="outline"
                className="h-full w-full"
                onClick={() => onShowMore(item.parentId)}
              >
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
        <span
          ref={zoomLabel}
          className="min-w-10 text-center text-xs tabular-nums text-muted-foreground"
        >
          100%
        </span>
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
          onClick={() => {
            manualView.current = true;
            fit(true);
          }}
        >
          <MaximizeIcon />
        </Button>
      </div>

      {layout.items.length > 12 && (
        <div
          data-lineage-control="true"
          className="absolute right-3 bottom-14 hidden w-36 overflow-hidden rounded-md border border-border/60 bg-popover/90 p-1 shadow-xs/5 @min-[480px]:block"
        >
          <svg
            role="img"
            aria-label={gt`Thread relationship canvas`}
            viewBox={`0 0 ${Math.max(layout.width, 1)} ${Math.max(layout.height, 1)}`}
            className="block max-h-28 w-full cursor-crosshair"
            onClick={(event) => {
              const svg = event.currentTarget;
              const point = svg.createSVGPoint();
              point.x = event.clientX;
              point.y = event.clientY;
              const matrix = svg.getScreenCTM();
              if (!matrix || !frame.current) return;
              manualView.current = true;
              const position = point.matrixTransform(matrix.inverse());
              applyView(
                {
                  ...view.current,
                  x: frame.current.clientWidth / 2 - position.x * view.current.scale,
                  y: frame.current.clientHeight / 2 - position.y * view.current.scale,
                },
                true,
              );
            }}
          >
            {layout.items.map((item) => (
              <rect
                key={item.id}
                x={item.x}
                y={item.y}
                width={item.width}
                height={item.height}
                rx="8"
                className={item.threadId === focusId ? "fill-primary" : "fill-muted-foreground/40"}
              />
            ))}
            <rect
              ref={miniViewport}
              fill="none"
              className="stroke-primary"
              strokeWidth={Math.max(layout.width, layout.height) / 180}
            />
          </svg>
        </div>
      )}

      {truncated && (
        <div data-lineage-control="true" className="absolute top-3 left-3">
          <Button variant="outline" size="sm" onClick={() => onShowMore(null)}>
            <T>Show more threads</T>
          </Button>
        </div>
      )}
    </div>
  );
}
