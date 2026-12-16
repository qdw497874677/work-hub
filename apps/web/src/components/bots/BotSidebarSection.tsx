import {
  AuthOrchestrationReadScope,
  CommandId,
  type BotActiveWorker,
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
import { BotThreadIcon } from "./BotSidebarElements";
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
    ? snapshot.failures.length +
      snapshot.waitingItems.length +
      snapshot.pausedRoots.length +
      (snapshot.offers?.length ?? 0) +
      shells.filter(
        (shell) =>
          shell.environmentId === target &&
          (shell.hasPendingApprovals || shell.hasPendingUserInput),
      ).length
    : 0;
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const navigate = useNavigate();
  const [open, setOpen] = useState(!isMobile);
  const [roomsOpen, setRoomsOpen] = useState(false);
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
          {open
            ? readable.map((id) => (
                <BotEnvironment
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

function BotEnvironment({
  environmentId,
  label,
  closeMobile,
}: {
  environmentId: EnvironmentId;
  label: string | null;
  closeMobile: () => void;
}) {
  const commands = useBotCommands(environmentId);
  const [bots, setBots] = useState<readonly BotProfile[]>([]);
  const [error, setError] = useState(false);
  const [expandedBot, setExpandedBot] = useState<BotId | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follow bot revisions while this environment is visible
  useEffect(() => {
    let active = true;
    let sequence = 0;
    const load = () => {
      if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope)) return;
      const current = ++sequence;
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
    };
    const unsubscribe = commands.watch(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [commands, environmentId]);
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
      {bots.map((bot) => (
        <BotRow
          key={bot.id}
          environmentId={environmentId}
          bot={bot}
          closeMobile={closeMobile}
          open={expandedBot === bot.id}
          onToggle={() => setExpandedBot(expandedBot === bot.id ? null : bot.id)}
        />
      ))}
    </div>
  );
}

function BotRow({
  environmentId,
  bot,
  closeMobile,
  open,
  onToggle,
}: {
  environmentId: EnvironmentId;
  bot: BotProfile;
  closeMobile: () => void;
  open: boolean;
  onToggle: () => void;
}) {
  const commands = useBotCommands(environmentId);
  const navigate = useNavigate();
  const gt = useGT();
  const shells = useQuietThreadShells();
  const [detail, setDetail] = useState<BotDetail | null>(null);
  const [workers, setWorkers] = useState<readonly BotActiveWorker[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const homeShell = bot.homeThreadId
    ? shells.find((shell) => shell.environmentId === environmentId && shell.id === bot.homeThreadId)
    : null;
  const homeUnavailable =
    bot.homeThreadId !== null &&
    (!homeShell || homeShell.archivedAt !== null || homeShell.deletedAt !== null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetch details only while the bot is expanded
  useEffect(() => {
    if (!open) return;
    let active = true;
    let sequence = 0;
    const load = () => {
      if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope)) return;
      const current = ++sequence;
      void Promise.all([
        commands.detail({ botId: bot.id }),
        commands.activeWorkers({ botId: bot.id }),
      ])
        .then(([next, activeWorkers]) => {
          if (active && current === sequence) {
            setDetail(next);
            setWorkers(activeWorkers);
          }
        })
        .catch((e: unknown) => {
          if (active && current === sequence) setError(e instanceof Error ? e.message : String(e));
        });
    };
    const unsubscribe = commands.watch(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [commands, environmentId, bot.id, open]);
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
  const threadById = new Map(
    shells.filter((s) => s.environmentId === environmentId).map((s) => [s.id, s]),
  );
  const chats = [
    ...new Map(
      (detail?.chats ?? [])
        .filter(
          (c) =>
            c.kind === "chat" &&
            c.threadId !== bot.homeThreadId &&
            !threadById.get(c.threadId)?.archivedAt &&
            !threadById.get(c.threadId)?.deletedAt,
        )
        .sort((a, b) =>
          (threadById.get(b.threadId)?.updatedAt ?? b.createdAt).localeCompare(
            threadById.get(a.threadId)?.updatedAt ?? a.createdAt,
          ),
        )
        .map((c) => [c.threadId, c]),
    ).values(),
  ].slice(0, 5);
  return (
    <div>
      <div className="flex items-center">
        <SidebarMenuButton
          size="sm"
          onClick={() => chat("home")}
          disabled={
            busy || homeUnavailable || (!bot.homeThreadId && (!commands.canChat || bot.paused))
          }
        >
          <BotThreadIcon seed={bot.id} />
          <span className="min-w-0 flex-1 truncate">{bot.displayName}</span>
          {homeUnavailable ? (
            <span className="text-xs">
              <T>Unavailable</T>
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
          {bot.homeThreadId ? (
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
          {chats.map((c) => (
            <SidebarMenuSubItem key={c.threadId}>
              <SidebarMenuSubButton
                render={<button type="button" onClick={() => openThread(c.threadId)} />}
                size="sm"
              >
                <MessageSquareIcon />
                <span>{threadById.get(c.threadId)?.title ?? gt`Conversation`}</span>
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>
          ))}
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
          {workers.map((worker) => (
            <SidebarMenuSubItem key={`${worker.threadId}:${worker.workId}`}>
              <SidebarMenuSubButton
                render={<button type="button" onClick={() => openThread(worker.threadId)} />}
                size="sm"
              >
                <ActivityIcon />
                <span>{threadById.get(worker.threadId)?.title ?? gt`Active worker`}</span>
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>
          ))}
          {error ? (
            <SidebarMenuSubItem>
              <span role="alert" className="block px-2 text-xs text-destructive">
                {error}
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
      const current = ++sequence;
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
