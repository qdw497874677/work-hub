import {
  type BotId,
  type BotAttentionSnapshot,
  type BotProfile,
  type BotPostId,
  type BotRoomId,
  type BotWorkId,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";
import { useQuietThreadShells } from "../../state/entities";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useBotCommands } from "./botCommands";
import { BotRequestCard } from "./BotRequestCard";
import { loadBotRequestBindings } from "./botRequestBindings";
import { groupAttentionRequests } from "./botAttentionRequests";

export function BotAttention({
  environmentId,
  bots,
  attention,
  attentionError,
  onRefresh,
  onItem,
  onRoom,
}: {
  environmentId: EnvironmentId;
  bots: readonly BotProfile[];
  attention: BotAttentionSnapshot | null;
  attentionError: boolean;
  onRefresh: () => void;
  onItem: (botId: BotId, workId: BotWorkId) => void;
  onRoom: (roomId: BotRoomId, rootId: BotPostId) => void;
}) {
  const commands = useBotCommands(environmentId);
  const gt = useGT();
  const navigate = useNavigate();
  const [filter, setFilter] = useState<string>("all");
  const [reloadKey, setReloadKey] = useState(0);
  const shells = useQuietThreadShells();
  const pendingIds = shells
    .filter(
      (shell) =>
        shell.environmentId === environmentId &&
        (shell.hasPendingApprovals || shell.hasPendingUserInput),
    )
    .map((shell) => shell.id);
  const pendingKey = JSON.stringify([...new Set(pendingIds)].sort());
  const [bindings, setBindings] = useState<{
    environmentId: EnvironmentId;
    key: string;
    rows: readonly { botId: BotId; threadId: ThreadId }[];
  } | null>(null);
  const [bindingError, setBindingError] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- join native pending shells to their authorized bot bindings and refresh on bot revisions
  useEffect(() => {
    let active = true;
    let sequence = reloadKey;
    const ids = JSON.parse(pendingKey) as ThreadId[];
    const load = () => {
      sequence = sequence + 1;
      const current = sequence;
      void (async () => {
        const rows = await loadBotRequestBindings(ids, commands.threadBindings);
        if (active && current === sequence) {
          setBindings({ environmentId, key: pendingKey, rows });
          setBindingError(null);
        }
      })().catch(() => {
        if (active && current === sequence) {
          setBindings(null);
          setBindingError(gt`Could not load conversation requests.`);
        }
      });
    };
    load();
    const unsubscribe = commands.watch(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [commands, environmentId, gt, pendingKey, reloadKey]);
  const visibleItems =
    attention?.waitingItems.filter((item) => filter === "all" || item.botId === filter) ?? [];
  const held =
    attention?.pausedRoots.filter(
      (root) =>
        filter === "all" ||
        attention.rootParticipants.some(
          (participant) => participant.rootId === root.id && participant.botId === filter,
        ),
    ) ?? [];
  const name = (id: string | null) =>
    id === null ? gt`Conversation` : (bots.find((bot) => bot.id === id)?.displayName ?? id);
  const failures =
    attention?.failures.filter((failure) => filter === "all" || failure.botId === filter) ?? [];
  const currentBindings = bindings?.environmentId === environmentId && bindings.key === pendingKey;
  const pending = groupAttentionRequests(
    pendingIds,
    currentBindings ? bindings.rows : [],
    bots,
    filter,
  );
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold">
            <T>Needs You</T>
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            <T>
              Conversation requests, items and rooms that need your attention in this environment.
            </T>
          </p>
        </div>
        <div className="flex gap-2">
          <Select value={filter} onValueChange={(value) => value && setFilter(value)}>
            <SelectTrigger className="w-48">
              <SelectValue>{filter === "all" ? gt`All bots` : name(filter)}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="all">
                <T>All bots</T>
              </SelectItem>
              {bots.map((bot) => (
                <SelectItem key={bot.id} value={bot.id}>
                  {bot.displayName}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button
            variant="outline"
            onClick={() => {
              setReloadKey((n) => n + 1);
              onRefresh();
            }}
          >
            <T>Refresh</T>
          </Button>
        </div>
      </div>
      <section className="space-y-2">
        <h3 className="font-medium">
          <T>Conversation requests</T>
        </h3>
        {bindingError && filter !== "all" ? (
          <p role="alert" className="text-sm text-destructive">
            {bindingError}
          </p>
        ) : !currentBindings && filter !== "all" ? (
          <p className="text-sm text-muted-foreground">
            <T>Loading…</T>
          </p>
        ) : pending.size ? (
          [...pending].map(([threadId, matchedBots]) => (
            <BotRequestCard
              key={threadId}
              threadRef={{ environmentId, threadId }}
              bots={matchedBots}
              title={
                shells.find(
                  (shell) => shell.environmentId === environmentId && shell.id === threadId,
                )?.title ?? threadId
              }
            />
          ))
        ) : (
          <p className="text-sm text-muted-foreground">
            <T>No conversation requests.</T>
          </p>
        )}
      </section>
      {attentionError ? (
        <p role="alert" className="text-sm text-destructive">
          <T>Could not load items, rooms and delivery failures.</T>
        </p>
      ) : !attention ? (
        <p className="text-sm text-muted-foreground">
          <T>Loading…</T>
        </p>
      ) : (
        <div className="space-y-6">
          <section className="space-y-2">
            <h3 className="font-medium">
              <T>Delivery and run failures</T>
            </h3>
            {failures.length ? (
              failures.map((failure) => {
                const threadId =
                  failure.kind === "work"
                    ? failure.threadId
                    : failure.kind === "answer"
                      ? null
                      : failure.sourceThreadId;
                const id =
                  failure.kind === "work"
                    ? failure.threadId
                    : failure.kind === "schedule"
                      ? failure.messageId
                      : failure.id;
                return (
                  <article
                    key={`${failure.kind}:${id}`}
                    className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border p-4"
                  >
                    <div>
                      <p className="font-medium">
                        {failure.kind === "work" || failure.kind === "answer"
                          ? failure.title
                          : name(failure.botId)}
                      </p>
                      {failure.kind === "work" || failure.kind === "answer" ? (
                        <p className="text-sm text-muted-foreground">{name(failure.botId)}</p>
                      ) : null}
                      <p className="text-sm text-muted-foreground">
                        {failure.kind === "work" ? (
                          <T>Item worker</T>
                        ) : failure.kind === "answer" ? (
                          <T>Item answer</T>
                        ) : failure.kind === "action" ? (
                          <T>Bot action</T>
                        ) : (
                          <T>Scheduled task</T>
                        )}
                      </p>
                      <p className="mt-2 text-sm">
                        {"detail" in failure ? (
                          failure.detail
                        ) : failure.reason === "dispatch" ? (
                          <T>Worker dispatch could not be resumed.</T>
                        ) : failure.reason === "run" ? (
                          <T>The run failed or was stopped.</T>
                        ) : failure.reason === "stopped" ? (
                          <T>The worker was stopped before returning a result.</T>
                        ) : failure.reason === "no-result" ? (
                          <T>The run completed without a final result.</T>
                        ) : failure.reason === "unavailable" ? (
                          <T>The source or destination conversation is unavailable.</T>
                        ) : (
                          <T>The result could not be delivered or the run could not resume.</T>
                        )}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {failure.kind === "work" || failure.kind === "answer" ? (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => onItem(failure.botId, failure.workId)}
                        >
                          <T>Open item</T>
                        </Button>
                      ) : failure.kind === "schedule" ? (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() =>
                            void navigate({
                              to: "/settings/scheduled-tasks",
                              search: { environmentId, taskId: failure.taskId },
                            })
                          }
                        >
                          <T>Open schedule</T>
                        </Button>
                      ) : null}
                      {threadId !== null &&
                      shells.some(
                        (shell) => shell.environmentId === environmentId && shell.id === threadId,
                      ) ? (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() =>
                            void navigate({
                              to: "/$environmentId/$threadId",
                              params: {
                                environmentId,
                                threadId,
                              },
                            })
                          }
                        >
                          <T>Open conversation</T>
                        </Button>
                      ) : null}
                    </div>
                  </article>
                );
              })
            ) : (
              <p className="text-sm text-muted-foreground">
                <T>No delivery or run failures.</T>
              </p>
            )}
          </section>
          <section className="space-y-2">
            <h3 className="font-medium">
              <T>Waiting items</T>
            </h3>
            {visibleItems.length ? (
              visibleItems.map((item) => (
                <article
                  key={item.id}
                  className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border p-4"
                >
                  <div>
                    <p className="font-medium">{item.title}</p>
                    <p className="text-sm text-muted-foreground">{name(item.botId)}</p>
                    {item.waitingReason ? (
                      <p className="mt-2 whitespace-pre-wrap text-sm">{item.waitingReason}</p>
                    ) : null}
                  </div>
                  <Button variant="outline" size="sm" onClick={() => onItem(item.botId, item.id)}>
                    <T>Open item</T>
                  </Button>
                </article>
              ))
            ) : (
              <p className="text-sm text-muted-foreground">
                <T>No waiting items.</T>
              </p>
            )}
          </section>
          <section className="space-y-2">
            <h3 className="font-medium">
              <T>Paused room discussions</T>
            </h3>
            {held.length ? (
              held.map((root) => (
                <article
                  key={root.id}
                  className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border p-4"
                >
                  <div>
                    <p className="font-medium">{root.roomName}</p>
                    <p className="text-sm text-muted-foreground">{root.groupName}</p>
                    {root.reason ? <p className="mt-2 text-sm">{root.reason}</p> : null}
                  </div>
                  <Button variant="outline" size="sm" onClick={() => onRoom(root.roomId, root.id)}>
                    <T>Open room</T>
                  </Button>
                </article>
              ))
            ) : (
              <p className="text-sm text-muted-foreground">
                <T>No paused room discussions.</T>
              </p>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
