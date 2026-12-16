import type { ProjectThreadLineageNode } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { ArrowUpRightIcon, GitBranchIcon, GitForkIcon, XIcon } from "lucide-react";
import { Button } from "../ui/button";
import type { CanvasBotBinding } from "../bots/BotCoordinatorBindings";
import { lineageStatus } from "./ThreadLineageCanvasGraph";
import {
  LineageBotBindings,
  LineageRelation,
  LineageStatus,
  LineageUpdatedAt,
  lineageInstanceLabel,
  lineageProviderLabel,
  lineageSnippet,
} from "./ThreadLineageNodeCard";

export function ThreadLineagePreview({
  node,
  botBindings,
  parent,
  onOpen,
  onClose,
}: {
  node: ProjectThreadLineageNode;
  botBindings?: readonly CanvasBotBinding[] | undefined;
  parent: ProjectThreadLineageNode | undefined;
  onOpen: () => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const facts = node.facts;
  const hasMessageFacts =
    facts?.lastUserMessage !== undefined || facts?.lastAssistantMessage !== undefined;
  const userMessage = facts?.lastUserMessage?.trim();
  const assistantMessage = facts?.lastAssistantMessage?.trim();
  const legacyPreview = !hasMessageFacts ? lineageSnippet(facts?.preview) : null;
  const provider = lineageProviderLabel(node);
  return (
    <section
      className="flex h-full min-h-0 w-full flex-col overflow-hidden rounded-lg border border-border bg-card shadow-lg"
      aria-label={gt`Conversation preview`}
    >
      <header className="flex shrink-0 items-center justify-between gap-3 border-b px-4 py-3">
        <h2 className="text-sm font-semibold">
          <T>Conversation preview</T>
        </h2>
        <Button
          variant="ghost-muted"
          size="icon-xs"
          onClick={onClose}
          aria-label={gt`Close preview`}
        >
          <XIcon />
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h3 className="min-w-0 text-sm font-semibold break-words">{node.title}</h3>
          <LineageStatus status={lineageStatus(node)} />
        </div>
        {botBindings?.length ? (
          <p className="mt-2 text-xs text-muted-foreground">
            <LineageBotBindings bindings={botBindings} />
          </p>
        ) : null}
        <div className="mt-1 flex flex-wrap gap-x-2 text-xs text-muted-foreground">
          {provider && <span>{provider}</span>}
          {facts?.model && <span>{facts.model}</span>}
          <span>
            <LineageUpdatedAt node={node} />
          </span>
        </div>
        <div className="mt-4 flex items-start gap-1.5 text-xs text-muted-foreground">
          <LineageRelation node={node} />
          {parent && <span className="min-w-0 break-words">· {parent.title}</span>}
          {node.sourceUnavailable && (
            <span>
              · <T>Source unavailable</T>
            </span>
          )}
        </div>
        {node.relationship === "sideChat" && (
          <p className="mt-2 text-xs text-foreground/80">
            <T>
              Discuss separately; results are not automatically added to the original conversation.
            </T>
          </p>
        )}
        {facts?.handoff && (
          <div className="mt-4 text-xs text-muted-foreground">
            <p className="font-medium text-foreground">
              <T>Agent handoff</T>
            </p>
            <p className="mt-1 break-words">
              {lineageInstanceLabel(facts.handoff.from)} → {lineageInstanceLabel(facts.handoff.to)}
            </p>
          </div>
        )}
        {node.worktree && (
          <div className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
            <GitBranchIcon className="size-3" aria-hidden="true" />
            <T>Worktree</T>
          </div>
        )}
        {facts?.fork && (
          <div className="mt-2 flex items-start gap-1.5 text-xs text-muted-foreground">
            <GitForkIcon className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
            <span>
              {facts.fork.runOrdinal !== null && (
                <T>
                  Run <Var>{facts.fork.runOrdinal}</Var>
                </T>
              )}
              {facts.fork.runOrdinal !== null && facts.fork.preview && " · "}
              {facts.fork.preview}
            </span>
          </div>
        )}
        <div className="mt-5 border-t pt-4">
          <h4 className="text-xs font-medium text-muted-foreground">
            {hasMessageFacts ? <T>Recent messages</T> : <T>Message preview</T>}
          </h4>
          {userMessage && (
            <div className="mt-4">
              <p className="text-xs font-medium text-muted-foreground">
                <T>You</T>
              </p>
              <p className="mt-1 text-sm whitespace-pre-wrap break-words">{userMessage}</p>
            </div>
          )}
          {assistantMessage && (
            <div className="mt-4">
              <p className="text-xs font-medium text-muted-foreground">
                {provider ?? <T>Assistant</T>}
              </p>
              <p className="mt-1 text-sm whitespace-pre-wrap break-words">{assistantMessage}</p>
            </div>
          )}
          {legacyPreview && (
            <p className="mt-3 text-sm whitespace-pre-wrap break-words">{legacyPreview}</p>
          )}
          {!userMessage && !assistantMessage && !legacyPreview && (
            <p className="mt-3 text-sm text-muted-foreground">
              <T>No message preview available.</T>
            </p>
          )}
        </div>
      </div>
      <footer className="flex shrink-0 justify-end border-t px-4 py-3">
        {node.archived ? (
          <p className="text-xs text-foreground/80">
            <T>Preview only. Restore this conversation in Settings → Archive to open it.</T>
          </p>
        ) : (
          <Button size="sm" onClick={onOpen}>
            <T>Open conversation</T>
            <ArrowUpRightIcon />
          </Button>
        )}
      </footer>
    </section>
  );
}
