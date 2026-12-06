import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import type {
  EnvironmentId,
  ProjectId,
  ProjectThreadLineageNode,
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
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { ThreadLineageCanvas } from "./ThreadLineageCanvas";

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
  const [nodes, setNodes] = useState<readonly ProjectThreadLineageNode[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [failedAttempt, setFailedAttempt] = useState<number | null>(null);
  const failed = failedAttempt === attempt;
  const load = useEffectEvent(
    async (environmentId: EnvironmentId, projectId: ProjectId, signal: AbortSignal) => {
      const collected: ProjectThreadLineageNode[] = [];
      let cursor: ThreadId | null = null;
      do {
        const response = await runPage(
          { environmentId, input: cursor === null ? { projectId } : { projectId, cursor } },
          { signal },
        );
        if (signal.aborted || response._tag === "Failure") return null;
        collected.push(...response.value.nodes);
        cursor = response.value.nextCursor;
      } while (cursor !== null);
      return collected;
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- load project metadata only while the relationship pane is shown
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void load(environmentId, projectId, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (result !== null) setNodes(result);
      setFailedAttempt(result === null ? attempt : null);
    });
    return () => controller.abort();
  }, [active, attempt, environmentId, projectId]);

  if (!active) return null;
  return (
    <div className="absolute inset-0 flex min-h-0 min-w-0 flex-col overflow-hidden bg-background">
      {failed && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 border-b px-4 py-2 text-sm"
        >
          <T>Could not load thread relationships.</T>
          <Button size="sm" variant="outline" onClick={() => setAttempt(attempt + 1)}>
            <T>Retry</T>
          </Button>
        </div>
      )}
      {nodes !== null ? (
        <VisibleLineageCanvas
          activeThreadId={activeThreadId}
          environmentId={environmentId}
          nodes={nodes}
          onOpenThread={onOpenThread}
          sessionKey={sessionKey}
        />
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
  if (!hidingAnywhere && hiddenKeys.size === 0) {
    return <ThreadLineageCanvas {...props} nodes={nodes} />;
  }
  const visible = visibleLinkedThreads(
    nodes.map((node) => ({ id: node.threadId, node })),
    environmentId,
    loadedThreads,
    hiddenKeys,
    hidingAnywhere,
  );
  const visibleIds = new Set(visible.map(({ id }) => id));
  return (
    <ThreadLineageCanvas
      {...props}
      nodes={visible.map(({ node }) =>
        node.parentThreadId !== null && !visibleIds.has(node.parentThreadId)
          ? { ...node, parentThreadId: null, sourceUnavailable: true }
          : node,
      )}
    />
  );
}
