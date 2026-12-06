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
import { useEffect, useEffectEvent, useState } from "react";
import {
  useAnyEnvironmentHiding,
  useEnvironmentThreadRefs,
  useHiddenThreadKeys,
} from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { ThreadLineageCanvas } from "./ThreadLineageCanvas";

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
  const [request, setRequest] = useState<LineageRequest>({ cursor: null });
  const [loaded, setLoaded] = useState<LineageLoad | null>(null);
  const pending = loaded?.request !== request;
  const load = useEffectEvent(
    (
      environmentId: EnvironmentId,
      projectId: ProjectId,
      cursor: ThreadId | null,
      signal: AbortSignal,
    ) =>
      runPage(
        {
          environmentId,
          input:
            cursor === null ? { projectId, focusThreadId: activeThreadId } : { projectId, cursor },
        },
        { signal },
      ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- load project metadata only while the relationship pane is shown
  useEffect(() => {
    if (!active || !pending) return;
    const controller = new AbortController();
    void load(environmentId, projectId, request.cursor, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setLoaded((previous) => {
        const previousPage = previous?.page ?? null;
        if (result._tag === "Failure") return { request, page: previousPage, failed: true };
        if (request.cursor === null || previousPage === null) {
          return { request, page: result.value, failed: false };
        }
        const byId = new Map(previousPage.nodes.map((node) => [node.threadId, node]));
        for (const node of result.value.nodes) byId.set(node.threadId, node);
        return {
          request,
          page: { nodes: [...byId.values()], nextCursor: result.value.nextCursor },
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
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-b px-4 py-1.5 text-xs text-muted-foreground">
            {pending ? <Spinner /> : null}
            {page.nextCursor !== null && (
              <>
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
              </>
            )}
            <Button
              size="xs"
              variant="ghost"
              disabled={pending}
              onClick={() => setRequest({ cursor: null })}
            >
              <T>Refresh</T>
            </Button>
          </div>
          <VisibleLineageCanvas
            activeThreadId={activeThreadId}
            environmentId={environmentId}
            nodes={page.nodes}
            onOpenThread={onOpenThread}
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
  sessionKey: string;
}) {
  const loadedThreads = useEnvironmentThreadRefs(environmentId);
  const hiddenKeys = useHiddenThreadKeys();
  const hidingAnywhere = useAnyEnvironmentHiding();
  const hiddenTags = useAtomValue(serverEnvironment.hiddenThreadTagsAtom(environmentId));
  if (!hidingAnywhere && hiddenKeys.size === 0) {
    return <ThreadLineageCanvas {...props} nodes={nodes} />;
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
  return (
    <ThreadLineageCanvas
      {...props}
      nodes={nodes
        .filter((node) => !hidden.has(localKey(node.threadId)))
        .map((node) =>
          node.parentThreadId !== null && hidden.has(localKey(node.parentThreadId))
            ? { ...node, parentThreadId: null, sourceUnavailable: true }
            : node,
        )}
    />
  );
}
