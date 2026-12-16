import type { ProjectThreadLineageNode } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { T, useMessages } from "gt-react";
import { BotIcon, GitForkIcon, MessageSquareIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import { useNowMinute } from "~/hooks/useNowMinute";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { providerClients } from "../settings/providerDriverMeta";
import type { CanvasBotBinding } from "../bots/BotCoordinatorBindings";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { lineageStatus } from "./ThreadLineageCanvasGraph";

export function LineageStatusLabel({ status }: { status: ReturnType<typeof lineageStatus> }) {
  switch (status) {
    case "running":
      return <T>Running</T>;
    case "approval":
      return <T>Awaiting approval</T>;
    case "input":
      return <T>Awaiting input</T>;
    case "failed":
      return <T>Failed</T>;
    case "completed":
      return <T>Turn completed</T>;
    case "archived":
      return <T>Archived</T>;
    case "idle":
      return <T>Idle</T>;
  }
}

export function LineageStatus({ status }: { status: ReturnType<typeof lineageStatus> }) {
  return (
    <span
      className="inline-flex min-w-0 max-w-[45%] shrink items-center gap-1 text-xs font-medium text-muted-foreground data-[status=running]:text-primary data-[status=approval]:text-warning-foreground data-[status=input]:text-warning-foreground data-[status=failed]:text-destructive data-[status=completed]:text-success-foreground"
      data-status={status}
    >
      <span className="size-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" />
      <span className="truncate">
        <LineageStatusLabel status={status} />
      </span>
    </span>
  );
}

export function LineageRelation({ node }: { node: ProjectThreadLineageNode }) {
  if (node.relationship === "subagent")
    return (
      <>
        <BotIcon className="size-3 shrink-0" aria-hidden="true" />
        <T>Agent</T>
      </>
    );
  if (node.relationship === "sideChat")
    return (
      <>
        <MessageSquareIcon className="size-3 shrink-0" aria-hidden="true" />
        <T>Side chat</T>
      </>
    );
  if (node.parentThreadId || node.relationship === "fork")
    return (
      <>
        <GitForkIcon className="size-3 shrink-0" aria-hidden="true" />
        <T>Fork</T>
      </>
    );
  return (
    <>
      <MessageSquareIcon className="size-3 shrink-0" aria-hidden="true" />
      <T>Conversation</T>
    </>
  );
}

export function lineageProviderLabel(node: ProjectThreadLineageNode): string | null {
  if (!node.facts) return null;
  return providerClients.get(node.facts.provider)?.label ?? String(node.facts.provider);
}

export function lineageInstanceLabel(id: string): string {
  return (
    providerClients.definitions.find((definition) => definition.driverKind === id)?.label ?? id
  );
}

export function lineageSnippet(text: string | null | undefined): string | null {
  return text?.replace(/\s+/g, " ").trim() || null;
}

export function LineageUpdatedAt({ node }: { node: ProjectThreadLineageNode }) {
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const messages = useMessages();
  if (!node.facts) return null;
  return <>{formatRelativeTimeLabel(DateTime.formatIso(node.facts.updatedAt), nowMs, messages)}</>;
}

export function ThreadLineageNodeCard({
  node,
  botBindings,
  active,
  focused,
  tabStop = false,
  onSelect,
  onOpen,
  branches,
}: {
  node: ProjectThreadLineageNode;
  botBindings?: readonly CanvasBotBinding[] | undefined;
  active: boolean;
  focused: boolean;
  tabStop?: boolean;
  onSelect: () => void;
  onOpen: () => void;
  branches?: ReactNode;
}) {
  const cancelPending = useRef<(() => void) | null>(null);
  const pointerType = useRef("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release the deferred selection timer and document listeners on unmount
  useEffect(() => () => cancelPending.current?.(), []);

  function selectAfterClick() {
    cancelPending.current?.();
    const cancel = () => {
      clearTimeout(timer);
      document.removeEventListener("pointerdown", cancel, true);
      document.removeEventListener("keydown", cancel, true);
      cancelPending.current = null;
    };
    const timer = setTimeout(() => {
      cancel();
      onSelect();
    }, 200);
    cancelPending.current = cancel;
    document.addEventListener("pointerdown", cancel, true);
    document.addEventListener("keydown", cancel, true);
  }

  const handoff = node.facts?.handoff;
  const provider = handoff
    ? `${lineageInstanceLabel(handoff.from)} → ${lineageInstanceLabel(handoff.to)}`
    : lineageProviderLabel(node);
  const snippet = lineageSnippet(node.facts?.preview);
  const preview = snippet === node.title.trim() ? null : snippet;
  return (
    <div
      className="flex h-[120px] w-[270px] cursor-pointer flex-col overflow-hidden rounded-lg border border-border bg-card px-3 py-2 shadow-sm data-[archived=true]:bg-muted/50 data-[focused=true]:border-primary data-[focused=true]:ring-2 data-[focused=true]:ring-primary/15 has-[[data-lineage-title]:focus-visible]:ring-2 has-[[data-lineage-title]:focus-visible]:ring-ring has-[[data-lineage-title]:focus-visible]:ring-inset"
      data-focused={focused}
      data-archived={node.archived}
      onPointerDown={(event) => {
        pointerType.current = event.pointerType;
      }}
      onClick={(event) => {
        if (event.detail > 1) return;
        if (!node.archived && event.detail > 0 && pointerType.current === "mouse")
          selectAfterClick();
        else onSelect();
      }}
      onDoubleClick={() => {
        cancelPending.current?.();
        if (!node.archived) onOpen();
      }}
      onContextMenu={() => cancelPending.current?.()}
      role="presentation"
    >
      <div className="flex h-5 min-w-0 shrink-0 items-center gap-1 text-xs text-muted-foreground">
        <LineageRelation node={node} />
        {node.sourceUnavailable && (
          <span className="flex min-w-0 items-center gap-1 text-warning-foreground">
            <TriangleAlertIcon className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">
              <T>Source unavailable</T>
            </span>
          </span>
        )}
        {handoff && provider && (
          <SharedTooltipTrigger
            label={provider}
            render={<span className="ml-1 min-w-0 flex-1 truncate">{provider}</span>}
          />
        )}
        {branches && (
          <span
            className="ml-auto shrink-0"
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            role="presentation"
          >
            {branches}
          </span>
        )}
      </div>
      <div className="flex min-w-0 items-center gap-1.5">
        <SharedTooltipTrigger
          label={node.title}
          render={
            <button
              type="button"
              data-lineage-title="true"
              tabIndex={tabStop ? 0 : -1}
              aria-pressed={focused}
              onClick={(event) => {
                event.stopPropagation();
                if (event.detail > 1) return;
                if (node.archived) onSelect();
                else onOpen();
              }}
              onDoubleClick={(event) => event.stopPropagation()}
              className="min-w-0 truncate rounded-sm text-left text-sm font-medium outline-none hover:underline"
            >
              {node.title}
            </button>
          }
        />
        {active && (
          <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-2xs text-muted-foreground">
            <T>Current thread</T>
          </span>
        )}
        {focused && !active && (
          <span className="shrink-0 rounded bg-primary/10 px-1 py-0.5 text-2xs text-primary">
            <T>Selected</T>
          </span>
        )}
      </div>
      <p className="mt-1 min-h-4 truncate text-xs text-muted-foreground">
        {botBindings?.length ? <LineageBotBindings bindings={botBindings} /> : preview}
      </p>
      <div className="mt-auto flex min-w-0 items-center gap-1.5">
        <LineageStatus status={lineageStatus(node)} />
        {!handoff && provider && (
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{provider}</span>
        )}
        <span className="ml-auto max-w-[35%] shrink-0 truncate text-xs text-muted-foreground">
          <LineageUpdatedAt node={node} />
        </span>
      </div>
    </div>
  );
}

export function LineageBotBindings({ bindings }: { bindings: readonly CanvasBotBinding[] }) {
  return (
    <>
      {bindings.map((binding, index) => (
        <span key={`${binding.role}:${binding.botId}`}>
          {index > 0 ? " · " : null}
          {binding.role === "coordinator" ? <T>Coordinator</T> : <T>Worker</T>}: {binding.name}
        </span>
      ))}
    </>
  );
}
