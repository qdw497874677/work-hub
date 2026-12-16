import type { ProjectThreadLineageNode, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CrosshairIcon,
  FilterIcon,
  GitBranchIcon,
  NetworkIcon,
  XIcon,
} from "lucide-react";
import { useRef, useState, type MouseEvent } from "react";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { readLocalApi } from "../../localApi";
import { Button } from "../ui/button";
import type { CanvasBotBinding } from "../bots/BotCoordinatorBindings";
import { Input } from "../ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../ui/menu";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import {
  BRANCH_PAGE,
  buildLineageGraph,
  lineagePath,
  lineageTree,
  type LineageFilter,
} from "./ThreadLineageCanvasGraph";
import { layoutLineageCanvas } from "./ThreadLineageCanvasLayout";
import {
  EMPTY_FILTER,
  getLineageSession,
  NODE_PAGE,
  setLineageSessionState,
  type LineageSessionState,
} from "./ThreadLineageCanvasSession";
import { LineageStatusLabel, ThreadLineageNodeCard } from "./ThreadLineageNodeCard";
import { ThreadLineagePreview } from "./ThreadLineagePreview";
import { LineageCanvasSurface } from "./ThreadLineageSurface";

const statuses = [
  "all",
  "approval",
  "input",
  "running",
  "failed",
  "completed",
  "idle",
  "archived",
] as const;

export function ThreadLineageCanvas({
  activeThreadId,
  botBindings,
  nodes,
  onOpenThread,
  onRefresh,
  refreshing,
  sessionKey,
}: {
  activeThreadId: ThreadId;
  botBindings?: ReadonlyMap<ThreadId, CanvasBotBinding[]> | undefined;
  nodes: readonly ProjectThreadLineageNode[];
  onOpenThread: (threadId: ThreadId) => void;
  onRefresh: () => void;
  refreshing: boolean;
  sessionKey: string;
}) {
  const gt = useGT();
  const [state, setState] = useState(() => getLineageSession(sessionKey).state);
  const [centerNonce, setCenterNonce] = useState(0);
  const canvas = useRef<HTMLDivElement>(null);
  const { filter, collapsed, limits, budget } = state;
  const graph = buildLineageGraph(nodes, state.branch, filter);
  const branch = state.branch && graph.byId.has(state.branch) ? state.branch : null;
  const { matches, filtering } = graph;
  const preferred = state.focus ?? activeThreadId;
  const matchIndex = matches.findIndex((node) => node.threadId === preferred);
  const selected =
    state.preview && graph.included.has(preferred)
      ? graph.byId.get(preferred)
      : matches[Math.max(0, matchIndex)];
  const focus = selected?.threadId ?? activeThreadId;
  const path = lineagePath(focus, graph.byId);
  const { tree, truncated } = lineageTree(graph, path, collapsed, limits, budget);
  const layout = layoutLineageCanvas(tree);
  const preview = state.preview && state.focus === focus ? selected : undefined;

  function update(patch: Partial<LineageSessionState>) {
    const next = { ...state, ...patch };
    setLineageSessionState(sessionKey, next);
    setState(next);
  }
  function center() {
    setCenterNonce((previous) => previous + 1);
  }
  function select(threadId: ThreadId) {
    update({ focus: threadId, preview: true });
    canvas.current
      ?.querySelector<HTMLElement>(
        `[data-lineage-id="${CSS.escape(threadId)}"] [data-lineage-title]`,
      )
      ?.focus({ preventScroll: true });
  }
  function closePreview() {
    update({ preview: false });
    canvas.current
      ?.querySelector<HTMLElement>('[data-lineage-title][aria-pressed="true"]')
      ?.focus({ preventScroll: true });
  }
  function switchMode(target: ThreadId | null, threadId: ThreadId) {
    update({ branch: target, focus: threadId, filter: EMPTY_FILTER });
    center();
  }
  function changeFilter(next: LineageFilter) {
    update({ filter: next, preview: false });
    center();
  }
  function nextMatch(delta: number) {
    if (!matches.length) return;
    const next = matches[(Math.max(0, matchIndex) + delta + matches.length) % matches.length]!;
    update({ focus: next.threadId, preview: true });
    center();
  }
  function showMore(parentId: ThreadId | null) {
    update({
      budget: budget + NODE_PAGE,
      ...(parentId
        ? { limits: { ...limits, [parentId]: (limits[parentId] ?? BRANCH_PAGE) + BRANCH_PAGE } }
        : {}),
    });
  }
  function toggleChildren(id: ThreadId) {
    const next = new Set(collapsed);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    update({
      collapsed: next,
      ...(next.has(id) && path.has(id) && id !== focus ? { focus: id, preview: false } : {}),
    });
  }
  async function showMenu(event: MouseEvent, node: ProjectThreadLineageNode) {
    const api = readLocalApi();
    if (!api) return;
    event.preventDefault();
    const action = await api.contextMenu.show(
      [
        { id: "preview", label: gt`Conversation preview` },
        ...(!node.archived ? [{ id: "open", label: gt`Open conversation` }] : []),
        { id: "branch", label: gt`Focus branch` },
      ],
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
    if (action === "preview") select(node.threadId);
    if (action === "open") onOpenThread(node.threadId);
    if (action === "branch") switchMode(node.threadId, node.threadId);
  }
  function renderThread(id: ThreadId) {
    const node = graph.byId.get(id);
    if (!node) return null;
    const children = graph.children.get(id) ?? [];
    const isCollapsed = collapsed.has(id);
    return (
      <div onContextMenu={(event) => void showMenu(event, node)}>
        <ThreadLineageNodeCard
          node={node}
          botBindings={botBindings?.get(id)}
          active={id === activeThreadId}
          focused={focus === id}
          tabStop={focus === id}
          onSelect={() => select(id)}
          onOpen={() => onOpenThread(id)}
          branches={
            children.length > 0 && !filtering ? (
              <Button
                size="xs"
                variant="ghost-muted"
                aria-label={isCollapsed ? gt`Expand branch` : gt`Collapse branch`}
                aria-expanded={!isCollapsed}
                onClick={() => toggleChildren(id)}
              >
                {isCollapsed ? <ChevronRightIcon /> : <ChevronDownIcon />}
                {children.length}
              </Button>
            ) : null
          }
        />
      </div>
    );
  }
  if (!nodes.length)
    return (
      <div className="p-6 text-sm text-muted-foreground">
        <T>No threads to show.</T>
      </div>
    );
  return (
    <div
      ref={canvas}
      className="@container/lineage flex h-full min-h-0 min-w-0 flex-col bg-background"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (preview) closePreview();
        else if (filtering) changeFilter(EMPTY_FILTER);
        else if (branch) switchMode(null, focus);
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <ToggleGroup
          value={[branch ? "branch" : "project"]}
          onValueChange={([mode]) => {
            if (mode) switchMode(mode === "branch" ? focus : null, focus);
          }}
        >
          <ToggleGroupItem value="project">
            <NetworkIcon />
            <T>Project overview</T>
          </ToggleGroupItem>
          <ToggleGroupItem value="branch" disabled={!selected}>
            <GitBranchIcon />
            <T>Focus branch</T>
          </ToggleGroupItem>
        </ToggleGroup>
        <div className="ml-auto flex min-w-0 flex-wrap items-center gap-1">
          <div className="w-44 max-w-full">
            <Input
              type="search"
              size="compact"
              value={filter.query}
              aria-label={gt`Search conversations`}
              placeholder={gt`Search conversations`}
              onChange={(event) => changeFilter({ ...filter, query: event.target.value })}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing || !filtering) return;
                event.preventDefault();
                nextMatch(event.shiftKey ? -1 : preview ? 1 : 0);
              }}
            />
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button size="sm" variant="outline" />}
              aria-label={gt`Filter by status`}
            >
              <FilterIcon />
              {filter.status === "all" ? (
                <T>All statuses</T>
              ) : (
                <LineageStatusLabel status={filter.status} />
              )}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuRadioGroup
                value={filter.status}
                onValueChange={(value) => {
                  const status = statuses.find((item) => item === value);
                  if (status) changeFilter({ ...filter, status });
                }}
              >
                {statuses.map((status) => (
                  <DropdownMenuRadioItem key={status} value={status} closeOnClick>
                    {status === "all" ? (
                      <T>All statuses</T>
                    ) : (
                      <LineageStatusLabel status={status} />
                    )}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <SharedTooltipTrigger
            label={<T>Locate open conversation</T>}
            render={
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={gt`Locate open conversation`}
                disabled={!graph.byId.has(activeThreadId)}
                onClick={() => {
                  update({
                    focus: activeThreadId,
                    preview: false,
                    branch: null,
                    filter: EMPTY_FILTER,
                  });
                  center();
                }}
              />
            }
          >
            <CrosshairIcon />
          </SharedTooltipTrigger>
          <SharedTooltipTrigger
            label={<T>Refresh</T>}
            render={
              <Button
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
        </div>
        {filtering && (
          <div className="ml-auto flex items-center gap-1">
            <span className="text-xs tabular-nums text-muted-foreground" role="status">
              {matches.length ? Math.max(0, matchIndex) + 1 : 0} / {matches.length}
            </span>
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={matches.length < 2}
              aria-label={gt`Previous match`}
              onClick={() => nextMatch(-1)}
            >
              <ChevronUpIcon />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={matches.length < 2}
              aria-label={gt`Next match`}
              onClick={() => nextMatch(1)}
            >
              <ChevronDownIcon />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Clear filters`}
              onClick={() => changeFilter(EMPTY_FILTER)}
            >
              <XIcon />
            </Button>
          </div>
        )}
      </div>
      <div className="relative flex min-h-0 min-w-0 flex-1">
        {selected ? (
          <LineageCanvasSurface
            groupId={filtering ? "search" : branch ? "branch" : "project"}
            sessionKey={sessionKey}
            focusId={focus}
            layout={layout}
            path={path}
            centerRequest={centerNonce > 0 ? { threadId: focus, nonce: centerNonce } : null}
            renderThread={renderThread}
            onShowMore={showMore}
            onSelect={select}
            truncated={truncated}
          />
        ) : (
          <div className="m-auto text-sm text-muted-foreground">
            <T>No matching conversations.</T>
          </div>
        )}
        {preview && (
          <div className="absolute inset-y-0 right-0 w-80 max-w-full p-2 @min-[44rem]/lineage:static @min-[44rem]/lineage:shrink-0">
            <ThreadLineagePreview
              node={preview}
              botBindings={botBindings?.get(preview.threadId)}
              parent={preview.parentThreadId ? graph.byId.get(preview.parentThreadId) : undefined}
              onOpen={() => onOpenThread(preview.threadId)}
              onClose={closePreview}
            />
          </div>
        )}
      </div>
    </div>
  );
}
