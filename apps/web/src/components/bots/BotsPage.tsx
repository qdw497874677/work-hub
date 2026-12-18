import {
  AuthOrchestrationReadScope,
  BotId,
  BotPostId,
  BotRoomId,
  BotWorkId,
  CommandId,
  EnvironmentId,
  ProjectId,
  type BotDetail,
  type BotHomeFile,
  type BotHomeFileName,
  type BotProfile,
  type BotRemoteAction,
  type BotRemoteSnapshot,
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
  SettingsIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { isElectron } from "../../env";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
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
import { useEnvironmentScope } from "../../state/session";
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
import { BotAttention } from "./BotAttention";
import { BotCopyDialog } from "./BotCopyDialog";
import { BotHomeEditor } from "./BotHomeEditor";
import { BotItems } from "./BotItems";
import { BotOverview } from "./BotOverview";
import { BotAvatarBadge, NewBotDialog } from "./BotProfileForm";
import { BotRooms } from "./BotRooms";
import { BotRemoteApprovals, BotRemotePanel } from "./BotRemotePanel";
import { BotSchedules } from "./BotSchedules";
import { BotSettings } from "./BotSettings";
import { BotMemoryWorkspace } from "./BotTidy";
import { BotTemplates } from "./BotTemplates";
import type { BotTemplate } from "./botTemplateCodec";
import { useBotAttention, useBotCommands } from "./botCommands";
import { botAttentionCount } from "./botAttentionRequests";
import { botDirectoryAttentionCounts, suggestBotHandle } from "./botPresentation";
import { loadBotRequestBindings } from "./botRequestBindings";
import { isBotHomeProjectId } from "./botSidebar";
import { createRetryableItemCommand } from "./retryableItemCommand";
import { useBotEnvironmentIds } from "./useBotEnvironmentIds";

type Section =
  | "directory"
  | "rooms"
  | "attention"
  | "home"
  | "items"
  | "schedules"
  | "memory"
  | "settings";

export function BotsPage() {
  const gt = useGT();
  const search = useSearch({ from: "/_chat/bots" });
  const navigate = useNavigate();
  const ids = useBotEnvironmentIds();
  const primary = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const asked = search.env ? EnvironmentId.make(search.env) : null;
  const environmentId = asked ?? (primary && ids.includes(primary) ? primary : (ids[0] ?? primary));
  const target = environments.find((env) => env.environmentId === environmentId);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const available = environmentId !== null && ids.includes(environmentId);

  if (available && environmentId) {
    return (
      <BotsWorkspace
        key={JSON.stringify([environmentId, search.section === "attention" ? null : search.bot])}
        environmentId={environmentId}
        ids={ids}
      />
    );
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
        {ids.length > 0 ? (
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
                  <T>
                    Connect to a device with access to its conversations and enable Bots in Settings
                    → General.
                  </T>
                </EmptyDescription>
              </EmptyHeader>
              {target &&
              target.entry.target._tag !== "PersonalClusterConnectionTarget" &&
              canRead ? (
                <EmptyContent>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      void navigate({
                        to: "/settings/general",
                        search: { machine: target.environmentId },
                        hash: "bots-beta",
                      })
                    }
                  >
                    <T>
                      Bot settings on <Var>{target.label}</Var>
                    </T>
                  </Button>
                </EmptyContent>
              ) : null}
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
  const search = useSearch({ from: "/_chat/bots" });
  const gt = useGT();
  const messages = useMessages();
  const { environments } = useEnvironments();
  const settings = useEnvironmentSettings(environmentId);
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const environmentProjects = useProjects().filter((p) => p.environmentId === environmentId);
  const projects = environmentProjects.filter((p) => !isBotHomeProjectId(p.id));

  const [bots, setBots] = useState<readonly BotProfile[]>([]);
  const [remote, setRemote] = useState<BotRemoteSnapshot | null>(null);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [initialTemplate, setInitialTemplate] = useState<BotTemplate | null>(null);
  const [copyTemplate, setCopyTemplate] = useState<BotTemplate | null>(null);
  const { attention, attentionError, refresh: refreshAttention } = useBotAttention(environmentId);
  const [attentionReloadKey, setAttentionReloadKey] = useState(0);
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
  const section = !search.section || search.section === "create" ? "directory" : search.section;
  const showRemote = remoteOpen && section === "directory" && commands.canRemote;
  const selectedBotId = section !== "attention" && search.bot ? BotId.make(search.bot) : undefined;
  const attentionFilter = section === "attention" ? search.bot : undefined;
  const attentionWorkId = search.work ? BotWorkId.make(search.work) : null;
  const openSection = (next: Section | "create", botId?: BotId) =>
    void navigate({ to: "/bots", search: { env: environmentId, section: next, bot: botId } });
  const setCreateOpen = (open: boolean) => openSection(open ? "create" : "directory");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [createCommand] = useState(createRetryableItemCommand);
  const [chatCommand] = useState(createRetryableItemCommand);

  const pendingCount = new Set(pendingIds).size;
  const remotePending = commands.canRemote
    ? (remote?.incoming.filter((entry) => entry.state === "pending") ?? [])
    : [];
  const visibleRemotePending = attentionFilter
    ? remotePending.filter((entry) => entry.targetBotId === attentionFilter)
    : remotePending;
  const attentionCount =
    attention === null
      ? remotePending.length
      : botAttentionCount(attention, pendingCount) + remotePending.length;
  const botAttentionCounts = botDirectoryAttentionCounts(attention, pendingBindings);

  async function refresh() {
    setBots(await commands.list());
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
          if (active && current === sequence) setError(e instanceof Error ? e.message : String(e));
        });
      if (commands.canRemote)
        void commands
          .remote({ type: "read", pendingOnly: !showRemote })
          .then((next) => {
            if (active && current === sequence) {
              setRemote(next);
              setRemoteError(null);
            }
          })
          .catch((e: unknown) => {
            if (active && current === sequence) {
              setRemote(null);
              setRemoteError(e instanceof Error ? e.message : String(e));
            }
          });
      void loadBotRequestBindings(idsForPending, commands.threadBindings)
        .then((next) => {
          if (active && current === sequence) setPendingBindings(next);
        })
        .catch(() => {
          if (active && current === sequence) setPendingBindings([]);
        });
    };
    const unsubscribe = commands.watch(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [commands, attentionReloadKey, pendingKey, showRemote]);

  const includeTidyStatus = section === "settings" && commands.canTidy;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the selected bot current without fetching private memory for the settings directory
  useEffect(() => {
    if (!selectedBotId) return;
    let sequence = 0;
    const unsubscribe = commands.watch(() => {
      sequence = sequence + 1;
      const current = sequence;
      void commands
        .detail({ botId: selectedBotId, ...(includeTidyStatus ? { includeTidyStatus } : {}) })
        .then((next) => {
          if (current === sequence) setDetail(next);
        })
        .catch((e: unknown) => {
          if (current === sequence) {
            setDetail(null);
            setError(e instanceof Error ? e.message : String(e));
          }
        });
    });
    return () => {
      sequence = sequence + 1;
      unsubscribe();
    };
  }, [commands, selectedBotId, includeTidyStatus]);

  const bot = detail?.bot;
  const inBotWorkspace = Boolean(selectedBotId);
  const configuring = section === "settings" || section === "memory";
  const pendingMemory =
    commands.canTidy && bot
      ? (attention?.tidy ?? []).reduce(
          (count, batch) => (batch.botId === bot.id ? count + batch.count : count),
          0,
        )
      : 0;

  const openThread = (threadId: ThreadId) =>
    void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });

  const remoteAct = useStableCallback(async (action: BotRemoteAction) => {
    const next = await commands.remote(action);
    setRemote(next);
  });
  const remoteDetail = useStableCallback((botId: BotId) => commands.detail({ botId }));

  async function confirmDestructive(prompt: string): Promise<boolean> {
    return (
      (await requestConfirmDialog(prompt, { variant: "destructive" })) ?? window.confirm(prompt)
    );
  }

  function togglePause(target: BotProfile) {
    void act(async () => {
      if (
        !target.paused &&
        !(await confirmDestructive(
          gt`Pause this bot? Running work continues. Memory upkeep permission will be revoked and pending memory changes will become stale. To resume memory upkeep, save its strategy again after resuming the bot.`,
        ))
      )
        return;
      await commands.update({ botId: target.id, paused: !target.paused });
      await refresh();
      setDetail(await commands.detail({ botId: target.id, includeTidyStatus }));
    });
  }

  async function chat(targetBotId: BotId, target: "home" | "restart-home" | "new-chat") {
    const existing = bots.find((candidate) => candidate.id === targetBotId)?.homeThreadId;
    if (target === "home" && existing) {
      const shell = shells.find(
        (candidate) => candidate.environmentId === environmentId && candidate.id === existing,
      );
      if (!shell || shell.archivedAt != null || shell.deletedAt != null) {
        setError(gt`This chat is unavailable. Restore it from the archive or start a new chat.`);
        return;
      }
      openThread(existing);
      return;
    }
    if (
      target === "restart-home" &&
      !(await confirmDestructive(
        gt`Start a fresh Home chat? Your previous chats will remain in history.`,
      ))
    )
      return;
    const result = await chatCommand.run({ botId: targetBotId, target }, commands.chat);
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
                onClick={() => openSection("directory")}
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
          {section === "directory" && bots.length > 0 ? (
            <BotTemplates
              canCreate={commands.canWrite}
              onUse={(template) => {
                setInitialTemplate(template);
                setCreateOpen(true);
              }}
            />
          ) : null}
          {!configuring ? (
            <Button
              size="sm"
              disabled={!commands.canWrite}
              onClick={() => {
                setInitialTemplate(null);
                setCreateOpen(true);
              }}
            >
              <PlusIcon />
              <T>New bot</T>
            </Button>
          ) : null}
        </div>
      </WorkspacePageHeader>

      <main
        key={JSON.stringify([section, search.panel, search.layer])}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <WorkspacePageContainer
          width={configuring ? "readable" : "wide"}
          className={section === "rooms" ? "flex h-full min-h-0 flex-col pb-5" : undefined}
        >
          {!inBotWorkspace ? (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
              <ToggleGroup
                aria-label={gt`Bot sections`}
                value={[section]}
                onValueChange={(values) => {
                  const next = values[0];
                  if (next === "directory" || next === "attention" || next === "rooms")
                    openSection(next);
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
              {section === "directory" && commands.canRemote ? (
                <Button size="sm" variant="outline" onClick={() => setRemoteOpen(!remoteOpen)}>
                  {remoteOpen ? <T>Back to bots</T> : <T>Remote bots</T>}
                </Button>
              ) : null}
            </div>
          ) : null}

          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}

          {inBotWorkspace && !detail && !error ? (
            <p role="status">
              <T>Loading…</T>
            </p>
          ) : null}
          {showRemote ? (
            remoteError ? (
              <p role="alert" className="text-sm text-destructive">
                {remoteError}
              </p>
            ) : remote ? (
              <BotRemotePanel
                environmentId={environmentId}
                snapshot={remote}
                bots={bots}
                projects={projects}
                canRemote={commands.canRemote}
                act={remoteAct}
                openThread={openThread}
                localThreads={shells
                  .filter((shell) => shell.environmentId === environmentId)
                  .map((shell) => shell.id)}
              />
            ) : (
              <p role="status">
                <T>Loading…</T>
              </p>
            )
          ) : null}
          {section === "directory" && (!remoteOpen || !commands.canRemote) ? (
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
                        onClick={() => {
                          setInitialTemplate(null);
                          setCreateOpen(true);
                        }}
                      >
                        <PlusIcon />
                        <T>New bot</T>
                      </Button>
                      <BotTemplates
                        canCreate={commands.canWrite}
                        onUse={(template) => {
                          setInitialTemplate(template);
                          setCreateOpen(true);
                        }}
                      />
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
                          onClick={() => openSection("home", b.id)}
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
                            disabled={(!b.homeThreadId && (!commands.canChat || b.paused)) || busy}
                            onClick={() => void act(() => chat(b.id, "home"))}
                          >
                            <MessageSquareIcon />
                            <T>Chat</T>
                          </Button>
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            title={gt`Settings`}
                            aria-label={gt`Settings for ${{ name: b.displayName }}`}
                            onClick={() => openSection("settings", b.id)}
                          >
                            <SettingsIcon />
                          </Button>
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            aria-label={gt`Open ${{ name: b.displayName }}`}
                            onClick={() => openSection("home", b.id)}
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
            <div className="space-y-6">
              {commands.canRemote && remoteError ? (
                <p role="alert" className="text-sm text-destructive">
                  {remoteError}
                </p>
              ) : null}
              <BotRemoteApprovals
                incoming={visibleRemotePending}
                bots={bots}
                projects={projects}
                canRemote={commands.canRemote}
                act={remoteAct}
                detail={remoteDetail}
              />
              <BotAttention
                environmentId={environmentId}
                filter={attentionFilter ?? "all"}
                bots={bots}
                attention={attention}
                attentionError={attentionError}
                onRefresh={() => {
                  refreshAttention();
                  setAttentionReloadKey((n) => n + 1);
                }}
                onItem={(bot, work) =>
                  void navigate({
                    to: "/bots",
                    search: { env: environmentId, section: "items", bot, work },
                  })
                }
                onRoom={(room, root) =>
                  void navigate({
                    to: "/bots",
                    search: { env: environmentId, section: "rooms", room, root },
                  })
                }
                hasRemotePending={visibleRemotePending.length > 0}
              />
            </div>
          ) : null}

          {section === "rooms" ? (
            <BotRooms
              key={JSON.stringify([search.room, search.root])}
              environmentId={environmentId}
              bots={bots}
              initialRoomId={search.room ? BotRoomId.make(search.room) : null}
              initialRootId={search.root ? BotPostId.make(search.root) : null}
            />
          ) : null}

          {inBotWorkspace && bot && detail ? (
            <div className="space-y-6">
              {!configuring ? (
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
                        onClick={() => openSection("directory")}
                      >
                        <ArrowLeftIcon />
                        <T>All bots</T>
                      </Button>
                      <Button
                        size="sm"
                        disabled={(!bot.homeThreadId && (!commands.canChat || bot.paused)) || busy}
                        onClick={() => void act(() => chat(bot.id, "home"))}
                      >
                        <MessageSquareIcon />
                        <T>Open Home chat</T>
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!commands.canChat || bot.paused || busy}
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
                            disabled={!commands.canChat || bot.paused}
                            onClick={() => void act(() => chat(bot.id, "restart-home"))}
                          >
                            <RotateCcwIcon />
                            <T>Restart Home chat</T>
                          </MenuItem>
                          <MenuItem disabled={!commands.canWrite} onClick={() => togglePause(bot)}>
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
                                openSection("directory");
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
              ) : null}

              <ToggleGroup
                aria-label={gt`Bot workspace views`}
                className="max-w-full flex-wrap"
                value={[section]}
                onValueChange={(values) => {
                  const next = values[0];
                  if (
                    next === "home" ||
                    next === "schedules" ||
                    next === "settings" ||
                    next === "items" ||
                    next === "memory"
                  ) {
                    openSection(next, bot.id);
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
                <Toggle value="memory">
                  <T context="bot's remembered information">Memory</T>
                  {pendingMemory > 0 ? (
                    <Badge variant="warning" size="sm">
                      {pendingMemory}
                    </Badge>
                  ) : null}
                </Toggle>
                <Toggle value="settings">
                  <T>Settings</T>
                </Toggle>
              </ToggleGroup>

              {section === "home" ? (
                <BotOverview
                  key={bot.id}
                  environmentId={environmentId}
                  detail={detail}
                  attention={attention}
                  attentionCount={botAttentionCounts.get(bot.id) ?? 0}
                  attentionError={attentionError}
                  onOpenChat={openThread}
                  onOpenItem={(work) =>
                    void navigate({
                      to: "/bots",
                      search: { env: environmentId, section: "items", bot: bot.id, work },
                    })
                  }
                  canChat={commands.canChat && !bot.paused && !busy}
                  onNewChat={() => void act(() => chat(bot.id, "new-chat"))}
                />
              ) : null}

              {section === "memory" ? (
                <BotMemoryPage environmentId={environmentId} detail={detail} projects={projects} />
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
                <BotSettings
                  environmentId={environmentId}
                  detail={detail}
                  modelLabel={formatBotModelLabel(bot)}
                  projects={projects}
                  canOpenAssets={environmentProjects.some(
                    (project) => project.id === detail.homeProjectId,
                  )}
                  pendingMemory={pendingMemory}
                  busy={busy}
                  act={act}
                  confirmDestructive={confirmDestructive}
                  onTogglePause={() => togglePause(bot)}
                  onRefresh={async () => {
                    await refresh();
                    setDetail(await commands.detail({ botId: bot.id, includeTidyStatus }));
                  }}
                  onRemoved={async () => {
                    await refresh();
                    setDetail(null);
                    openSection("directory");
                  }}
                  onCopy={setCopyTemplate}
                  instructions={
                    commands.canReadHome ? (
                      <BotHomeLayerEditor bot={bot} layer="soul" commands={commands} />
                    ) : (
                      <p role="status">
                        <T>Unavailable</T>
                      </p>
                    )
                  }
                />
              ) : null}
            </div>
          ) : null}
        </WorkspacePageContainer>
      </main>

      <NewBotDialog
        open={search.section === "create" && commands.canWrite}
        existingBots={bots}
        environmentId={environmentId}
        canWrite={commands.canWrite}
        requireModelChoice={initialTemplate !== null}
        {...(initialTemplate
          ? {
              initialProfile: {
                ...initialTemplate,
                handle: suggestBotHandle(
                  initialTemplate.displayName,
                  bots.map((candidate) => candidate.handle),
                ),
              },
            }
          : {})}
        onOpenChange={setCreateOpen}
        onCreate={async (values) => {
          const created = await createCommand.run(values, commands.create);
          if (!commands.canChat || initialTemplate) {
            await navigate({
              to: "/bots",
              search: { env: environmentId, section: "home", bot: created.id },
              replace: true,
            });
            return;
          }
          try {
            const result = await commands.chat({
              botId: created.id,
              target: "home",
              commandId: CommandId.make(randomUUID()),
            });
            await navigate({
              to: "/$environmentId/$threadId",
              params: { environmentId, threadId: result.threadId },
              replace: true,
            });
          } catch {
            await navigate({
              to: "/bots",
              search: { env: environmentId, section: "home", bot: created.id },
              replace: true,
            });
          }
        }}
      />
      {copyTemplate ? (
        <BotCopyDialog
          sourceEnvironmentId={environmentId}
          template={copyTemplate}
          onClose={() => setCopyTemplate(null)}
        />
      ) : null}
    </SidebarInset>
  );
}

function BotMemoryPage({
  environmentId,
  detail,
  projects,
}: {
  environmentId: EnvironmentId;
  detail: BotDetail;
  projects: readonly { id: ProjectId; title: string }[];
}) {
  const gt = useGT();
  const { layer: requestedLayer, tab } = useSearch({ from: "/_chat/bots" });
  const navigate = useNavigate();
  const commands = useBotCommands(environmentId);
  const { bot } = detail;
  const filesOnly = commands.canReadHome && (!commands.canTidy || bot.paused);
  const layer = requestedLayer ?? (filesOnly ? "bot" : undefined);
  const memory = { env: environmentId, section: "memory", bot: bot.id } as const;
  const openFile = (target: string) =>
    void navigate({ to: "/bots", search: { ...memory, layer: target } });
  const layers = [
    { id: "bot", label: gt`Bot memory · MEMORY.md` },
    { id: "personal", label: gt`Personal memory` },
    ...detail.grants.map(({ projectId }) => ({
      id: `project:${projectId}`,
      label: gt`Project notes · ${{ projectName: projects.find((p) => p.id === projectId)?.title ?? projectId }}`,
    })),
  ];
  const selected = layers.find((item) => item.id === layer);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {layer && (!filesOnly || layer !== "bot") ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void navigate({ to: "/bots", search: { ...memory, tab: "memory" } })}
          >
            <ArrowLeftIcon />
            <T>Back to memory</T>
          </Button>
        ) : (
          <h2 className="text-lg font-semibold">
            <T>Bot memory</T>
          </h2>
        )}
        {commands.canReadHome ? (
          <Select
            value={selected?.id ?? null}
            onValueChange={(id) => {
              if (id) openFile(id);
            }}
          >
            <SelectTrigger size="sm" className="max-w-full sm:max-w-80">
              <SelectValue placeholder={gt`Memory files`}>{selected?.label}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {layers.map(({ id, label }) => (
                <SelectItem key={id} value={id}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}
      </div>
      {bot.paused ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm">
            <T>
              Memory upkeep is unavailable while this bot is paused. After resuming the bot, save
              the strategy again to enable it.
            </T>
          </p>
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void navigate({
                to: "/bots",
                search: { env: environmentId, section: "settings", bot: bot.id, panel: "status" },
              })
            }
          >
            {gt`Bot status`}
          </Button>
        </div>
      ) : filesOnly ? (
        <p className="text-sm text-muted-foreground">
          <T>You do not have permission to manage memory tidy.</T>
        </p>
      ) : null}
      {layer ? (
        selected && commands.canReadHome ? (
          <BotHomeLayerEditor key={layer} bot={bot} layer={layer} commands={commands} />
        ) : (
          <p role="alert" className="text-sm text-muted-foreground">
            <T>This memory file is unavailable or you no longer have access.</T>
          </p>
        )
      ) : !bot.paused ? (
        <BotMemoryWorkspace
          environmentId={environmentId}
          botId={bot.id}
          botName={bot.displayName}
          initialTab={tab}
          onEdit={commands.canReadHome ? () => openFile("bot") : undefined}
        />
      ) : null}
    </div>
  );
}

function BotHomeLayerEditor({
  bot,
  layer,
  commands,
}: {
  bot: BotProfile;
  layer: string;
  commands: ReturnType<typeof useBotCommands>;
}) {
  const gt = useGT();
  const [data, setData] = useState<BotHomeFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const file: BotHomeFileName = layer === "soul" ? "SOUL.md" : "MEMORY.md";
  const [scope] = useState(() =>
    layer === "personal"
      ? { type: "personal" as const }
      : layer.startsWith("project:")
        ? { type: "project" as const, projectId: ProjectId.make(layer.slice("project:".length)) }
        : undefined,
  );
  const readHome = useStableCallback(commands.readHome);
  const scopeLabel =
    scope?.type === "personal" ? gt`Personal memory` : scope ? gt`Project notes` : undefined;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- load the selected server file and ignore responses after this layer unmounts
  useEffect(() => {
    let active = true;
    void readHome({ botId: bot.id, file, ...(scope ? { scope } : {}) }).then(
      (next) => {
        if (active) setData(next);
      },
      (cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : String(cause));
      },
    );
    return () => {
      active = false;
    };
  }, [readHome, bot.id, file, scope]);

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        {layer === "soul" ? (
          <T>These are this bot's instructions.</T>
        ) : layer === "personal" ? (
          <T>
            Personal memory is private and shared across your bots on this server. It is
            automatically included only in your direct private messages to a bot.
          </T>
        ) : layer === "bot" ? (
          <T>
            This bot's memory is automatically included only in your direct private messages to this
            bot.
          </T>
        ) : (
          <T>
            Project notes are used only by an authorized worker for this project and are not shared
            across bots.
          </T>
        )}
      </p>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {data ? (
        <BotHomeEditor
          file={file}
          {...(scopeLabel ? { scopeLabel } : {})}
          purpose={bot.purpose}
          initial={data}
          canWrite={commands.canSaveHome}
          save={(name, value) =>
            commands.saveHome({
              botId: bot.id,
              file: name,
              content: value.content,
              revision: value.revision,
              ...(scope ? { scope } : {}),
            })
          }
          reload={(name) =>
            commands.readHome({ botId: bot.id, file: name, ...(scope ? { scope } : {}) })
          }
        />
      ) : !error ? (
        <p role="status" className="text-sm text-muted-foreground">
          <T>Loading…</T>
        </p>
      ) : null}
    </div>
  );
}
