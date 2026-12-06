import type { ProjectThreadLineageNode } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import {
  ActivityIcon,
  ArchiveIcon,
  ArrowRightIcon,
  BotIcon,
  GitBranchIcon,
  GitForkIcon,
  MessageSquareIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { useNowMinute } from "~/hooks/useNowMinute";
import { T, Var } from "gt-react";
import type { ReactNode } from "react";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";

type Relation = "fork" | "subagent" | "sideChat";

function RelationIcon({ relation }: { relation: Relation | null }) {
  if (relation === "subagent") return <BotIcon className="size-3 shrink-0" aria-hidden="true" />;
  if (relation === "sideChat")
    return <MessageSquareIcon className="size-3 shrink-0" aria-hidden="true" />;
  return <GitForkIcon className="size-3 shrink-0" aria-hidden="true" />;
}

function RelationLabel({ relation }: { relation: Relation | null }) {
  if (relation === "subagent") return <T>Agent</T>;
  if (relation === "sideChat") return <T>Side chat</T>;
  return <T>Fork</T>;
}

function IconHint({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          role="img"
          className="inline-flex shrink-0 items-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={label}
    >
      {children}
    </SharedTooltipTrigger>
  );
}

/** Collapses SQL-previewed message text into one readable line. */
function lineageSnippet(text: string | null | undefined): string | null {
  const collapsed = text?.replace(/\s+/g, " ").trim();
  return collapsed ? collapsed : null;
}

/** Provider label with the model slug, e.g. "Claude · claude-opus-4-5". */
function lineageProviderLabel(node: ProjectThreadLineageNode): string | null {
  if (node.facts === undefined) return null;
  const provider = providerClients.get(node.facts.provider)?.label ?? String(node.facts.provider);
  return node.facts.model === null ? provider : `${provider} · ${node.facts.model}`;
}

export function ThreadLineageNodeCard({
  node,
  active,
  focused,
  onTitleClick,
  onOpen,
  branches,
  tabStop = false,
}: {
  node: ProjectThreadLineageNode;
  active: boolean;
  focused: boolean;
  onTitleClick: () => void;
  onOpen: () => void;
  branches?: ReactNode;
  /** The roving tab stop: only the focused card's title is reached with Tab. */
  tabStop?: boolean;
}) {
  const facts = node.facts;
  const fork = facts?.fork ?? null;
  const providerLabel = lineageProviderLabel(node);
  const previewText = lineageSnippet(facts?.preview);
  const preview = previewText === node.title.trim() ? null : previewText;
  const forkPreview = lineageSnippet(fork?.preview);
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const updated =
    facts === undefined
      ? null
      : formatRelativeTimeLabel(DateTime.formatIso(facts.updatedAt), nowMs);

  return (
    <div
      className="flex h-full flex-col overflow-hidden rounded-lg border border-border bg-card p-3 shadow-sm data-[archived=true]:bg-muted/50 data-[archived=true]:text-muted-foreground data-[focused=true]:border-primary/70 data-[focused=true]:ring-2 data-[focused=true]:ring-primary/15 has-[[data-lineage-title]:focus-visible]:ring-2 has-[[data-lineage-title]:focus-visible]:ring-ring has-[[data-lineage-title]:focus-visible]:ring-inset"
      data-focused={focused}
      data-archived={node.archived}
    >
      <div className="mb-1 flex h-4 shrink-0 items-center gap-1 text-2xs font-medium text-muted-foreground">
        {node.parentThreadId && (
          <IconHint label={<RelationLabel relation={node.relationship} />}>
            <RelationIcon relation={node.relationship} />
          </IconHint>
        )}
        {node.sourceUnavailable && (
          <IconHint label={<T>Source thread unavailable</T>}>
            <TriangleAlertIcon className="size-3 shrink-0 text-warning" aria-hidden="true" />
          </IconHint>
        )}
        {providerLabel !== null && facts !== undefined && (
          <span className="ml-auto flex min-w-0 items-center gap-1">
            <ProviderInstanceIcon
              driverKind={facts.provider}
              displayName={providerLabel}
              size="compact"
            />
            <span className="truncate">{providerLabel}</span>
          </span>
        )}
      </div>
      <SharedTooltipTrigger
        label={node.title}
        render={
          <button
            type="button"
            data-lineage-title="true"
            tabIndex={tabStop ? 0 : -1}
            onClick={onTitleClick}
            aria-pressed={focused}
            className="line-clamp-2 cursor-pointer rounded-sm text-left text-sm font-medium break-words outline-none hover:underline"
          >
            {node.title}
          </button>
        }
      />
      {preview !== null && (
        <p className="mt-0.5 line-clamp-2 shrink-0 text-2xs leading-snug break-words text-muted-foreground">
          {preview}
        </p>
      )}
      {fork !== null && (forkPreview !== null || fork.runOrdinal !== null) && (
        <div className="mt-1 flex min-w-0 shrink-0 items-center gap-1 text-2xs text-muted-foreground">
          <GitForkIcon className="size-3 shrink-0" aria-hidden="true" />
          {fork.runOrdinal !== null && (
            <span className="shrink-0">
              <T>
                Run <Var>{fork.runOrdinal}</Var>
              </T>
            </span>
          )}
          {forkPreview !== null && <span className="truncate">· {forkPreview}</span>}
        </div>
      )}
      <div className="mt-auto flex h-4 shrink-0 items-center gap-1.5 pt-1 text-2xs text-muted-foreground">
        {active && (
          <IconHint label={<T>Current conversation</T>}>
            <span className="size-1.5 rounded-full bg-primary" aria-hidden="true" />
          </IconHint>
        )}
        {node.archived && (
          <IconHint label={<T>Archived</T>}>
            <ArchiveIcon className="size-3 shrink-0" aria-hidden="true" />
          </IconHint>
        )}
        {node.running && (
          <IconHint label={<T>Running</T>}>
            <ActivityIcon className="size-3 shrink-0 text-primary" aria-hidden="true" />
          </IconHint>
        )}
        {node.worktree && (
          <IconHint label={<T>Worktree</T>}>
            <GitBranchIcon className="size-3 shrink-0" aria-hidden="true" />
          </IconHint>
        )}
        {updated !== null && updated !== "" && <span className="ml-auto shrink-0">{updated}</span>}
      </div>
      <div className="mt-auto flex h-6 shrink-0 items-center">
        {focused && !node.archived && !active && (
          <Button size="xs" variant="outline" onClick={onOpen}>
            <T>Open conversation</T>
            <ArrowRightIcon />
          </Button>
        )}
      </div>
      {branches}
    </div>
  );
}
