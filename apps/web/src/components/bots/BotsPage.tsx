import {
  BotId,
  CommandId,
  EnvironmentId,
  type BotDetail,
  type BotAttentionSnapshot,
  type BotHomeFile,
  type BotHomeFileName,
  type BotProfile,
  type BotPostId,
  type BotRoomId,
  type BotWorkId,
  type EnvironmentId as EnvironmentIdType,
} from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";
import { randomUUID } from "~/lib/utils";
import { isElectron } from "../../env";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { BotHomeEditor } from "./BotHomeEditor";
import { BotAttention } from "./BotAttention";
import { BotItems } from "./BotItems";
import { BotSchedules } from "./BotSchedules";
import { BotActiveWorkers } from "./BotActiveWorkers";
import { BotProfileForm } from "./BotProfileForm";
import { BotRooms } from "./BotRooms";
import { useBotCommands } from "./botCommands";
import { useBotEnvironmentIds } from "./useBotEnvironmentIds";

export function BotsPage() {
  const search = useSearch({ from: "/_chat/bots" });
  const navigate = useNavigate();
  const ids = useBotEnvironmentIds();
  const primary = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const asked = search.env ? EnvironmentId.make(search.env) : null;
  const environmentId = asked ?? (primary && ids.includes(primary) ? primary : (ids[0] ?? null));
  const available = environmentId !== null && ids.includes(environmentId);
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron}>
        <h1 className="font-semibold">
          <T>Bots</T>
        </h1>
        <div className="ml-auto w-48">
          {ids.length > 1 ? (
            <Select
              value={environmentId}
              onValueChange={(id) => {
                if (id) void navigate({ to: "/bots", search: { env: id } });
              }}
            >
              <SelectTrigger>
                <SelectValue />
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
        </div>
      </WorkspacePageHeader>
      <main className="min-h-0 flex-1 overflow-y-auto px-5 py-6 sm:px-8">
        {available && environmentId ? (
          <BotsWorkspace key={environmentId} environmentId={environmentId} />
        ) : (
          <p className="text-sm text-muted-foreground">
            <T>Bots are unavailable in this environment. Connect to it and enable Bots in Labs.</T>
          </p>
        )}
      </main>
    </SidebarInset>
  );
}

function BotsWorkspace({ environmentId }: { environmentId: EnvironmentIdType }) {
  const commands = useBotCommands(environmentId);
  const navigate = useNavigate();
  const gt = useGT();
  const projects = useProjects().filter((p) => p.environmentId === environmentId);
  const [bots, setBots] = useState<readonly BotProfile[]>([]);
  const [attention, setAttention] = useState<BotAttentionSnapshot | null>(null);
  const [attentionError, setAttentionError] = useState(false);
  const [attentionReloadKey, setAttentionReloadKey] = useState(0);
  const shells = useQuietThreadShells();
  const pendingCount = new Set(
    shells
      .filter(
        (shell) =>
          shell.environmentId === environmentId &&
          (shell.hasPendingApprovals || shell.hasPendingUserInput),
      )
      .map((shell) => shell.id),
  ).size;
  const attentionCount =
    attention === null
      ? null
      : pendingCount +
        attention.failures.length +
        attention.waitingItems.length +
        attention.pausedRoots.length;
  const [detail, setDetail] = useState<BotDetail | null>(null);
  const [section, setSection] = useState<
    "directory" | "create" | "home" | "settings" | "rooms" | "items" | "schedules" | "attention"
  >("directory");
  const [attentionWorkId, setAttentionWorkId] = useState<BotWorkId | null>(null);
  const [attentionRoom, setAttentionRoom] = useState<{
    roomId: BotRoomId;
    rootId: BotPostId;
  } | null>(null);
  const [file, setFile] = useState<{ name: BotHomeFileName; data: BotHomeFile } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function refresh() {
    setBots(await commands.list());
  }
  async function openBot(id: BotId) {
    setDetail(await commands.detail({ botId: id }));
    setFile(null);
    setSection("home");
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
  }, [commands, selectedBotId, attentionReloadKey]);
  const bot = detail?.bot;
  const openThread = (threadId: import("@t3tools/contracts").ThreadId) =>
    void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
  async function chat(target: "home" | "restart-home" | "new-chat") {
    if (!bot) return;
    if (
      target === "restart-home" &&
      !window.confirm(gt`Start a fresh Home chat? Your previous chats will remain in history.`)
    )
      return;
    const result = await commands.chat({
      botId: bot.id,
      target,
      commandId: CommandId.make(randomUUID()),
    });
    openThread(result.threadId);
  }
  return (
    <div
      className={
        section === "rooms"
          ? "mx-auto flex h-full min-h-0 max-w-5xl flex-col gap-6"
          : "mx-auto max-w-5xl space-y-6"
      }
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-1">
          <Button
            variant={section === "directory" ? "secondary" : "ghost"}
            onClick={() => setSection("directory")}
          >
            <T>Bots</T>
          </Button>
          <Button
            variant={section === "rooms" ? "secondary" : "ghost"}
            onClick={() => {
              setAttentionRoom(null);
              setSection("rooms");
            }}
          >
            <T>Groups</T>
          </Button>
          <Button
            variant={section === "attention" ? "secondary" : "ghost"}
            onClick={() => setSection("attention")}
          >
            <T>Needs You</T>
            {attentionCount ? <span> ({attentionCount})</span> : null}
          </Button>
          {bot &&
          (section === "home" ||
            section === "settings" ||
            section === "items" ||
            section === "schedules") ? (
            <>
              <span className="self-center text-muted-foreground">/</span>
              <Button
                variant={section === "home" ? "secondary" : "ghost"}
                onClick={() => setSection("home")}
              >
                {bot.displayName}
              </Button>
              <Button
                variant={section === "items" ? "secondary" : "ghost"}
                onClick={() => {
                  setAttentionWorkId(null);
                  setSection("items");
                }}
              >
                <T>Items</T>
              </Button>
              <Button
                variant={section === "schedules" ? "secondary" : "ghost"}
                onClick={() => setSection("schedules")}
              >
                <T>Schedules</T>
              </Button>
              <Button
                variant={section === "settings" ? "secondary" : "ghost"}
                onClick={() => setSection("settings")}
              >
                <T>Settings</T>
              </Button>
            </>
          ) : null}
        </div>
        {section === "directory" ? (
          <Button disabled={!commands.canWrite} onClick={() => setSection("create")}>
            <T>New bot</T>
          </Button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {section === "directory" ? (
        <div className="space-y-3">
          <div>
            <h2 className="text-xl font-semibold">
              <T>Your bots</T>
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              <T>Pick a bot to open its Home chat or manage its settings.</T>
            </p>
          </div>
          {bots.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border p-8 text-sm text-muted-foreground">
              <T>No bots yet. Create one to get started.</T>
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {bots.map((b) => (
                <button
                  key={b.id}
                  type="button"
                  onClick={() => void act(() => openBot(b.id))}
                  className="flex min-w-0 items-start gap-4 rounded-xl border border-border p-4 text-left transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted text-lg">
                    {b.avatar || "✦"}
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate font-medium">
                      {b.displayName}{" "}
                      {b.paused ? (
                        <span className="text-xs text-muted-foreground">
                          <T>Paused</T>
                        </span>
                      ) : null}
                    </span>
                    <span className="block text-sm text-muted-foreground">@{b.handle}</span>
                    <span className="mt-2 line-clamp-2 block text-sm text-muted-foreground">
                      {b.purpose}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : null}
      {section === "create" ? (
        <div className="max-w-xl space-y-5">
          <h2 className="text-xl font-semibold">
            <T>New bot</T>
          </h2>
          <BotProfileForm
            environmentId={environmentId}
            canWrite={commands.canWrite}
            onCancel={() => setSection("directory")}
            onSave={async (values) => {
              const created = await commands.create({
                ...values,
                commandId: CommandId.make(randomUUID()),
              });
              await refresh();
              await openBot(created.id);
            }}
          />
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
              setDetail(await commands.detail({ botId }));
              setAttentionWorkId(workId);
              setSection("items");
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
      {bot && detail && section === "home" ? (
        <div className="space-y-7">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <h2 className="text-2xl font-semibold">
                {bot.avatar} {bot.displayName}
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">@{bot.handle}</p>
              <p className="mt-3 max-w-2xl text-sm">{bot.purpose}</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={!commands.canWrite || bot.paused || busy}
                onClick={() => void act(() => chat("home"))}
              >
                <T>Open Home chat</T>
              </Button>
              <Button
                variant="outline"
                disabled={!commands.canWrite || bot.paused || busy}
                onClick={() => void act(() => chat("new-chat"))}
              >
                <T>New chat</T>
              </Button>
              <Button
                variant="outline"
                disabled={!commands.canWrite || bot.paused || busy}
                onClick={() => void act(() => chat("restart-home"))}
              >
                <T>Restart Home</T>
              </Button>
            </div>
          </div>
          <section className="space-y-3 border-t border-border pt-5">
            <h3 className="font-medium">
              <T>Chat history</T>
            </h3>
            {detail.chats.length ? (
              <div className="space-y-1">
                {detail.chats.map((c) => (
                  <Button key={c.threadId} variant="ghost" onClick={() => openThread(c.threadId)}>
                    {c.kind === "home" ? <T>Home chat</T> : <T>Chat</T>} ·{" "}
                    {new Date(c.createdAt).toLocaleString()}
                  </Button>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                <T>No chats yet.</T>
              </p>
            )}
          </section>
          <section className="space-y-3 border-t border-border pt-5">
            <h3 className="font-medium">
              <T>Home files</T>
            </h3>
            <div className="flex gap-2">
              {(["SOUL.md", "MEMORY.md"] as const).map((name) => (
                <Button
                  key={name}
                  variant={file?.name === name ? "secondary" : "outline"}
                  size="sm"
                  disabled={!commands.canReadHome}
                  onClick={() =>
                    void act(async () =>
                      setFile({
                        name,
                        data: await commands.readHome({ botId: bot.id, file: name }),
                      }),
                    )
                  }
                >
                  {name}
                </Button>
              ))}
            </div>
            {file && commands.canReadHome ? (
              <BotHomeEditor
                key={`${bot.id}:${file.name}:${file.data.revision}`}
                file={file.name}
                initial={file.data}
                canWrite={commands.canSaveHome}
                save={(name, data) => commands.saveHome({ botId: bot.id, file: name, ...data })}
                reload={(name) => commands.readHome({ botId: bot.id, file: name })}
              />
            ) : null}
          </section>
        </div>
      ) : null}
      {bot && detail && section === "items" ? (
        <BotItems
          key={`${bot.id}:${attentionWorkId ?? ""}`}
          environmentId={environmentId}
          bot={detail}
          initialWorkId={attentionWorkId}
        />
      ) : null}
      {bot && detail && section === "schedules" ? (
        <BotSchedules key={bot.id} environmentId={environmentId} detail={detail} />
      ) : null}
      {bot && detail && section === "settings" ? (
        <div className="max-w-2xl space-y-8">
          <h2 className="text-xl font-semibold">
            <T>Bot settings</T>
          </h2>
          <BotProfileForm
            key={bot.id}
            environmentId={environmentId}
            bot={bot}
            canWrite={commands.canWrite}
            onCancel={() => setSection("home")}
            onSave={async ({ handle: _handle, ...values }) => {
              await commands.update({ botId: bot.id, ...values });
              await refresh();
              setDetail(await commands.detail({ botId: bot.id }));
              setSection("home");
            }}
          />
          <section className="space-y-3 border-t border-border pt-5">
            <h3 className="font-medium">
              <T>Project access</T>
            </h3>
            <p className="text-sm text-muted-foreground">
              <T>
                Worktree access is isolated by default. Direct access allows changes in the original
                working directory.
              </T>
            </p>
            {projects.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                <T>No projects in this environment.</T>
              </p>
            ) : (
              projects.map((project) => {
                const mode =
                  detail.grants.find((grant) => grant.projectId === project.id)?.mode ?? "none";
                return (
                  <div
                    key={project.id}
                    className="flex flex-wrap items-center justify-between gap-3"
                  >
                    <span className="text-sm">{project.title}</span>
                    <div className="w-48">
                      <Select
                        value={mode}
                        disabled={!commands.canWrite || busy}
                        onValueChange={(next) => {
                          if (next !== "none" && next !== "direct" && next !== "worktree") return;
                          if (
                            next === "direct" &&
                            !window.confirm(
                              gt`Allow this bot to work directly in the project directory?`,
                            )
                          )
                            return;
                          void act(async () => {
                            if (next === "none" && mode !== "none") {
                              const active = await commands.activeWorkers({
                                botId: bot.id,
                                projectId: project.id,
                              });
                              const count = active.length;
                              if (
                                !window.confirm(
                                  gt`Revoke access? ${count} active worker runs will not be stopped.`,
                                )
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
                        <SelectTrigger>
                          <SelectValue />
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
                  </div>
                );
              })
            )}
            <BotActiveWorkers environmentId={environmentId} botId={bot.id} />
          </section>
          <section className="space-y-3 border-t border-border pt-5">
            <h3 className="font-medium">
              <T>Bot status</T>
            </h3>
            <p className="text-sm text-muted-foreground">
              <T>Pausing stops new requests. Running work is not stopped.</T>
            </p>
            <div className="flex gap-2">
              <Button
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
              <Button
                variant="destructive-outline"
                disabled={!commands.canWrite || busy}
                onClick={() => {
                  if (window.confirm(gt`Delete this bot? Its Home files will be kept.`))
                    void act(async () => {
                      await commands.remove({ botId: bot.id });
                      await refresh();
                      setDetail(null);
                      setSection("directory");
                    });
                }}
              >
                <T>Delete bot</T>
              </Button>
            </div>
          </section>
        </div>
      ) : null}
    </div>
  );
}
