import {
  BotId,
  CommandId,
  EnvironmentId,
  type BotAttentionSnapshot,
  type BotDetail,
  type BotHomeFile,
  type BotHomeFileName,
  type BotPostId,
  type BotProfile,
  type BotRoomId,
  type BotWorkId,
  type EnvironmentId as EnvironmentIdType,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, Var, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  BotIcon,
  ChevronRightIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PauseCircleIcon,
  PlayCircleIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { isElectron } from "../../env";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { randomUUID } from "~/lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import {
  useEnvironmentProviders,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { runtimeModeConfig } from "../chat/runtimeModeConfig";
import { SettingsGroup } from "../settings/SettingsGroup";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { BotActiveWorkers } from "./BotActiveWorkers";
import { BotAttention } from "./BotAttention";
import { BotHomeEditor } from "./BotHomeEditor";
import { BotItems } from "./BotItems";
import { BotAvatarBadge, BotProfileForm, NewBotDialog } from "./BotProfileForm";
import { BotRooms } from "./BotRooms";
import { BotSchedules } from "./BotSchedules";
import { useBotCommands } from "./botCommands";
import { botDirectoryAttentionCounts } from "./botPresentation";
import { loadBotRequestBindings } from "./botRequestBindings";
import { isBotHomeProjectId } from "./botSidebar";
import { useBotEnvironmentIds } from "./useBotEnvironmentIds";

type Section = "directory" | "rooms" | "attention" | "home" | "items" | "schedules" | "settings";

export function BotsPage() {
  const gt = useGT();
  const search = useSearch({ from: "/_chat/bots" });
  const navigate = useNavigate();
  const ids = useBotEnvironmentIds();
  const primary = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const asked = search.env ? EnvironmentId.make(search.env) : null;
  const environmentId = asked ?? (primary && ids.includes(primary) ? primary : (ids[0] ?? null));
  const available = environmentId !== null && ids.includes(environmentId);

  if (available && environmentId) {
    return <BotsWorkspace key={environmentId} environmentId={environmentId} ids={ids} />;
  }

  return (
    <SidebarInset {...workspaceAreaProps("bots", 1)} className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <WorkspaceBreadcrumb ariaLabel={gt`Bots`} className="min-w-0 flex-1">
          <WorkspaceBreadcrumbItem current>
            <h1 className="truncate font-semibold">
              <T>Bots</T>
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        {ids.length > 1 ? (
          <div className="ml-auto w-44">
            <Select
              value={environmentId}
              onValueChange={(id) => {
                if (id) void navigate({ to: "/bots", search: { env: id } });
              }}
            >
              <SelectTrigger size="sm">
                <SelectValue>
                  {environments.find((e) => e.environmentId === environmentId)?.label ??
                    environmentId}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {ids.map((id) => (
                  <SelectItem key={id} value={id}>
                    {environments.find((e) => e.environmentId === id)?.label ?? id}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        ) : null}
      </WorkspacePageHeader>
      <main className="min-h-0 flex-1 overflow-y-auto">
        <WorkspacePageContainer width="wide">
          <SettingsGroup divided={false}>
            <Empty size="compact">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <BotIcon />
                </EmptyMedia>
                <EmptyTitle>
                  <T>Bots are unavailable</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>Connect an environment and enable Bots in Settings → Labs to get started.</T>
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </SettingsGroup>
        </WorkspacePageContainer>
      </main>
    </SidebarInset>
  );
}

function BotsWorkspace({
  environmentId,
  ids,
}: {
  environmentId: EnvironmentIdType;
  ids: readonly EnvironmentIdType[];
}) {
  const commands = useBotCommands(environmentId);
  const navigate = useNavigate();
  const gt = useGT();
  const messages = useMessages();
  const { environments } = useEnvironments();
  const settings = useEnvironmentSettings(environmentId);
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const projects = useProjects().filter(
    (p) => p.environmentId === environmentId && !isBotHomeProjectId(p.id),
  );

  const [bots, setBots] = useState<readonly BotProfile[]>([]);
  const [attention, setAttention] = useState<BotAttentionSnapshot | null>(null);
  const [attentionError, setAttentionError] = useState(false);
  const [attentionReloadKey, setAttentionReloadKey] = useState(0);
  const [createOpen, setCreateOpen] = useState(false);
  const shells = useQuietThreadShells();
  const pendingIds = shells
    .filter(
      (shell) =>
        shell.environmentId === environmentId &&
        (shell.hasPendingApprovals || shell.hasPendingUserInput),
    )
    .map((shell) => shell.id);
  const pendingKey = JSON.stringify([...new Set(pendingIds)].sort());
  const [pendingBindings, setPendingBindings] = useState<
    readonly { botId: BotId; threadId: ThreadId }[]
  >([]);

  const [detail, setDetail] = useState<BotDetail | null>(null);
  const [section, setSection] = useState<Section>("directory");
  const [attentionWorkId, setAttentionWorkId] = useState<BotWorkId | null>(null);
  const [attentionRoom, setAttentionRoom] = useState<{
    roomId: BotRoomId;
    rootId: BotPostId;
  } | null>(null);
  const [activeHomeFile, setActiveHomeFile] = useState<BotHomeFileName | null>(null);
  const [file, setFile] = useState<{ name: BotHomeFileName; data: BotHomeFile } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const pendingCount = new Set(pendingIds).size;
  const attentionCount =
    attention === null
      ? null
      : pendingCount +
        attention.failures.length +
        attention.waitingItems.length +
        attention.pausedRoots.length;
  const botAttentionCounts = botDirectoryAttentionCounts(attention, pendingBindings);

  async function refresh() {
    setBots(await commands.list());
  }

  async function openBot(
    id: BotId,
    targetSection: "home" | "items" | "schedules" | "settings" = "home",
  ) {
    setDetail(await commands.detail({ botId: id }));
    setFile(null);
    setActiveHomeFile(null);
    setSection(targetSection);
  }

  async function act(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setBusy(false);
  }

  const selectedBotId = detail?.bot.id;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe to server revisions for this environment
  useEffect(() => {
    let active = true;
    let sequence = attentionReloadKey;
    const idsForPending = JSON.parse(pendingKey) as ThreadId[];
    const load = () => {
      sequence = sequence + 1;
      const current = sequence;
      void commands
        .list()
        .then((next) => {
          if (active && current === sequence) setBots(next);
        })
        .catch((e: unknown) => {
          if (active) setError(e instanceof Error ? e.message : String(e));
        });
      void commands
        .attentionFailures()
        .then((next) => {
          if (active && current === sequence) {
            setAttention(next);
            setAttentionError(false);
          }
        })
        .catch(() => {
          if (active && current === sequence) {
            setAttention(null);
            setAttentionError(true);
          }
        });
      void loadBotRequestBindings(idsForPending, commands.threadBindings)
        .then((next) => {
          if (active && current === sequence) setPendingBindings(next);
        })
        .catch(() => {
          if (active && current === sequence) setPendingBindings([]);
        });
      if (selectedBotId)
        void commands
          .detail({ botId: selectedBotId })
          .then((next) => {
            if (active && current === sequence) setDetail(next);
          })
          .catch((e: unknown) => {
            if (active) setError(e instanceof Error ? e.message : String(e));
          });
    };
    load();
    const unsubscribe = commands.watch(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [commands, selectedBotId, attentionReloadKey, pendingKey]);

  const bot = detail?.bot;
  const inBotWorkspace =
    Boolean(bot && detail) &&
    (section === "home" ||
      section === "items" ||
      section === "schedules" ||
      section === "settings");

  const openThread = (threadId: ThreadId) =>
    void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });

  async function confirmDestructive(prompt: string): Promise<boolean> {
    return (
      (await requestConfirmDialog(prompt, { variant: "destructive" })) ?? window.confirm(prompt)
    );
  }

  async function chat(targetBotId: BotId, target: "home" | "restart-home" | "new-chat") {
    if (
      target === "restart-home" &&
      !(await confirmDestructive(
        gt`Start a fresh Home chat? Your previous chats will remain in history.`,
      ))
    )
      return;
    const result = await commands.chat({
      botId: targetBotId,
      target,
      commandId: CommandId.make(randomUUID()),
    });
    openThread(result.threadId);
  }

  const formatBotModelLabel = (candidate: BotProfile) => {
    const entry = entries.find((item) => item.instanceId === candidate.modelSelection.instanceId);
    const modelName =
      entry?.models.find((m) => m.slug === candidate.modelSelection.model)?.name ??
      candidate.modelSelection.model;
    return entry ? `${entry.displayName} · ${modelName}` : modelName;
  };

  return (
    <SidebarInset {...workspaceAreaProps("bots", 1)} className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <WorkspaceBreadcrumb ariaLabel={gt`Bots`} className="min-w-0 flex-1">
          <WorkspaceBreadcrumbItem current={!inBotWorkspace}>
            {inBotWorkspace ? (
              <button
                type="button"
                onClick={() => setSection("directory")}
                className="inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <WorkspaceBreadcrumbText>
                  <T>Bots</T>
                </WorkspaceBreadcrumbText>
              </button>
            ) : (
              <h1 className="truncate font-semibold">
                <T>Bots</T>
              </h1>
            )}
          </WorkspaceBreadcrumbItem>
          {inBotWorkspace && bot ? (
            <>
              <WorkspaceBreadcrumbSeparator>
                <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
              </WorkspaceBreadcrumbSeparator>
              <WorkspaceBreadcrumbItem current className="min-w-0">
                <span className="flex min-w-0 items-center gap-2">
                  <BotAvatarBadge bot={bot} size="xs" />
                  <WorkspaceBreadcrumbText className="font-medium">
                    {bot.displayName}
                  </WorkspaceBreadcrumbText>
                </span>
              </WorkspaceBreadcrumbItem>
            </>
          ) : null}
        </WorkspaceBreadcrumb>

        <div className="ml-auto flex shrink-0 items-center gap-2">
          {ids.length > 1 ? (
            <Select
              value={environmentId}
              onValueChange={(id) => {
                if (id) void navigate({ to: "/bots", search: { env: id } });
              }}
            >
              <SelectTrigger size="sm" className="w-36 sm:w-44">
                <SelectValue>
                  {environments.find((e) => e.environmentId === environmentId)?.label ??
                    environmentId}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {ids.map((id) => (
                  <SelectItem key={id} value={id}>
                    {environments.find((e) => e.environmentId === id)?.label ?? id}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          <Button size="sm" disabled={!commands.canWrite} onClick={() => setCreateOpen(true)}>
            <PlusIcon />
            <T>New bot</T>
          </Button>
        </div>
      </WorkspacePageHeader>

      <main className="min-h-0 flex-1 overflow-y-auto">
        <WorkspacePageContainer
          width="wide"
          className={section === "rooms" ? "flex h-full min-h-0 flex-col pb-5" : undefined}
        >
          {!inBotWorkspace ? (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
              <ToggleGroup
                aria-label={gt`Bot sections`}
                value={[section]}
                onValueChange={(values) => {
                  const next = values[0];
                  if (next === "directory" || next === "attention") setSection(next);
                  else if (next === "rooms") {
                    setAttentionRoom(null);
                    setSection("rooms");
                  }
                }}
              >
                <Toggle value="directory">
                  <T>Bots</T>
                  {bots.length > 0 ? (
                    <span className="text-xs text-muted-foreground">({bots.length})</span>
                  ) : null}
                </Toggle>
                <Toggle value="rooms">
                  <T>Groups</T>
                </Toggle>
                <Toggle value="attention">
                  <T>Needs You</T>
                  {attentionCount && attentionCount > 0 ? (
                    <Badge variant="warning" size="sm">
                      {attentionCount}
                    </Badge>
                  ) : null}
                </Toggle>
              </ToggleGroup>
            </div>
          ) : null}

          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}

          {section === "directory" ? (
            <div className="space-y-4">
              {bots.length === 0 ? (
                <SettingsGroup divided={false}>
                  <Empty size="compact">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <BotIcon />
                      </EmptyMedia>
                      <EmptyTitle>
                        <T>No bots yet</T>
                      </EmptyTitle>
                      <EmptyDescription>
                        <T>
                          Create a persistent assistant with its own Home memory, granted projects,
                          and scheduled runs.
                        </T>
                      </EmptyDescription>
                    </EmptyHeader>
                    <EmptyContent>
                      <Button
                        size="sm"
                        disabled={!commands.canWrite}
                        onClick={() => setCreateOpen(true)}
                      >
                        <PlusIcon />
                        <T>New bot</T>
                      </Button>
                    </EmptyContent>
                  </Empty>
                </SettingsGroup>
              ) : (
                <SettingsGroup className="divide-y">
                  {bots.map((b) => {
                    const needsCount = botAttentionCounts.get(b.id) ?? 0;
                    return (
                      <div
                        key={b.id}
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 transition-colors hover:bg-accent/40 sm:flex-nowrap"
                      >
                        <button
                          type="button"
                          onClick={() => void act(() => openBot(b.id))}
                          className="flex min-w-0 flex-1 cursor-pointer items-start gap-3.5 text-left focus-visible:outline-2 focus-visible:outline-ring"
                        >
                          <BotAvatarBadge bot={b} size="md" />
                          <span className="min-w-0 flex-1 space-y-1">
                            <span className="flex flex-wrap items-center gap-2">
                              <span className="truncate text-sm font-semibold">
                                {b.displayName}
                              </span>
                              <span className="font-mono text-xs text-muted-foreground">
                                @{b.handle}
                              </span>
                              {b.paused ? (
                                <Badge variant="outline" size="sm">
                                  <T>Paused</T>
                                </Badge>
                              ) : null}
                              {needsCount > 0 ? (
                                <Badge variant="warning" size="sm">
                                  <T>
                                    <Var>{needsCount}</Var> needs you
                                  </T>
                                </Badge>
                              ) : null}
                            </span>
                            <span className="line-clamp-1 block text-xs text-muted-foreground">
                              {b.purpose || gt`No description yet.`}
                            </span>
                            <span className="block truncate text-2xs text-muted-foreground/80">
                              {formatBotModelLabel(b)}
                            </span>
                          </span>
                        </button>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!commands.canWrite || b.paused || busy}
                            onClick={() => void act(() => chat(b.id, "home"))}
                          >
                            <MessageSquareIcon />
                            <T>Chat</T>
                          </Button>
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            aria-label={gt`Open ${{ name: b.displayName }}`}
                            onClick={() => void act(() => openBot(b.id))}
                          >
                            <ChevronRightIcon />
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </SettingsGroup>
              )}
            </div>
          ) : null}

          {section === "attention" ? (
            <BotAttention
              environmentId={environmentId}
              bots={bots}
              attention={attention}
              attentionError={attentionError}
              onRefresh={() => setAttentionReloadKey((n) => n + 1)}
              onItem={(botId, workId) =>
                void act(async () => {
                  setAttentionWorkId(workId);
                  await openBot(botId, "items");
                })
              }
              onRoom={(roomId, rootId) => {
                setAttentionRoom({ roomId, rootId });
                setSection("rooms");
              }}
            />
          ) : null}

          {section === "rooms" ? (
            <BotRooms
              key={attentionRoom?.rootId ?? "rooms"}
              environmentId={environmentId}
              bots={bots}
              initialRoomId={attentionRoom?.roomId ?? null}
              initialRootId={attentionRoom?.rootId ?? null}
            />
          ) : null}

          {inBotWorkspace && bot && detail ? (
            <div className="space-y-6">
              <SettingsGroup className="p-4" divided={false}>
                <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                  <div className="flex min-w-0 items-start gap-3.5">
                    <BotAvatarBadge bot={bot} size="lg" />
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-lg font-semibold leading-tight">{bot.displayName}</h2>
                        <span className="font-mono text-xs text-muted-foreground">
                          @{bot.handle}
                        </span>
                        <Badge variant={bot.paused ? "outline" : "success"} size="sm">
                          {bot.paused ? <T>Paused</T> : <T>Active</T>}
                        </Badge>
                      </div>
                      {bot.purpose ? (
                        <p className="max-w-2xl text-sm text-muted-foreground">{bot.purpose}</p>
                      ) : null}
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-xs text-muted-foreground">
                        <Badge variant="outline" size="sm">
                          {formatBotModelLabel(bot)}
                        </Badge>
                        <Badge variant="outline" size="sm">
                          {messages(runtimeModeConfig[bot.runtimeMode].label)}
                        </Badge>
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="sm:hidden"
                      onClick={() => setSection("directory")}
                    >
                      <ArrowLeftIcon />
                      <T>All bots</T>
                    </Button>
                    <Button
                      size="sm"
                      disabled={!commands.canWrite || bot.paused || busy}
                      onClick={() => void act(() => chat(bot.id, "home"))}
                    >
                      <MessageSquareIcon />
                      <T>Open Home chat</T>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!commands.canWrite || bot.paused || busy}
                      onClick={() => void act(() => chat(bot.id, "new-chat"))}
                    >
                      <PlusIcon />
                      <T>New chat</T>
                    </Button>
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button
                            size="icon-sm"
                            variant="outline"
                            aria-label={gt`Bot actions`}
                            disabled={busy}
                          />
                        }
                      >
                        <MoreHorizontalIcon />
                      </MenuTrigger>
                      <MenuPopup align="end">
                        <MenuItem
                          disabled={!commands.canWrite || bot.paused}
                          onClick={() => void act(() => chat(bot.id, "restart-home"))}
                        >
                          <RotateCcwIcon />
                          <T>Restart Home chat</T>
                        </MenuItem>
                        <MenuItem
                          disabled={!commands.canWrite}
                          onClick={() =>
                            void act(async () => {
                              await commands.update({ botId: bot.id, paused: !bot.paused });
                              await refresh();
                              setDetail(await commands.detail({ botId: bot.id }));
                            })
                          }
                        >
                          {bot.paused ? <PlayCircleIcon /> : <PauseCircleIcon />}
                          {bot.paused ? <T>Resume bot</T> : <T>Pause bot</T>}
                        </MenuItem>
                        <MenuSeparator />
                        <MenuItem
                          variant="destructive"
                          disabled={!commands.canWrite}
                          onClick={() =>
                            void act(async () => {
                              if (
                                !(await confirmDestructive(
                                  gt`Delete this bot? Its Home files will be kept.`,
                                ))
                              )
                                return;
                              await commands.remove({ botId: bot.id });
                              await refresh();
                              setDetail(null);
                              setSection("directory");
                            })
                          }
                        >
                          <Trash2Icon />
                          <T>Delete bot</T>
                        </MenuItem>
                      </MenuPopup>
                    </Menu>
                  </div>
                </div>
              </SettingsGroup>

              <ToggleGroup
                aria-label={gt`Bot workspace views`}
                value={[section]}
                onValueChange={(values) => {
                  const next = values[0];
                  if (next === "home" || next === "schedules" || next === "settings") {
                    setSection(next);
                  } else if (next === "items") {
                    setAttentionWorkId(null);
                    setSection("items");
                  }
                }}
              >
                <Toggle value="home">
                  <T>Overview</T>
                </Toggle>
                <Toggle value="items">
                  <T>Items</T>
                </Toggle>
                <Toggle value="schedules">
                  <T>Schedules</T>
                </Toggle>
                <Toggle value="settings">
                  <T>Settings</T>
                </Toggle>
              </ToggleGroup>

              {section === "home" ? (
                <div className="space-y-6">
                  <SettingsSection
                    title={gt`Recent chats`}
                    description={gt`Home keeps persistent bot identity and continuity; new chats start fresh threads under this bot.`}
                  >
                    {detail.chats.length > 0 ? (
                      detail.chats.map((c) => (
                        <button
                          key={c.threadId}
                          type="button"
                          onClick={() => openThread(c.threadId)}
                          className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-accent/50"
                        >
                          <span className="flex min-w-0 items-center gap-2.5">
                            <MessageSquareIcon
                              aria-hidden="true"
                              className="size-4 shrink-0 text-muted-foreground"
                            />
                            <span className="text-sm font-medium">
                              {c.kind === "home" ? <T>Home chat</T> : <T>Chat</T>}
                            </span>
                            {c.kind === "home" ? (
                              <Badge variant="info" size="sm">
                                <T>Home</T>
                              </Badge>
                            ) : null}
                          </span>
                          <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                            <time>{new Date(c.createdAt).toLocaleString()}</time>
                            <ChevronRightIcon aria-hidden="true" className="size-4" />
                          </span>
                        </button>
                      ))
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 text-sm text-muted-foreground">
                        <span>
                          <T>No chats yet. Start a Home chat to wake this bot.</T>
                        </span>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!commands.canWrite || bot.paused || busy}
                          onClick={() => void act(() => chat(bot.id, "home"))}
                        >
                          <T>Open Home chat</T>
                        </Button>
                      </div>
                    )}
                  </SettingsSection>

                  <SettingsSection
                    title={gt`Home files`}
                    description={gt`Markdown personality and durable memory injected into this bot's turns.`}
                    variant="plain"
                    headerAction={
                      <ToggleGroup
                        aria-label={gt`Home files`}
                        value={activeHomeFile ? [activeHomeFile] : []}
                        onValueChange={(values) => {
                          const name = values[0] as BotHomeFileName | undefined;
                          if (!name) return;
                          setActiveHomeFile(name);
                          void act(async () =>
                            setFile({
                              name,
                              data: await commands.readHome({ botId: bot.id, file: name }),
                            }),
                          );
                        }}
                      >
                        {(["SOUL.md", "MEMORY.md"] as const).map((name) => (
                          <Toggle key={name} value={name} disabled={!commands.canReadHome}>
                            {name}
                          </Toggle>
                        ))}
                      </ToggleGroup>
                    }
                  >
                    {file && commands.canReadHome ? (
                      <BotHomeEditor
                        key={`${bot.id}:${file.name}:${file.data.revision}`}
                        file={file.name}
                        initial={file.data}
                        canWrite={commands.canSaveHome}
                        save={(name, data) =>
                          commands.saveHome({ botId: bot.id, file: name, ...data })
                        }
                        reload={(name) => commands.readHome({ botId: bot.id, file: name })}
                      />
                    ) : (
                      <SettingsGroup
                        className="px-4 py-3.5 text-sm text-muted-foreground"
                        divided={false}
                      >
                        <T>Select SOUL.md or MEMORY.md above to inspect or edit.</T>
                      </SettingsGroup>
                    )}
                  </SettingsSection>
                </div>
              ) : null}

              {section === "items" ? (
                <BotItems
                  key={`${bot.id}:${attentionWorkId ?? ""}`}
                  environmentId={environmentId}
                  bot={detail}
                  initialWorkId={attentionWorkId}
                />
              ) : null}

              {section === "schedules" ? (
                <BotSchedules key={bot.id} environmentId={environmentId} detail={detail} />
              ) : null}

              {section === "settings" ? (
                <div className="max-w-3xl space-y-8">
                  <BotProfileForm
                    key={bot.id}
                    variant="settings"
                    environmentId={environmentId}
                    bot={bot}
                    canWrite={commands.canWrite}
                    submitLabel={gt`Save changes`}
                    onSave={async ({ handle: _handle, ...values }) => {
                      await commands.update({ botId: bot.id, ...values });
                      await refresh();
                      setDetail(await commands.detail({ botId: bot.id }));
                      setSection("home");
                    }}
                  />

                  <SettingsSection
                    title={gt`Project access`}
                    description={gt`Worktree access is isolated by default. Direct access allows changes in the original working directory.`}
                  >
                    {projects.length === 0 ? (
                      <SettingsRow title={gt`No projects in this environment.`} />
                    ) : (
                      projects.map((project) => {
                        const mode =
                          detail.grants.find((grant) => grant.projectId === project.id)?.mode ??
                          "none";
                        return (
                          <SettingsRow
                            key={project.id}
                            title={project.title}
                            control={
                              <div className="w-full sm:w-48">
                                <Select
                                  value={mode}
                                  disabled={!commands.canWrite || busy}
                                  onValueChange={(next) => {
                                    if (next !== "none" && next !== "direct" && next !== "worktree")
                                      return;
                                    void act(async () => {
                                      if (
                                        next === "direct" &&
                                        !(await confirmDestructive(
                                          gt`Allow this bot to work directly in the project directory?`,
                                        ))
                                      )
                                        return;
                                      if (next === "none" && mode !== "none") {
                                        const active = await commands.activeWorkers({
                                          botId: bot.id,
                                          projectId: project.id,
                                        });
                                        const count = active.length;
                                        if (
                                          !(await confirmDestructive(
                                            gt`Revoke access? ${count} active worker runs will not be stopped.`,
                                          ))
                                        )
                                          return;
                                      }
                                      await commands.setGrant({
                                        botId: bot.id,
                                        projectId: project.id,
                                        mode: next === "none" ? null : next,
                                      });
                                      setDetail(await commands.detail({ botId: bot.id }));
                                    });
                                  }}
                                >
                                  <SelectTrigger size="sm">
                                    <SelectValue>
                                      {mode === "direct" ? (
                                        <T>Direct access</T>
                                      ) : mode === "worktree" ? (
                                        <T>Worktree</T>
                                      ) : (
                                        <T>No access</T>
                                      )}
                                    </SelectValue>
                                  </SelectTrigger>
                                  <SelectPopup>
                                    <SelectItem value="none">
                                      <T>No access</T>
                                    </SelectItem>
                                    <SelectItem value="worktree">
                                      <T>Worktree</T>
                                    </SelectItem>
                                    <SelectItem value="direct">
                                      <T>Direct access</T>
                                    </SelectItem>
                                  </SelectPopup>
                                </Select>
                              </div>
                            }
                          />
                        );
                      })
                    )}
                    <div className="px-4 py-3">
                      <BotActiveWorkers environmentId={environmentId} botId={bot.id} />
                    </div>
                  </SettingsSection>

                  <SettingsSection
                    title={gt`Bot status`}
                    description={gt`Pausing stops new requests. Running work is not stopped.`}
                  >
                    <SettingsRow
                      title={bot.paused ? gt`Bot is paused` : gt`Bot is active`}
                      description={
                        bot.paused
                          ? gt`Resume this bot to allow Home chats, rooms, and schedules.`
                          : gt`Pause this bot to temporarily stop new turns and dispatches.`
                      }
                      control={
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!commands.canWrite || busy}
                          onClick={() =>
                            void act(async () => {
                              await commands.update({ botId: bot.id, paused: !bot.paused });
                              await refresh();
                              setDetail(await commands.detail({ botId: bot.id }));
                            })
                          }
                        >
                          {bot.paused ? <T>Resume bot</T> : <T>Pause bot</T>}
                        </Button>
                      }
                    />
                    <SettingsRow
                      title={gt`Delete bot`}
                      description={gt`Removes this bot profile from the environment. Its Home files stay on disk.`}
                      control={
                        <Button
                          size="sm"
                          variant="destructive-outline"
                          disabled={!commands.canWrite || busy}
                          onClick={() =>
                            void act(async () => {
                              if (
                                !(await confirmDestructive(
                                  gt`Delete this bot? Its Home files will be kept.`,
                                ))
                              )
                                return;
                              await commands.remove({ botId: bot.id });
                              await refresh();
                              setDetail(null);
                              setSection("directory");
                            })
                          }
                        >
                          <T>Delete bot</T>
                        </Button>
                      }
                    />
                  </SettingsSection>
                </div>
              ) : null}
            </div>
          ) : null}
        </WorkspacePageContainer>
      </main>

      <NewBotDialog
        open={createOpen}
        environmentId={environmentId}
        canWrite={commands.canWrite}
        onOpenChange={setCreateOpen}
        onCreate={async (values) => {
          const created = await commands.create({
            ...values,
            commandId: CommandId.make(randomUUID()),
          });
          setCreateOpen(false);
          await refresh();
          await openBot(created.id);
        }}
      />
    </SidebarInset>
  );
}
