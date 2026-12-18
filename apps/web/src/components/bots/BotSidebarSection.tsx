import {
  AuthOrchestrationReadScope,
  CommandId,
  type BotActiveWorker,
  type BotAttentionSnapshot,
  type BotDetail,
  type BotId,
  type BotProfile,
  type BotRoomsSnapshot,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  InboxIcon,
  MessageSquareIcon,
  PlusIcon,
  SettingsIcon,
  UsersIcon,
  ActivityIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { randomUUID } from "~/lib/utils";
import { useQuietThreadShells } from "~/state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { readEnvironmentScope } from "~/state/session";
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useSidebarMobile,
} from "../ui/sidebar";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { BotAvatarBadge } from "./BotProfileForm";
import { botDirectoryAttentionCounts } from "./botPresentation";
import { botAttentionCount } from "./botAttentionRequests";
import { useBotAttention, useBotCommands } from "./botCommands";
import { useBotEnvironmentIds } from "./useBotEnvironmentIds";

export function BotSidebarSection() {
  const ids = useBotEnvironmentIds();
  const primary = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const readable = ids;
  const target = primary && readable.includes(primary) ? primary : (readable[0] ?? primary);
  const targetCommands = useBotCommands(target);
  const { attention: snapshot } = useBotAttention(
    target && readable.includes(target) ? target : null,
  );
  const shells = useQuietThreadShells();
  const attention = snapshot
    ? botAttentionCount(
        snapshot,
        shells.filter(
          (shell) =>
            shell.environmentId === target &&
            (shell.hasPendingApprovals || shell.hasPendingUserInput),
        ).length,
      )
    : 0;
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const navigate = useNavigate();
  const [open, setOpen] = useState(!isMobile);
  const [roomsOpen, setRoomsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const gt = useGT();
  const closeMobile = () => {
    if (isMobile) setOpenMobile(false);
  };
  const go = (
    environmentId: EnvironmentId | null,
    section?: "directory" | "rooms" | "attention" | "create",
  ) => {
    closeMobile();
    void navigate({ to: "/bots", search: { env: environmentId ?? undefined, section } });
  };

  if (ids.length === 0) {
    return (
      <SidebarGroup>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton onClick={() => go(primary)}>
              <BotIcon />
              <span>
                <T>Bots</T>
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarGroup>
    );
  }

  const shellsByEnvironment = new Map<EnvironmentId, Map<ThreadId, (typeof shells)[number]>>();
  if (open) {
    const readableIds = new Set(readable);
    for (const shell of shells) {
      if (!readableIds.has(shell.environmentId)) continue;
      let byId = shellsByEnvironment.get(shell.environmentId);
      if (!byId) {
        byId = new Map();
        shellsByEnvironment.set(shell.environmentId, byId);
      }
      byId.set(shell.id, shell);
    }
  }

  return (
    <SidebarGroup>
      <SidebarMenu>
        <SidebarMenuItem>
          <div className="flex items-center">
            <SidebarMenuButton onClick={() => go(target, "directory")}>
              <BotIcon />
              <span className="min-w-0 flex-1 truncate">
                <T>My Bots</T>
              </span>
            </SidebarMenuButton>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={open ? gt`Collapse bots` : gt`Expand bots`}
              aria-expanded={open}
              onClick={() => setOpen(!open)}
            >
              {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
            </Button>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Create bot`}
              disabled={!target || !readable.includes(target) || !targetCommands.canWrite}
              onClick={() => go(target, "create")}
            >
              <PlusIcon />
            </Button>
          </div>
          {open ? (
            <div className="px-2 pb-1 pt-1">
              <Input
                size="compact"
                type="search"
                aria-label={gt`Search bots and loaded conversations`}
                placeholder={gt`Search bots and loaded conversations`}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
          ) : null}
          {open
            ? readable.map((id) => (
                <BotEnvironment
                  key={id}
                  environmentId={id}
                  query={query}
                  threadById={shellsByEnvironment.get(id)}
                  label={
                    readable.length > 1
                      ? (environments.find((env) => env.environmentId === id)?.label ?? id)
                      : null
                  }
                  closeMobile={closeMobile}
                />
              ))
            : null}
        </SidebarMenuItem>
        <SidebarMenuItem>
          <div className="flex items-center">
            <SidebarMenuButton onClick={() => go(target, "rooms")}>
              <UsersIcon />
              <span className="min-w-0 flex-1 truncate">
                <T>Group chats</T>
              </span>
            </SidebarMenuButton>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Show rooms`}
              aria-expanded={roomsOpen}
              onClick={() => setRoomsOpen(!roomsOpen)}
            >
              {roomsOpen ? <ChevronDownIcon /> : <ChevronRightIcon />}
            </Button>
          </div>
          {roomsOpen
            ? readable.map((id) => (
                <RoomEnvironment
                  key={id}
                  environmentId={id}
                  label={
                    readable.length > 1
                      ? (environments.find((env) => env.environmentId === id)?.label ?? id)
                      : null
                  }
                  closeMobile={closeMobile}
                />
              ))
            : null}
        </SidebarMenuItem>
        <SidebarMenuItem>
          <SidebarMenuButton onClick={() => go(target, "attention")}>
            <InboxIcon />
            <span className="min-w-0 flex-1 truncate">
              <T>Needs my attention</T>
            </span>
            {attention > 0 ? <span className="text-xs tabular-nums">{attention}</span> : null}
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    </SidebarGroup>
  );
}

type ThreadShellMap = ReadonlyMap<ThreadId, ReturnType<typeof useQuietThreadShells>[number]>;

function matchesAvailableThread(
  threadById: ThreadShellMap | undefined,
  id: ThreadId,
  query: string,
) {
  const shell = threadById?.get(id);
  return (
    !!shell &&
    !shell.archivedAt &&
    !shell.deletedAt &&
    shell.title.toLocaleLowerCase().includes(query)
  );
}

function BotEnvironment({
  environmentId,
  label,
  closeMobile,
  query,
  threadById,
}: {
  environmentId: EnvironmentId;
  label: string | null;
  closeMobile: () => void;
  query: string;
  threadById: ThreadShellMap | undefined;
}) {
  const commands = useBotCommands(environmentId);
  const { attention } = useBotAttention(environmentId);
  const [bots, setBots] = useState<readonly BotProfile[]>([]);
  const [error, setError] = useState(false);
  const [expandedBot, setExpandedBot] = useState<BotId | null>(null);
  const [expanded, setExpanded] = useState<{
    botId: BotId;
    detail: BotDetail;
    workers: readonly BotActiveWorker[];
  } | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follow one environment's bot revisions and expanded detail
  useEffect(() => {
    let active = true;
    let sequence = 0;
    const load = () => {
      if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope)) return;
      sequence = sequence + 1;
      const current = sequence;
      if (expandedBot) {
        setExpanded((previous) =>
          previous?.botId === expandedBot ? { ...previous, workers: [] } : null,
        );
      }
      void commands
        .list()
        .then((next) => {
          if (active && current === sequence) {
            setBots(next);
            setError(false);
          }
        })
        .catch(() => {
          if (active && current === sequence) setError(true);
        });
      if (expandedBot) {
        void Promise.all([
          commands.detail({ botId: expandedBot }),
          commands.activeWorkers({ botId: expandedBot }),
        ])
          .then(([detail, workers]) => {
            if (active && current === sequence) {
              setExpanded({ botId: expandedBot, detail, workers });
              setDetailError(null);
            }
          })
          .catch((e: unknown) => {
            if (active && current === sequence) {
              setExpanded(null);
              setDetailError(e instanceof Error ? e.message : String(e));
            }
          });
      }
    };
    const unsubscribe = commands.watch(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [commands, environmentId, expandedBot]);
  const pendingBindings = bots.flatMap((bot) => {
    const threadIds = new Set<ThreadId>();
    if (bot.homeThreadId) threadIds.add(bot.homeThreadId);
    if (expanded?.botId === bot.id && expandedBot === bot.id) {
      for (const chat of expanded.detail.chats) threadIds.add(chat.threadId);
      for (const worker of expanded.workers) threadIds.add(worker.threadId);
    }
    return [...threadIds]
      .filter((id) => {
        const shell = threadById?.get(id);
        return shell && (shell.hasPendingApprovals || shell.hasPendingUserInput);
      })
      .map(() => ({ botId: bot.id }));
  });
  const counts = botDirectoryAttentionCounts(attention, pendingBindings);
  const filter = query.trim().toLocaleLowerCase();
  const visibleBots = bots.filter((bot) => {
    if (!filter) return true;
    if (
      [bot.displayName, bot.handle, bot.purpose].some((text) =>
        text.toLocaleLowerCase().includes(filter),
      )
    )
      return true;
    if (bot.homeThreadId && matchesAvailableThread(threadById, bot.homeThreadId, filter))
      return true;
    if (expandedBot !== bot.id || expanded?.botId !== bot.id) return false;
    return [...expanded.detail.chats, ...expanded.workers].some((item) =>
      matchesAvailableThread(threadById, item.threadId, filter),
    );
  });
  return (
    <div className="mt-1">
      {label ? (
        <div className="truncate px-3 py-1 text-xs text-muted-foreground">{label}</div>
      ) : null}
      {error ? (
        <div className="px-3 py-1 text-xs text-destructive">
          <T>Couldn't load bots.</T>
        </div>
      ) : null}
      {visibleBots.map((bot) => (
        <BotRow
          key={bot.id}
          environmentId={environmentId}
          bot={bot}
          attention={attention}
          attentionCount={counts.get(bot.id) ?? 0}
          threadById={threadById}
          detail={expanded?.botId === bot.id ? expanded.detail : null}
          workers={expanded?.botId === bot.id ? expanded.workers : []}
          detailError={expandedBot === bot.id ? detailError : null}
          query={filter}
          closeMobile={closeMobile}
          open={expandedBot === bot.id}
          onToggle={() => {
            setExpanded(null);
            setDetailError(null);
            setExpandedBot(expandedBot === bot.id ? null : bot.id);
          }}
        />
      ))}
      {filter && visibleBots.length === 0 && !error ? (
        <div className="px-3 py-2 text-xs text-muted-foreground">
          <T>No matching bots or loaded conversations.</T>
        </div>
      ) : null}
    </div>
  );
}

function BotRow({
  environmentId,
  bot,
  attention,
  attentionCount,
  threadById,
  detail,
  workers,
  detailError,
  query,
  closeMobile,
  open,
  onToggle,
}: {
  environmentId: EnvironmentId;
  bot: BotProfile;
  attention: BotAttentionSnapshot | null;
  attentionCount: number;
  threadById: ThreadShellMap | undefined;
  detail: BotDetail | null;
  workers: readonly BotActiveWorker[];
  detailError: string | null;
  query: string;
  closeMobile: () => void;
  open: boolean;
  onToggle: () => void;
}) {
  const commands = useBotCommands(environmentId);
  const navigate = useNavigate();
  const gt = useGT();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const homeShell = bot.homeThreadId ? threadById?.get(bot.homeThreadId) : null;
  const homeUnavailable =
    bot.homeThreadId !== null &&
    (!homeShell || homeShell.archivedAt !== null || homeShell.deletedAt !== null);
  const openThread = (threadId: ThreadId) => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope)) return;
    closeMobile();
    void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
  };
  const chat = (target: "home" | "new-chat") => {
    if (target === "home" && bot.homeThreadId) {
      if (!homeUnavailable) openThread(bot.homeThreadId);
      return;
    }
    if (
      !commands.canChat ||
      bot.paused ||
      busy ||
      !readEnvironmentScope(environmentId, AuthOrchestrationReadScope)
    )
      return;
    setBusy(true);
    setError(null);
    void commands
      .chat({ botId: bot.id, target, commandId: CommandId.make(randomUUID()) })
      .then((result) => openThread(result.threadId))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  const matchesIdentity =
    !query ||
    [bot.displayName, bot.handle, bot.purpose].some((text) =>
      text.toLocaleLowerCase().includes(query),
    );
  const matchesThread = (id: ThreadId) =>
    matchesIdentity || matchesAvailableThread(threadById, id, query);
  const chats = [
    ...new Map(
      (detail?.chats ?? [])
        .filter(
          (c) =>
            c.kind === "chat" &&
            c.threadId !== bot.homeThreadId &&
            !threadById?.get(c.threadId)?.archivedAt &&
            !threadById?.get(c.threadId)?.deletedAt &&
            matchesThread(c.threadId),
        )
        .sort((a, b) =>
          (threadById?.get(b.threadId)?.updatedAt ?? b.createdAt).localeCompare(
            threadById?.get(a.threadId)?.updatedAt ?? a.createdAt,
          ),
        )
        .map((c) => [c.threadId, c]),
    ).values(),
  ];
  const waiting = attention?.waitingItems.find((item) => item.botId === bot.id);
  const failure = attention?.failures.find((item) => item.botId === bot.id);
  const review = attention?.reviews?.find((item) => item.botId === bot.id);
  const inspection = attention?.inspections?.find((item) => item.botId === bot.id);
  const failureSummary =
    failure && "detail" in failure
      ? failure.detail
      : failure && "title" in failure
        ? failure.title
        : null;
  const summary = waiting?.waitingReason || waiting?.title || review?.title || inspection?.title;
  return (
    <div data-bot-sidebar-row>
      <div className="flex items-center">
        <SidebarMenuButton
          size="lg"
          onClick={() => chat("home")}
          disabled={
            busy || homeUnavailable || (!bot.homeThreadId && (!commands.canChat || bot.paused))
          }
        >
          <BotAvatarBadge bot={bot} size="sm" />
          <span className="min-w-0 flex-1 text-left">
            <span className="block truncate text-sm text-sidebar-foreground">
              {bot.displayName}
            </span>
            <span className="block truncate text-xs text-muted-foreground">
              {homeUnavailable ? (
                <T>Unavailable</T>
              ) : bot.paused ? (
                <T>Paused</T>
              ) : failure ? (
                <>
                  <T>Failed</T>
                  {failureSummary ? ` · ${failureSummary}` : null}
                </>
              ) : summary ? (
                summary
              ) : attentionCount > 0 ? (
                <T>Needs my attention</T>
              ) : (
                `@${bot.handle}`
              )}
            </span>
          </span>
          {attentionCount > 0 ? (
            <span
              className="rounded-full bg-destructive/10 px-1.5 py-0.5 text-xs font-medium tabular-nums text-destructive"
              aria-label={gt`Needs my attention: ${{ count: attentionCount }}`}
            >
              {attentionCount}
            </span>
          ) : null}
        </SidebarMenuButton>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={open ? gt`Collapse bot` : gt`Expand bot`}
          aria-expanded={open}
          onClick={onToggle}
        >
          {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
        </Button>
      </div>
      {open ? (
        <SidebarMenuSub>
          {bot.homeThreadId && matchesThread(bot.homeThreadId) ? (
            <SidebarMenuSubItem>
              <SidebarMenuSubButton
                render={
                  <button
                    type="button"
                    disabled={homeUnavailable}
                    onClick={() => openThread(bot.homeThreadId!)}
                  />
                }
                size="sm"
              >
                <MessageSquareIcon />
                <span>{homeUnavailable ? <T>Home unavailable</T> : <T>Home conversation</T>}</span>
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>
          ) : null}
          {(showAll ? chats : chats.slice(0, 5)).map((c) => (
            <SidebarMenuSubItem key={c.threadId}>
              <SidebarMenuSubButton
                render={<button type="button" onClick={() => openThread(c.threadId)} />}
                size="sm"
              >
                <MessageSquareIcon />
                <span>{threadById?.get(c.threadId)?.title ?? gt`Conversation`}</span>
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>
          ))}
          {chats.length > 5 ? (
            <SidebarMenuSubItem>
              <SidebarMenuSubButton
                render={<button type="button" onClick={() => setShowAll(!showAll)} />}
                size="sm"
              >
                <span>{showAll ? <T>Show less</T> : <T>Show more</T>}</span>
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>
          ) : null}
          <SidebarMenuSubItem>
            <SidebarMenuSubButton
              render={
                <button
                  type="button"
                  disabled={!commands.canChat || bot.paused || busy}
                  onClick={() => chat("new-chat")}
                />
              }
              size="sm"
            >
              <PlusIcon />
              <span>
                <T>New conversation</T>
              </span>
            </SidebarMenuSubButton>
          </SidebarMenuSubItem>
          <SidebarMenuSubItem>
            <SidebarMenuSubButton
              render={
                <button
                  type="button"
                  onClick={() => {
                    closeMobile();
                    void navigate({
                      to: "/bots",
                      search: { env: environmentId, section: "settings", bot: bot.id },
                    });
                  }}
                />
              }
              size="sm"
            >
              <SettingsIcon />
              <span>
                <T>Bot settings</T>
              </span>
            </SidebarMenuSubButton>
          </SidebarMenuSubItem>
          {workers
            .filter((worker) => {
              const shell = threadById?.get(worker.threadId);
              return !shell?.archivedAt && !shell?.deletedAt && matchesThread(worker.threadId);
            })
            .map((worker) => (
              <SidebarMenuSubItem key={`${worker.threadId}:${worker.workId}`}>
                <SidebarMenuSubButton
                  render={<button type="button" onClick={() => openThread(worker.threadId)} />}
                  size="sm"
                >
                  <ActivityIcon />
                  <span>{threadById?.get(worker.threadId)?.title ?? gt`Worker`}</span>
                </SidebarMenuSubButton>
              </SidebarMenuSubItem>
            ))}
          {detailError || error ? (
            <SidebarMenuSubItem>
              <span role="alert" className="block px-2 text-xs text-destructive">
                {error || detailError}
              </span>
            </SidebarMenuSubItem>
          ) : null}
        </SidebarMenuSub>
      ) : error ? (
        <span role="alert" className="block px-2 text-xs text-destructive">
          {error}
        </span>
      ) : null}
    </div>
  );
}

function RoomEnvironment({
  environmentId,
  label,
  closeMobile,
}: {
  environmentId: EnvironmentId;
  label: string | null;
  closeMobile: () => void;
}) {
  const commands = useBotCommands(environmentId);
  const navigate = useNavigate();
  const [snapshot, setSnapshot] = useState<BotRoomsSnapshot | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follow room revisions only while rooms are expanded
  useEffect(() => {
    let active = true;
    let sequence = 0;
    const load = () => {
      if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope)) return;
      sequence = sequence + 1;
      const current = sequence;
      void commands
        .rooms()
        .then((next) => {
          if (active && current === sequence) setSnapshot(next);
        })
        .catch(() => {
          if (active && current === sequence) setSnapshot(null);
        });
    };
    const unsubscribe = commands.watch(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [commands, environmentId]);
  return (
    <SidebarMenuSub>
      {label ? (
        <SidebarMenuSubItem>
          <span className="block truncate px-2 text-xs text-muted-foreground">{label}</span>
        </SidebarMenuSubItem>
      ) : null}
      {snapshot?.rooms.map((room) => (
        <SidebarMenuSubItem key={room.id}>
          <SidebarMenuSubButton
            render={
              <button
                type="button"
                onClick={() => {
                  closeMobile();
                  void navigate({
                    to: "/bots",
                    search: { env: environmentId, section: "rooms", room: room.id },
                  });
                }}
              />
            }
            size="sm"
          >
            <MessageSquareIcon />
            <span>
              {snapshot.groups.find((group) => group.id === room.groupId)?.name
                ? `${snapshot.groups.find((group) => group.id === room.groupId)?.name} / ${room.name}`
                : room.name}
            </span>
          </SidebarMenuSubButton>
        </SidebarMenuSubItem>
      ))}
    </SidebarMenuSub>
  );
}
