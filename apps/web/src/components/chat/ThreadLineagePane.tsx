import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { hiddenThreadKeys } from "@t3tools/client-runtime/state/threads";
import type {
  EnvironmentId,
  ProjectId,
  ProjectThreadLineageNode,
  ProjectThreadLineagePage,
  ThreadId,
} from "@t3tools/contracts";
import { T } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  useAnyEnvironmentHiding,
  useEnvironmentThreadRefs,
  useHiddenThreadKeys,
  useThreadShellsForProjectRefs,
} from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { Button } from "../ui/button";
import { useCanvasBotBindings } from "../bots/BotCoordinatorBindings";
import { Spinner } from "../ui/spinner";
import { ThreadLineageCanvas } from "./ThreadLineageCanvas";
import { getLineageSession } from "./ThreadLineageCanvasSession";

interface LineageRequest {
  readonly cursor: ThreadId | null;
}

interface LineageLoad {
  readonly request: LineageRequest;
  readonly page: ProjectThreadLineagePage | null;
  readonly failed: boolean;
}

export function ThreadLineagePane({
  active,
  activeThreadId,
  environmentId,
  projectId,
  onOpenThread,
  sessionKey,
}: {
  active: boolean;
  activeThreadId: ThreadId;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  onOpenThread: (threadId: ThreadId) => void;
  sessionKey: string;
}) {
  const runPage = useAtomQueryRunner(orchestrationEnvironment.projectThreadLineage, {
    refresh: true,
  });
  const threads = useThreadShellsForProjectRefs(active ? [{ environmentId, projectId }] : []);
  // Exclude updatedAt and token deltas: only lifecycle changes invalidate the compact snapshot.
  const revision = active
    ? JSON.stringify(
        threads.map((thread) => [
          thread.id,
          thread.title,
          thread.latestRun?.runId,
          thread.latestRun?.status,
          thread.hasPendingApprovals,
          thread.hasPendingUserInput,
          thread.archivedAt,
          thread.providerInstanceId,
        ]),
      )
    : null;
  const lastRevision = useRef<string | null>(null);
  const [request, setRequest] = useState<LineageRequest>({ cursor: null });
  const [loaded, setLoaded] = useState<LineageLoad | null>(null);
  const pending = loaded?.request !== request;
  const load = useEffectEvent(
    async (
      environmentId: EnvironmentId,
      projectId: ProjectId,
      cursor: ThreadId | null,
      signal: AbortSignal,
    ) => {
      if (cursor === null) lastRevision.current = revision;
      const session = getLineageSession(sessionKey);
      const nodes = new Map<ThreadId, ProjectThreadLineageNode>();
      const pages = cursor === null ? session.pages : 1;
      let next = cursor;
      for (let index = 0; index < pages; index++) {
        const result = await runPage(
          {
            environmentId,
            input:
              next === null
                ? { projectId, focusThreadId: activeThreadId }
                : { projectId, cursor: next },
          },
          { signal },
        );
        if (signal.aborted || result._tag === "Failure") return null;
        for (const node of result.value.nodes) nodes.set(node.threadId, node);
        next = result.value.nextCursor;
        if (next === null) break;
      }
      if (cursor !== null) session.pages++;
      return { nodes: [...nodes.values()], nextCursor: next };
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Coalesce shell events and never interrupt a user-initiated page fetch.
  useEffect(() => {
    if (!active || pending || lastRevision.current === revision) return;
    const timer = window.setTimeout(() => {
      setRequest({ cursor: null });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [active, pending, revision]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- load project metadata only while the relationship pane is shown
  useEffect(() => {
    if (!active || !pending) return;
    const controller = new AbortController();
    void load(environmentId, projectId, request.cursor, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setLoaded((previous) => {
        const previousPage = previous?.page ?? null;
        if (!result) return { request, page: previousPage, failed: true };
        if (request.cursor === null || previousPage === null) {
          return { request, page: result, failed: false };
        }
        const byId = new Map(previousPage.nodes.map((node) => [node.threadId, node]));
        for (const node of result.nodes) byId.set(node.threadId, node);
        return {
          request,
          page: { nodes: [...byId.values()], nextCursor: result.nextCursor },
          failed: false,
        };
      });
    });
    return () => controller.abort();
  }, [active, pending, environmentId, projectId, request]);

  if (!active) return null;
  const page = loaded?.page ?? null;
  const failed = !pending && loaded?.failed === true;
  return (
    <div className="absolute inset-0 flex min-h-0 min-w-0 flex-col overflow-hidden bg-background">
      {failed && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 border-b px-4 py-2 text-sm"
        >
          <T>Could not load thread relationships.</T>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setRequest({ cursor: request.cursor })}
          >
            <T>Retry</T>
          </Button>
        </div>
      )}
      {page !== null ? (
        <>
          {page.nextCursor !== null && (
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-1.5 text-xs text-muted-foreground">
              <span className="mr-auto" role="status">
                <T>Some thread relationships have not been loaded yet.</T>
              </span>
              <Button
                size="xs"
                variant="outline"
                disabled={pending || failed}
                onClick={() => setRequest({ cursor: page.nextCursor })}
              >
                <T>Load more</T>
              </Button>
            </div>
          )}
          <VisibleLineageCanvas
            activeThreadId={activeThreadId}
            environmentId={environmentId}
            nodes={page.nodes}
            onOpenThread={onOpenThread}
            onRefresh={() => setRequest({ cursor: null })}
            refreshing={pending}
            sessionKey={sessionKey}
          />
        </>
      ) : !failed ? (
        <div
          role="status"
          className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground"
        >
          <Spinner />
          <T>Loading thread relationships…</T>
        </div>
      ) : null}
    </div>
  );
}

function VisibleLineageCanvas({
  environmentId,
  nodes,
  ...props
}: {
  environmentId: EnvironmentId;
  nodes: readonly ProjectThreadLineageNode[];
  activeThreadId: ThreadId;
  onOpenThread: (threadId: ThreadId) => void;
  onRefresh: () => void;
  refreshing: boolean;
  sessionKey: string;
}) {
  const loadedThreads = useEnvironmentThreadRefs(environmentId);
  const hiddenKeys = useHiddenThreadKeys();
  const hidingAnywhere = useAnyEnvironmentHiding();
  const hiddenTags = useAtomValue(serverEnvironment.hiddenThreadTagsAtom(environmentId));
  if (!hidingAnywhere && hiddenKeys.size === 0) {
    return <BoundLineageCanvas {...props} environmentId={environmentId} nodes={nodes} />;
  }
  const loadedKeys = new Set(loadedThreads.map(threadKey));
  const blocked = new Set(hiddenKeys);
  const localKey = (threadId: ThreadId) => threadKey({ environmentId, threadId });
  for (const node of nodes) {
    if (node.visibilitySourceUnavailable && !loadedKeys.has(localKey(node.threadId))) {
      blocked.add(localKey(node.threadId));
    }
  }
  const hidden = hiddenThreadKeys(
    [
      {
        environmentId,
        hiddenTags,
        threads: nodes
          .filter((node) => !node.visibilitySourceUnavailable)
          .map((node) => ({
            id: node.threadId,
            tags: node.tags,
            lineage: {
              rootThreadId: node.threadId,
              parentThreadId: node.visibilityParentThreadId,
              relationshipToParent: node.visibilityParentThreadId === null ? null : "subagent",
            },
          })),
      },
    ],
    blocked,
    loadedKeys,
    hidingAnywhere,
  );
  const visibleNodes = nodes
    .filter((node) => !hidden.has(localKey(node.threadId)))
    .map((node) =>
      node.parentThreadId !== null && hidden.has(localKey(node.parentThreadId))
        ? { ...node, parentThreadId: null, sourceUnavailable: true }
        : node,
    );
  return <BoundLineageCanvas {...props} environmentId={environmentId} nodes={visibleNodes} />;
}

function BoundLineageCanvas({
  environmentId,
  nodes,
  ...props
}: {
  environmentId: EnvironmentId;
  nodes: readonly ProjectThreadLineageNode[];
  activeThreadId: ThreadId;
  onOpenThread: (threadId: ThreadId) => void;
  onRefresh: () => void;
  refreshing: boolean;
  sessionKey: string;
}) {
  const result = useCanvasBotBindings(
    environmentId,
    nodes.map((node) => node.threadId),
  );
  return (
    <>
      {result?.failed ? (
        <p role="status" className="border-b px-4 py-2 text-xs text-destructive">
          <T>Could not load bot relationships.</T>
        </p>
      ) : null}
      <ThreadLineageCanvas {...props} nodes={nodes} botBindings={result?.bindings} />
    </>
  );
}
