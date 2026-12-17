import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import type {
  BotActiveWorker,
  BotAttentionSnapshot,
  BotDetail,
  BotWork,
  BotWorkId,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, MessageSquareIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useQuietThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { SettingsSection } from "../settings/settingsLayout";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { useBotCommands } from "./botCommands";

export function BotOverview({
  environmentId,
  detail,
  attention,
  attentionCount,
  attentionError,
  onOpenChat,
  onOpenItem,
  onNewChat,
  canChat,
}: {
  environmentId: EnvironmentId;
  detail: BotDetail;
  attention: BotAttentionSnapshot | null;
  attentionCount: number;
  attentionError: boolean;
  onOpenChat: (id: ThreadId) => void;
  onOpenItem: (work: BotWorkId) => void;
  onNewChat: () => void;
  canChat: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const commands = useBotCommands(environmentId);
  const shells = useQuietThreadShells();
  const schedules = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
    useMessages(),
  );
  const [search, setSearch] = useState("");
  const [activity, setActivity] = useState<{
    work: readonly BotWork[];
    workers: readonly BotActiveWorker[];
  } | null>(null);
  const [activityError, setActivityError] = useState(false);
  const botId = detail.bot.id;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe to this bot's live work while the overview is visible
  useEffect(() => {
    let active = true;
    let running = false;
    let dirty = false;
    const load = () => {
      if (running) {
        dirty = true;
        return;
      }
      running = true;
      void Promise.all([commands.listWork({ botId }), commands.activeWorkers({ botId })])
        .then(
          ([work, workers]) => {
            if (active && !dirty) {
              setActivity({ work, workers });
              setActivityError(false);
            }
          },
          () => {
            if (active && !dirty) {
              setActivity(null);
              setActivityError(true);
            }
          },
        )
        .then(() => {
          running = false;
          if (active && dirty) {
            dirty = false;
            load();
          }
        });
    };
    const unsubscribe = commands.watch(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [commands, botId]);
  const waiting = attention?.waitingItems.filter((item) => item.botId === botId) ?? [];
  const reviews = attention?.reviews?.filter((item) => item.botId === botId) ?? [];
  const inspections = attention?.inspections?.filter((item) => item.botId === botId) ?? [];
  const shownAttention =
    Math.min(waiting.length, 3) + Math.min(reviews.length, 3) + Math.min(inspections.length, 3);
  const shellsById = new Map(
    shells
      .filter((shell) => shell.environmentId === environmentId)
      .map((shell) => [shell.id, shell]),
  );
  const workById = new Map(activity?.work.map((work) => [work.id, work]));
  const chatIds = new Set(detail.chats.map((chat) => chat.threadId));
  const workersByChat = new Map<ThreadId, BotActiveWorker[]>();
  const otherWorkers: BotActiveWorker[] = [];
  for (const worker of activity?.workers ?? []) {
    const source = workById.get(worker.workId)?.source;
    if (source?.kind === "thread" && chatIds.has(source.threadId)) {
      const grouped = workersByChat.get(source.threadId) ?? [];
      grouped.push(worker);
      workersByChat.set(source.threadId, grouped);
    } else otherWorkers.push(worker);
  }
  const matchingChats = detail.chats.filter((chat) => {
    const shell = shellsById.get(chat.threadId);
    return (shell?.title ?? (chat.kind === "home" ? gt`Home chat` : gt`Chat`))
      .toLocaleLowerCase()
      .includes(search.toLocaleLowerCase());
  });
  const matchingOtherWorkers = otherWorkers.filter((worker) =>
    (workById.get(worker.workId)?.title ?? gt`Worker`)
      .toLocaleLowerCase()
      .includes(search.toLocaleLowerCase()),
  );
  const nextSchedules = (schedules.data?.tasks ?? [])
    .filter(
      (task) =>
        task.botSchedule?.botId === botId &&
        task.enabled &&
        task.nextRunAt &&
        !task.blockedByPolicy,
    )
    .sort((a, b) => (a.nextRunAt ?? "").localeCompare(b.nextRunAt ?? ""))
    .slice(0, 3);
  const goAttention = () =>
    void navigate({
      to: "/bots",
      search: { env: environmentId, section: "attention", bot: botId },
    });
  const goSchedules = () =>
    void navigate({
      to: "/bots",
      search: { env: environmentId, section: "schedules", bot: botId },
    });
  return (
    <div className="space-y-6">
      <SettingsSection
        title={gt`Needs You`}
        headerAction={
          <Button size="sm" variant="ghost" onClick={goAttention}>
            <T>See all</T>
          </Button>
        }
      >
        {attentionError ? (
          <p
            role="alert"
            className="px-4 py-3 text-sm text-destructive"
          >{gt`Could not load bot activity.`}</p>
        ) : attention === null ? (
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>Loading…</T>
          </p>
        ) : shownAttention === 0 && attentionCount === 0 ? (
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>No waiting items, reviews or inspection suggestions.</T>
          </p>
        ) : (
          <div className="divide-y">
            {waiting.slice(0, 3).map((item) => (
              <button
                key={`waiting:${item.id}`}
                type="button"
                onClick={() => onOpenItem(item.id)}
                className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-accent/50"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{item.title}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {item.waitingReason || gt`Waiting for you`}
                  </span>
                </span>
                <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
              </button>
            ))}
            {reviews.slice(0, 3).map((item) => (
              <button
                key={`review:${item.workId}`}
                type="button"
                onClick={() => onOpenItem(item.workId)}
                className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-accent/50"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{item.title}</span>
                  <span className="text-xs text-muted-foreground">
                    <T>Result ready for review</T>
                  </span>
                </span>
                <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
              </button>
            ))}
            {inspections.slice(0, 3).map((item) => (
              <button
                key={`inspection:${item.evidence}`}
                type="button"
                onClick={goAttention}
                className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-accent/50"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{item.title}</span>
                  <span className="text-xs text-muted-foreground">
                    <T>Inspection suggestion</T>
                  </span>
                </span>
                <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
              </button>
            ))}
            {attentionCount > shownAttention ? (
              <button
                type="button"
                onClick={goAttention}
                className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-accent/50"
              >
                <span className="min-w-0 flex-1 text-sm font-medium">{gt`Needs my attention: ${{ count: attentionCount }}`}</span>
                <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
              </button>
            ) : null}
          </div>
        )}
      </SettingsSection>
      <SettingsSection title={gt`Recent chats`}>
        <div className="p-3">
          <Input
            aria-label={gt`Search chats`}
            placeholder={gt`Search chats`}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        {matchingChats.length === 0 && matchingOtherWorkers.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 pb-4 text-sm text-muted-foreground">
            <span>{search ? <T>No matching chats.</T> : <T>No chats yet.</T>}</span>
            {!search && detail.chats.length === 0 ? (
              <Button size="sm" variant="outline" disabled={!canChat} onClick={onNewChat}>
                <T>New chat</T>
              </Button>
            ) : null}
          </div>
        ) : (
          matchingChats.map((chat) => {
            const shell = shellsById.get(chat.threadId);
            const related = workersByChat.get(chat.threadId) ?? [];
            return (
              <div key={chat.threadId} className="border-t">
                <button
                  type="button"
                  disabled={!shell || !!shell.archivedAt || !!shell.deletedAt}
                  onClick={() => onOpenChat(chat.threadId)}
                  className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-accent/50"
                >
                  <MessageSquareIcon className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">
                      {shell?.title || (chat.kind === "home" ? gt`Home chat` : gt`Chat`)}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      <time>{new Date(chat.createdAt).toLocaleString()}</time>
                    </span>
                  </span>
                  {chat.kind === "home" ? (
                    <Badge variant="info" size="sm">
                      <T>Home</T>
                    </Badge>
                  ) : null}
                  {!shell || shell.deletedAt ? (
                    <Badge size="sm">
                      <T>Unavailable</T>
                    </Badge>
                  ) : shell.archivedAt ? (
                    <Badge size="sm">
                      <T>Archived</T>
                    </Badge>
                  ) : shell.hasPendingApprovals || shell.hasPendingUserInput ? (
                    <Badge size="sm">
                      <T>Needs You</T>
                    </Badge>
                  ) : shell && threadRuntimeIsActive(shell.runtime) ? (
                    <Badge size="sm">
                      <T>Running</T>
                    </Badge>
                  ) : null}
                  <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
                </button>
                {related.map((worker) => (
                  <button
                    key={`${worker.workId}:${worker.threadId}`}
                    type="button"
                    disabled={
                      !shellsById.has(worker.threadId) ||
                      !!shellsById.get(worker.threadId)?.archivedAt ||
                      !!shellsById.get(worker.threadId)?.deletedAt
                    }
                    onClick={() => onOpenChat(worker.threadId)}
                    className="flex w-full items-center gap-2 px-4 py-2 pl-11 text-left text-xs hover:bg-accent/50"
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {workById.get(worker.workId)?.title ?? gt`Worker`}
                    </span>
                    <span className="text-muted-foreground">
                      {!shellsById.has(worker.threadId) ||
                      shellsById.get(worker.threadId)?.deletedAt ? (
                        <T>Unavailable</T>
                      ) : shellsById.get(worker.threadId)?.archivedAt ? (
                        <T>Archived</T>
                      ) : (
                        <T>Open worker</T>
                      )}
                    </span>
                    <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
                  </button>
                ))}
              </div>
            );
          })
        )}
        {activityError ? (
          <p role="alert" className="px-4 py-2 text-xs text-destructive">
            <T>Could not load bot activity.</T>
          </p>
        ) : null}
        {matchingOtherWorkers.map((worker) => (
          <button
            key={`${worker.workId}:${worker.threadId}`}
            type="button"
            disabled={
              !shellsById.has(worker.threadId) ||
              !!shellsById.get(worker.threadId)?.archivedAt ||
              !!shellsById.get(worker.threadId)?.deletedAt
            }
            onClick={() => onOpenChat(worker.threadId)}
            className="flex w-full items-center gap-2 border-t px-4 py-3 text-left text-sm hover:bg-accent/50"
          >
            <span className="min-w-0 flex-1 truncate">
              {workById.get(worker.workId)?.title ?? gt`Worker`}
            </span>
            <span className="text-xs text-muted-foreground">
              {!shellsById.has(worker.threadId) || shellsById.get(worker.threadId)?.deletedAt ? (
                <T>Unavailable</T>
              ) : shellsById.get(worker.threadId)?.archivedAt ? (
                <T>Archived</T>
              ) : (
                <T>Open worker</T>
              )}
            </span>
            <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
          </button>
        ))}
      </SettingsSection>
      {nextSchedules.length > 0 ? (
        <SettingsSection
          title={gt`Upcoming automations`}
          headerAction={
            <Button size="sm" variant="ghost" onClick={goSchedules}>
              <T>Schedules</T>
            </Button>
          }
        >
          {nextSchedules.map((task) => (
            <button
              key={task.id}
              type="button"
              onClick={goSchedules}
              className="flex w-full items-center gap-3 border-t px-4 py-3 text-left hover:bg-accent/50"
            >
              <span className="min-w-0 flex-1 truncate text-sm">{task.title}</span>
              <time className="shrink-0 text-xs text-muted-foreground">
                {task.nextRunAt ? new Date(task.nextRunAt).toLocaleString() : null}
              </time>
            </button>
          ))}
        </SettingsSection>
      ) : null}
    </div>
  );
}
