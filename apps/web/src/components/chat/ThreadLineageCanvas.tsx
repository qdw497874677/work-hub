import type { ProjectThreadLineageNode, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ArrowDownIcon, ArrowRightIcon, CrosshairIcon, GitForkIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Button } from "../ui/button";
import { cn } from "~/lib/utils";
import {
  buildLineageGraph,
  findLineageGroup,
  lineageBranchKey,
  lineagePath,
  revealLineageFocus,
  visibleLineageChildren,
} from "./ThreadLineageCanvasGraph";
import {
  getLineagePosition,
  getLineageSession,
  saveLineagePosition,
  setLineageSessionState,
  type LineageGroupState,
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

function EdgeName({ relation }: { relation: Relation | null }) {
  if (relation === "subagent") return <T>Agent</T>;
  if (relation === "sideChat") return <T>Side chat</T>;
  return <T>Fork</T>;
}

type TreeNode = { node: ProjectThreadLineageNode; children: TreeNode[]; hidden: number };

function LineageViewport({
  groupId,
  sessionKey,
  viewport,
  positions,
  onScroll,
  label,
  children,
}: {
  groupId: ThreadId;
  sessionKey: string | undefined;
  viewport: RefObject<HTMLDivElement | null>;
  positions: RefObject<Record<string, { left: number; top: number }>>;
  onScroll: () => void;
  label: string;
  children: ReactNode;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Restore the DOM viewport when its group mounts.
  useLayoutEffect(() => {
    const saved = positions.current[groupId] ?? getLineagePosition(sessionKey, groupId);
    if (saved) viewport.current?.scrollTo(saved.left, saved.top);
  }, [groupId, sessionKey, positions, viewport]);
  return (
    <div
      ref={viewport}
      onScroll={onScroll}
      className="min-h-0 min-w-0 flex-1 overflow-auto p-5 md:p-8"
      aria-label={label}
    >
      {children}
    </div>
  );
}

function makeTree(
  roots: readonly ProjectThreadLineageNode[],
  children: ReadonlyMap<ThreadId, ProjectThreadLineageNode[]>,
  state: GroupState,
  path: ReadonlySet<ThreadId>,
) {
  let remaining = state.budget;
  let truncated = false;
  const visited = new Set<ThreadId>();
  function visit(node: ProjectThreadLineageNode): TreeNode | null {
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

export function ThreadLineageCanvas({
  activeThreadId,
  nodes,
  onOpenThread,
  sessionKey,
}: {
  activeThreadId: ThreadId;
  nodes: readonly ProjectThreadLineageNode[];
  onOpenThread: (threadId: ThreadId) => void;
  sessionKey?: string;
}) {
  const gt = useGT();
  const graph = buildLineageGraph(nodes);
  const activeGroup = findLineageGroup(graph.groups, activeThreadId);
  const [sessionState, setSessionState] = useState(() => getLineageSession(sessionKey).state);
  const { selectedId, groups: states, groupLimit } = sessionState;
  const viewport = useRef<HTMLDivElement | null>(null);
  const positions = useRef<Record<string, { left: number; top: number }>>({});
  const group =
    findLineageGroup(graph.groups, selectedId) ??
    findLineageGroup(graph.groups, selectedId ? (states[selectedId]?.focus ?? null) : null) ??
    activeGroup ??
    graph.groups[0];
  if (!group)
    return (
      <div className="p-6 text-sm text-muted-foreground">
        <T>No threads to show.</T>
      </div>
    );
  const stateKey =
    selectedId &&
    (findLineageGroup([group], selectedId) ||
      findLineageGroup([group], states[selectedId]?.focus ?? null))
      ? selectedId
      : (group.nodes.find((node) => Object.hasOwn(states, node.threadId))?.threadId ?? group.id);
  const groupId = group.id;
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
  const listed = graph.groups.filter(
    (item, index) => index < groupLimit || item.id === group.id || item.id === activeGroup?.id,
  );
  function commit(next: typeof sessionState) {
    setLineageSessionState(sessionKey, next);
    setSessionState(next);
  }
  function update(next: GroupState) {
    commit({ ...sessionState, selectedId: stateKey, groups: { ...states, [stateKey]: next } });
  }
  function savePosition() {
    if (viewport.current) {
      const { scrollLeft, scrollTop } = viewport.current;
      positions.current[stateKey] = { left: scrollLeft, top: scrollTop };
      saveLineagePosition(sessionKey, stateKey, scrollLeft, scrollTop);
    }
  }
  function selectGroup(id: ThreadId) {
    savePosition();
    const target = graph.groups.find((item) => item.id === id);
    const savedKey = target?.nodes.find((node) => Object.hasOwn(states, node.threadId))?.threadId;
    commit({ ...sessionState, selectedId: savedKey ?? id });
  }
  function locate() {
    if (!activeGroup) return;
    savePosition();
    const targetKey =
      groupId === activeGroup.id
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
    requestAnimationFrame(() =>
      viewport.current
        ?.querySelector<HTMLElement>('[data-lineage-focus="true"]')
        ?.scrollIntoView({ block: "nearest", inline: "nearest" }),
    );
  }
  function renderNode(item: TreeNode): React.ReactNode {
    const { node } = item;
    const all = graph.children.get(node.threadId) ?? [];
    return (
      <li key={node.threadId} className="flex flex-col items-start gap-2 md:flex-row md:gap-0">
        <div
          className="w-64 shrink-0 rounded-lg border border-border bg-card p-3 shadow-sm data-[archived=true]:bg-muted/50 data-[archived=true]:text-muted-foreground data-[focused=true]:border-primary/70 data-[focused=true]:ring-2 data-[focused=true]:ring-primary/15"
          data-focused={focus === node.threadId}
          data-lineage-focus={focus === node.threadId}
          data-archived={node.archived}
        >
          {node.parentThreadId && (
            <div className="mb-1.5 flex items-center gap-1 text-2xs font-medium text-muted-foreground">
              <ArrowRightIcon className="size-3" aria-hidden="true" />
              <EdgeName relation={node.relationship} />
            </div>
          )}
          {node.sourceUnavailable && (
            <div className="mb-1.5 text-2xs text-muted-foreground">
              <T>Source thread unavailable</T>
            </div>
          )}
          <button
            type="button"
            onClick={() => {
              if (focus === node.threadId && !node.archived) onOpenThread(node.threadId);
              else
                update({
                  ...current,
                  focus: node.threadId,
                  disclosure: revealLineageFocus(
                    node.threadId,
                    focus,
                    graph.byId,
                    current.disclosure,
                  ),
                });
            }}
            aria-pressed={focus === node.threadId}
            className="block w-full cursor-pointer rounded-sm text-left text-sm font-medium break-words outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {node.title}
          </button>
          <div className="mt-2 flex flex-wrap gap-x-2 gap-y-1 text-2xs text-muted-foreground">
            {node.threadId === activeThreadId && (
              <span className="font-medium text-foreground">
                <T>Current conversation</T>
              </span>
            )}
            {node.archived && (
              <span>
                <T>Archived</T>
              </span>
            )}
            {node.running && (
              <span>
                <T>Running</T>
              </span>
            )}
            {node.worktree && (
              <span>
                <T>Worktree</T>
              </span>
            )}
          </div>
          <div className="mt-2 h-6">
            {focus === node.threadId && !node.archived && node.threadId !== activeThreadId && (
              <Button size="xs" variant="outline" onClick={() => onOpenThread(node.threadId)}>
                <T>Open conversation</T>
                <ArrowRightIcon />
              </Button>
            )}
          </div>
          {all.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1 border-t border-border/60 pt-2">
              {(["fork", "subagent", "sideChat"] as const).map((relation) => {
                const count = all.filter(
                  (child) => (child.relationship ?? "fork") === relation,
                ).length;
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
          )}
        </div>
        {item.children.length > 0 && (
          <>
            <div
              className="ml-5 h-4 border-l border-border md:mt-6 md:ml-0 md:h-0 md:w-8 md:border-t md:border-l-0"
              aria-hidden="true"
            />
            <ul className="ml-5 flex list-none flex-col gap-4 border-l border-border pl-4 md:ml-0 md:gap-5 md:pl-6">
              {item.children.map(renderNode)}
            </ul>
          </>
        )}
        {item.hidden > 0 && (
          <div className="ml-5 md:ml-2">
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                update({
                  ...current,
                  limits: {
                    ...current.limits,
                    [node.threadId]: (current.limits[node.threadId] ?? PAGE) + PAGE,
                  },
                })
              }
            >
              <T>Show more</T>
            </Button>
          </div>
        )}
      </li>
    );
  }
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-background">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="flex items-center gap-2 text-sm font-medium">
          <GitForkIcon className="size-4 text-muted-foreground" />
          <T>Thread relationships</T>
        </div>
        <Button variant="outline" size="sm" onClick={locate} disabled={!activeGroup}>
          <CrosshairIcon />
          <T>Locate open conversation</T>
        </Button>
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
                <span className="block truncate font-medium">{item.roots[0]?.title}</span>
                <span className="mt-0.5 flex flex-wrap gap-x-2 text-2xs text-muted-foreground">
                  {item.id === activeGroup?.id && (
                    <span>
                      <T>Conversation</T>
                    </span>
                  )}
                  {item.id === group.id && (
                    <span>
                      <T>Viewing</T>
                    </span>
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
        <LineageViewport
          key={stateKey}
          groupId={stateKey}
          sessionKey={sessionKey}
          viewport={viewport}
          positions={positions}
          onScroll={savePosition}
          label={gt`Thread relationship canvas`}
        >
          <div className="mb-5 flex items-center gap-2 text-xs text-muted-foreground">
            <ArrowDownIcon className="size-3 md:hidden" aria-hidden="true" />
            <ArrowRightIcon className="hidden size-3 md:block" aria-hidden="true" />
            <T>Source to derived thread</T>
          </div>
          <ul className="flex w-max min-w-full list-none flex-col gap-6">{tree.map(renderNode)}</ul>
          {truncated && (
            <div className="mt-5">
              <Button
                variant="outline"
                size="sm"
                onClick={() => update({ ...current, budget: current.budget + NODE_PAGE })}
              >
                <T>Show more threads</T>
              </Button>
            </div>
          )}
        </LineageViewport>
      </div>
    </div>
  );
}
