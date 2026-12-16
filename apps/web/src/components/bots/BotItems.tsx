import {
  type BotDetail,
  type BotWork,
  type BotWorkDetail,
  type BotWorkId,
  type BotWorkStatus,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, ChevronRightIcon, ClipboardListIcon, PlusIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { pickModelSelection } from "@t3tools/shared/model";

import { requestConfirmDialog } from "../../confirmDialog";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { useManagedPolicy } from "../../state/managedPolicy";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useProjects, useQuietThreadShell } from "../../state/entities";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { resolveRuntimeModeOptions, runtimeModeConfig } from "../chat/runtimeModeConfig";
import { resolvePullRequestState } from "../pullRequest/pullRequestPresentation";
import { SettingsGroup } from "../settings/SettingsGroup";
import { SettingsSection } from "../settings/settingsLayout";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { BotActiveWorkers } from "./BotActiveWorkers";
import { useBotCommands } from "./botCommands";
import { createRetryableItemCommand } from "./retryableItemCommand";
import { workerPullRequests } from "./workerPullRequests";

const statuses: readonly BotWorkStatus[] = [
  "open",
  "waiting-owner",
  "waiting-external",
  "done",
  "cancelled",
];

function Status({ value }: { value: BotWorkStatus }) {
  switch (value) {
    case "open":
      return <T>Open</T>;
    case "waiting-owner":
      return <T>Waiting for you</T>;
    case "waiting-external":
      return <T>Waiting on someone else</T>;
    case "done":
      return <T>Done</T>;
    case "cancelled":
      return <T>Cancelled</T>;
  }
}

function statusBadgeVariant(value: BotWorkStatus) {
  switch (value) {
    case "open":
      return "info" as const;
    case "waiting-owner":
      return "warning" as const;
    case "waiting-external":
      return "secondary" as const;
    case "done":
      return "success" as const;
    case "cancelled":
      return "outline" as const;
  }
}

export function BotItems({
  environmentId,
  bot,
  initialWorkId = null,
}: {
  environmentId: EnvironmentId;
  bot: BotDetail;
  initialWorkId?: BotWorkId | null;
}) {
  const commands = useBotCommands(environmentId);
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const settings = useEnvironmentSettings(environmentId);
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const policy = useManagedPolicy(environmentId);
  const projects = useProjects().filter((p) => p.environmentId === environmentId);
  const [items, setItems] = useState<readonly BotWork[] | null>(null);
  const [selected, setSelected] = useState<BotWorkId | null>(initialWorkId);
  const [detail, setDetail] = useState<BotWorkDetail | null>(null);
  const [creating, setCreating] = useState(false);
  const [projectId, setProjectId] = useState<ProjectId | null>(
    () => bot.grants[0]?.projectId ?? projects[0]?.id ?? null,
  );
  const [title, setTitle] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [status, setStatus] = useState<BotWorkStatus>("open");
  const [reason, setReason] = useState("");
  const [comment, setComment] = useState("");
  const [instruction, setInstruction] = useState("");
  const [mode, setMode] = useState<"worktree" | "direct">("worktree");
  const [baseRef, setBaseRef] = useState("");
  const [workerModel, setWorkerModel] = useState<ModelSelection | null>(null);
  const [retryModel, setRetryModel] = useState<ModelSelection | null>(null);
  const [retryPermission, setRetryPermission] = useState(bot.bot.runtimeMode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [initializedWork, setInitializedWork] = useState<BotWorkId | null>(null);
  const updateCommand = useRef(createRetryableItemCommand());
  const dispatchCommand = useRef(createRetryableItemCommand());
  const createCommand = useRef(createRetryableItemCommand());
  const acceptCommand = useRef(createRetryableItemCommand());
  const acting = useRef(false);

  const openThread = (threadId: ThreadId) =>
    void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });

  async function act(fn: () => Promise<void>) {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setBusy(false);
    acting.current = false;
  }

  async function refresh() {
    setItems(await commands.listWork({ botId: bot.bot.id }));
    if (selected) setDetail(await commands.getWork({ workId: selected }));
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the item view in sync with server revisions
  useEffect(() => {
    let active = true;
    let sequence = 0;
    const load = () => {
      sequence = sequence + 1;
      const n = sequence;
      void commands
        .listWork({ botId: bot.bot.id })
        .then((next) => {
          if (active && n === sequence) setItems(next);
        })
        .catch((e: unknown) => {
          if (active) setError(e instanceof Error ? e.message : String(e));
        });
      if (selected)
        void commands
          .getWork({ workId: selected })
          .then((next) => {
            if (active && n === sequence) {
              setDetail(next);
              if (selected === initialWorkId && initializedWork !== selected) {
                setStatus(next.work.status);
                setReason(next.work.waitingReason ?? "");
                setInitializedWork(selected);
              }
            }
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
  }, [commands, bot.bot.id, selected, initialWorkId, initializedWork]);

  const selectedWork = detail?.work.id === selected ? detail : null;
  const closed = selectedWork?.work.status === "done" || selectedWork?.work.status === "cancelled";
  const queued = (selectedWork?.work.queuedWorkers ?? 0) > 0;
  const canUpdate = commands.canWrite && (!closed || commands.canAcceptWork);
  const canMarkDone = commands.canAcceptWork && selectedWork?.workers.length === 0 && !queued;
  const canSaveProgress = canUpdate && !busy && (status !== "done" || canMarkDone);
  const selectedModel = retryModel ?? workerModel ?? bot.bot.modelSelection;
  const selectedProvider = entries.find((entry) => entry.instanceId === selectedModel.instanceId);
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    selectedModel.instanceId,
    selectedModel.model,
  );
  const modes = selectedProvider?.snapshot.supportedRuntimeModes;
  const runtimeSupported = !modes?.length || modes.includes(bot.bot.runtimeMode);
  const permission = resolveRuntimeModeOptions([bot.bot.runtimeMode], policy, messages)[0];
  const canLaunchModel = Boolean(
    selectedProvider?.enabled &&
    selectedProvider.isAvailable &&
    runtimeSupported &&
    !permission?.disabledReason &&
    (!workerModel || commands.canChooseWorkerModel) &&
    (!retryModel || retryPermission === bot.bot.runtimeMode),
  );
  const resetDispatch = () => {
    dispatchCommand.current.invalidate();
    setRetryModel(null);
  };
  const grant = selectedWork && bot.grants.find((g) => g.projectId === selectedWork.work.projectId);
  const projectLabel = (id: ProjectId) => projects.find((p) => p.id === id)?.title ?? id;

  const openCreateDialog = () => {
    updateCommand.current.invalidate();
    resetDispatch();
    createCommand.current.invalidate();
    if (!projectId) {
      setProjectId(bot.grants[0]?.projectId ?? projects[0]?.id ?? null);
    }
    setCreating(true);
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">
            <T>Items</T>
          </h2>
          <p className="text-xs text-muted-foreground">
            <T>Track delegated goals, acceptance criteria, and worker runs.</T>
          </p>
        </div>
        <Button size="sm" disabled={!commands.canWrite || busy} onClick={openCreateDialog}>
          <PlusIcon />
          <T>New item</T>
        </Button>
      </div>

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}

      {selectedWork ? (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                updateCommand.current.invalidate();
                resetDispatch();
                setSelected(null);
                setDetail(null);
              }}
            >
              <ArrowLeftIcon />
              <T>Back to items</T>
            </Button>
            {selectedWork.work.source?.kind === "thread" ? (
              (() => {
                const threadId = selectedWork.work.source.threadId;
                return (
                  <Button size="sm" variant="outline" onClick={() => openThread(threadId)}>
                    <T>Open source thread</T>
                  </Button>
                );
              })()
            ) : selectedWork.work.source?.kind === "room" ? (
              <Badge variant="outline" size="sm">
                <T>Source: group room</T> · {selectedWork.work.source.roomId}
              </Badge>
            ) : null}
          </div>

          <SettingsGroup className="p-4" divided={false}>
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="min-w-0 break-words [overflow-wrap:anywhere] text-base font-semibold">
                  {selectedWork.work.title}
                </h3>
                <Badge variant={statusBadgeVariant(selectedWork.work.status)} size="sm">
                  <Status value={selectedWork.work.status} />
                </Badge>
                {selectedWork.work.accepted ? (
                  <Badge variant="success" size="sm">
                    <T>Accepted</T>
                  </Badge>
                ) : !closed && selectedWork.review?.proof ? (
                  <Badge variant="warning" size="sm">
                    <T>Result ready for review</T>
                  </Badge>
                ) : !closed && selectedWork.workers.some((worker) => worker.state === "pending") ? (
                  <Badge variant="info" size="sm">
                    <T>Worker active or starting</T>
                  </Badge>
                ) : !closed && queued ? (
                  <Badge variant="secondary" size="sm">
                    <T>Waiting to start</T>
                  </Badge>
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground">
                {projectLabel(selectedWork.work.projectId)}
              </p>
              <p className="text-xs font-medium text-muted-foreground">
                <T>Completion criteria</T>
              </p>
              <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-sm leading-relaxed">
                {selectedWork.work.acceptance}
              </p>
              {selectedWork.work.accepted ? (
                <div className="space-y-1 text-sm">
                  <p className="font-medium">
                    <T>Accepted result</T>
                  </p>
                  <details className="text-xs text-muted-foreground">
                    <summary className="cursor-pointer">
                      <T>Acceptance proof</T>
                    </summary>
                    <p className="break-all">
                      {selectedWork.work.accepted.runId} · {selectedWork.work.accepted.revision}
                    </p>
                  </details>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => openThread(selectedWork.work.accepted!.threadId)}
                  >
                    <T>Open accepted worker</T>
                  </Button>
                </div>
              ) : null}
              {selectedWork.work.waitingReason ? (
                <div className="rounded-md border border-warning/30 bg-warning/8 px-3 py-2 text-sm break-words [overflow-wrap:anywhere] text-warning-foreground">
                  <span className="font-medium">
                    <T>Waiting reason:</T>{" "}
                  </span>
                  {selectedWork.work.waitingReason}
                </div>
              ) : null}
            </div>
          </SettingsGroup>

          {selectedWork.review && !closed ? (
            <SettingsSection title={gt`Review result`} variant="plain">
              <SettingsGroup className="space-y-3 p-4" divided={false}>
                <div>
                  <p className="text-xs font-medium text-muted-foreground">
                    <T>Worker result</T>
                  </p>
                  <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-sm">
                    {selectedWork.review.result}
                  </p>
                </div>
                <details className="text-xs text-muted-foreground">
                  <summary className="cursor-pointer">
                    <T>Result proof</T>
                  </summary>
                  <p className="break-all">
                    {selectedWork.review.proof.runId} · {selectedWork.review.proof.revision}
                  </p>
                </details>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => openThread(selectedWork.review!.proof.threadId)}
                  >
                    <T>Open worker run</T>
                  </Button>
                  <Button
                    size="sm"
                    disabled={!commands.canAcceptWork || busy || queued}
                    onClick={() =>
                      void act(async () => {
                        if (!selectedWork.review || queued) return;
                        await acceptCommand.current.run(
                          {
                            workId: selectedWork.work.id,
                            proof: selectedWork.review.proof,
                            comment: "",
                          },
                          commands.acceptWork,
                        );
                        setStatus("done");
                        await refresh();
                      })
                    }
                  >
                    <T>Accept result</T>
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  <T>To request changes, send a follow-up instruction to the worker below.</T>
                </p>
              </SettingsGroup>
            </SettingsSection>
          ) : null}

          <SettingsSection title={gt`Progress`} variant="plain">
            {selectedWork.events.length > 0 ? (
              <SettingsGroup className="divide-y">
                {selectedWork.events.map((event) => (
                  <div key={event.commandId} className="space-y-1 px-4 py-3 text-sm">
                    <time className="block text-xs text-muted-foreground">
                      {new Date(event.createdAt).toLocaleString()}
                    </time>
                    <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                      {event.text}
                    </p>
                  </div>
                ))}
              </SettingsGroup>
            ) : null}
            <SettingsGroup className="p-4" divided={false}>
              <form
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!canSaveProgress) return;
                  void act(async () => {
                    await updateCommand.current.run(
                      {
                        workId: selectedWork.work.id,
                        status,
                        waitingReason: reason.trim() || null,
                        comment,
                      },
                      commands.updateWork,
                    );
                    setComment("");
                    await refresh();
                  });
                }}
              >
                <p className="text-xs text-muted-foreground">
                  <T>
                    Review the result against the completion criteria before marking this item done.
                    A worker reply or stop request does not accept the work.
                  </T>
                </p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label>
                      <T>Status</T>
                    </Label>
                    <Select
                      value={status}
                      disabled={!canUpdate || busy}
                      onValueChange={(v) => {
                        if (v && statuses.includes(v)) {
                          if (v !== status) updateCommand.current.invalidate();
                          setStatus(v);
                        }
                      }}
                    >
                      <SelectTrigger size="sm">
                        <SelectValue>
                          <Status value={status} />
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {statuses
                          .filter((s) => s !== "done" || canMarkDone)
                          .map((s) => (
                            <SelectItem key={s} value={s}>
                              <Status value={s} />
                            </SelectItem>
                          ))}
                      </SelectPopup>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="item-waiting-reason">
                      <T>Waiting reason</T>
                    </Label>
                    <Input
                      id="item-waiting-reason"
                      disabled={!canUpdate || busy}
                      placeholder={gt`Optional`}
                      value={reason}
                      onChange={(e) => {
                        updateCommand.current.invalidate();
                        setReason(e.target.value);
                      }}
                    />
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="item-comment">
                    <T>Comment</T>
                  </Label>
                  <Textarea
                    id="item-comment"
                    disabled={!canUpdate || busy}
                    rows={2}
                    placeholder={gt`Add a progress update (optional)`}
                    value={comment}
                    onChange={(e) => {
                      updateCommand.current.invalidate();
                      setComment(e.target.value);
                    }}
                  />
                </div>
                <Button type="submit" size="sm" disabled={!canSaveProgress}>
                  <T>Update item</T>
                </Button>
              </form>
            </SettingsGroup>
          </SettingsSection>

          <SettingsSection title={gt`Workers`} variant="plain">
            {queued ? (
              <SettingsGroup className="px-4 py-3 text-sm text-muted-foreground" divided={false}>
                <p>{gt`Workers waiting to start: ${{ count: selectedWork.work.queuedWorkers ?? 0 }}`}</p>
                <p className="mt-1 text-xs">
                  <T>To cancel, change the item status to Cancelled.</T>
                </p>
              </SettingsGroup>
            ) : null}
            {selectedWork.workers.length === 0 && !queued ? (
              <SettingsGroup className="px-4 py-3 text-sm text-muted-foreground" divided={false}>
                <T>No workers yet.</T>
              </SettingsGroup>
            ) : selectedWork.workers.length > 0 ? (
              <div className="space-y-3">
                {selectedWork.workers.map((worker) => (
                  <WorkerRow
                    key={worker.threadId}
                    environmentId={environmentId}
                    detail={selectedWork}
                    worker={worker}
                    canWrite={commands.canWrite}
                    onRefresh={refresh}
                  />
                ))}
              </div>
            ) : null}
            <BotActiveWorkers
              environmentId={environmentId}
              botId={bot.bot.id}
              workId={selectedWork.work.id}
            />
            <SettingsGroup className="p-4" divided={false}>
              <form
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (acting.current || !canLaunchModel || closed || queued) return;
                  void act(async () => {
                    if (mode === "direct") {
                      const prompt = gt`Start this worker in the original project directory?`;
                      const confirmed = await (requestConfirmDialog(prompt, {
                        variant: "destructive",
                      }) ?? Promise.resolve(window.confirm(prompt)));
                      if (!confirmed) return;
                    }
                    setRetryModel(selectedModel);
                    setRetryPermission(bot.bot.runtimeMode);
                    const result = await dispatchCommand.current.run(
                      {
                        workId: selectedWork.work.id,
                        text: instruction.trim(),
                        mode,
                        ...(workerModel ? { modelSelection: selectedModel } : {}),
                        expectedRuntimeMode: retryModel ? retryPermission : bot.bot.runtimeMode,
                        ...(baseRef.trim() && mode === "worktree"
                          ? { baseRef: baseRef.trim() }
                          : {}),
                      },
                      commands.dispatchWork,
                    );
                    setRetryModel(null);
                    setInstruction("");
                    await refresh();
                    openThread(result.threadId);
                  });
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h4 className="text-sm font-medium">
                    <T>Start a worker</T>
                  </h4>
                  {!grant ? (
                    <Badge variant="warning" size="sm">
                      <T>Project access required in Bot settings</T>
                    </Badge>
                  ) : null}
                </div>
                {closed ? (
                  <p className="text-xs text-muted-foreground">
                    <T>Reopen this item before starting a worker or sending instructions.</T>
                  </p>
                ) : null}
                <Textarea
                  required
                  disabled={busy || closed}
                  rows={3}
                  aria-label={gt`Instructions`}
                  placeholder={gt`Give the worker clear instructions for this item...`}
                  value={instruction}
                  onChange={(e) => {
                    resetDispatch();
                    setInstruction(e.target.value);
                  }}
                />
                <div className="space-y-2">
                  <Label>
                    <T>Worker agent and model</T>
                  </Label>
                  <div className="flex flex-wrap items-center gap-2">
                    <ProviderModelPicker
                      environmentId={environmentId}
                      disabled={busy || !commands.canChooseWorkerModel}
                      activeInstanceId={selectedModel.instanceId}
                      model={selectedModel.model}
                      lockedProvider={null}
                      instanceEntries={entries}
                      modelOptionsByInstance={modelOptions}
                      isComposerOwned={false}
                      onInstanceModelChange={(instanceId, model) => {
                        resetDispatch();
                        setWorkerModel(pickModelSelection(selectedModel, instanceId, model));
                      }}
                    />
                    {workerModel || retryModel ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => {
                          resetDispatch();
                          setWorkerModel(null);
                        }}
                      >
                        <T>Use bot default</T>
                      </Button>
                    ) : null}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {workerModel || retryModel ? (
                      <T>Selected for this worker.</T>
                    ) : (
                      <T>Using this bot's model by default.</T>
                    )}
                  </p>
                  <p className="text-xs text-muted-foreground">{gt`Worker permission: ${{ permission: messages(runtimeModeConfig[bot.bot.runtimeMode].label) }}`}</p>
                  {!canLaunchModel ? (
                    <p role="alert" className="text-xs text-destructive">
                      <T>
                        The selected provider or the bot's saved permission is unavailable. Choose a
                        compatible provider or update the bot's permissions before starting.
                      </T>
                    </p>
                  ) : null}
                  {retryModel && retryPermission !== bot.bot.runtimeMode ? (
                    <div className="space-y-2">
                      <p role="alert" className="text-xs text-destructive">
                        <T>
                          The bot's permission changed after the previous attempt. Check the worker
                          before starting a new request; the previous request may have succeeded.
                        </T>
                      </p>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={resetDispatch}
                      >
                        <T>Start a new request with current permission</T>
                      </Button>
                    </div>
                  ) : null}
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label>
                      <T>Working directory</T>
                    </Label>
                    <Select
                      value={mode}
                      disabled={busy}
                      onValueChange={(v) => {
                        if (v === "direct" || v === "worktree") {
                          if (v !== mode) resetDispatch();
                          setMode(v);
                        }
                      }}
                    >
                      <SelectTrigger size="sm">
                        <SelectValue>
                          {mode === "direct" ? <T>Direct access</T> : <T>Separate directory</T>}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value="worktree">
                          <T>Separate directory</T>
                        </SelectItem>
                        {grant?.mode === "direct" ? (
                          <SelectItem value="direct">
                            <T>Direct access</T>
                          </SelectItem>
                        ) : null}
                      </SelectPopup>
                    </Select>
                  </div>
                  {mode === "worktree" ? (
                    <div className="space-y-1.5">
                      <Label htmlFor="worker-base-ref">
                        <T>Base ref (Git only)</T>
                      </Label>
                      <Input
                        id="worker-base-ref"
                        disabled={busy}
                        placeholder={gt`Leave blank for non-Git projects`}
                        value={baseRef}
                        onChange={(e) => {
                          resetDispatch();
                          setBaseRef(e.target.value);
                        }}
                      />
                    </div>
                  ) : null}
                </div>
                <Button
                  type="submit"
                  size="sm"
                  disabled={
                    !commands.canWrite ||
                    busy ||
                    bot.bot.paused ||
                    closed ||
                    queued ||
                    !grant ||
                    !canLaunchModel ||
                    (mode === "direct" && grant.mode !== "direct") ||
                    !instruction.trim()
                  }
                >
                  <T>Start worker</T>
                </Button>
              </form>
            </SettingsGroup>
          </SettingsSection>
        </div>
      ) : (
        <>
          {items === null ? (
            <SettingsGroup className="px-4 py-3 text-sm text-muted-foreground" divided={false}>
              <T>Loading…</T>
            </SettingsGroup>
          ) : items.length === 0 ? (
            <SettingsGroup divided={false}>
              <Empty size="compact">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <ClipboardListIcon />
                  </EmptyMedia>
                  <EmptyTitle>
                    <T>No items yet</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>
                      Create an item for a granted project to track deliverables and dispatch
                      isolated workers.
                    </T>
                  </EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button
                    size="sm"
                    disabled={!commands.canWrite || busy}
                    onClick={openCreateDialog}
                  >
                    <PlusIcon />
                    <T>New item</T>
                  </Button>
                </EmptyContent>
              </Empty>
            </SettingsGroup>
          ) : (
            <SettingsGroup className="divide-y">
              {items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={busy}
                  className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors hover:bg-accent/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                  onClick={() => {
                    updateCommand.current.invalidate();
                    resetDispatch();
                    setStatus(item.status);
                    setReason(item.waitingReason ?? "");
                    setComment("");
                    setSelected(item.id);
                  }}
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium">{item.title}</span>
                      <Badge variant={statusBadgeVariant(item.status)} size="sm">
                        <Status value={item.status} />
                      </Badge>
                      {(item.queuedWorkers ?? 0) > 0 ? (
                        <Badge variant="secondary" size="sm">
                          <T>Waiting to start</T>
                        </Badge>
                      ) : null}
                    </div>
                    <p className="truncate text-xs text-muted-foreground">
                      {projectLabel(item.projectId)}
                      {item.waitingReason ? ` · ${item.waitingReason}` : ""}
                    </p>
                  </div>
                  <ChevronRightIcon
                    aria-hidden="true"
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                </button>
              ))}
            </SettingsGroup>
          )}
        </>
      )}

      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>New item</T>
            </DialogTitle>
            <DialogDescription>
              <T>Define what this bot should complete and which project it belongs to.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <fieldset disabled={busy} className="min-w-0 space-y-4">
              <div className="space-y-1.5">
                <Label>
                  <T>Project</T>
                </Label>
                <Select
                  value={projectId}
                  onValueChange={(value) => {
                    if (value !== projectId) createCommand.current.invalidate();
                    setProjectId(value);
                  }}
                >
                  <SelectTrigger size="sm">
                    <SelectValue placeholder={gt`Select a project`}>
                      {projectId ? projectLabel(projectId) : null}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {projects.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.title}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-item-title">
                  <T>Title</T>
                </Label>
                <Input
                  id="new-item-title"
                  required
                  placeholder={gt`e.g. Audit release notes for v1.4`}
                  value={title}
                  onChange={(e) => {
                    createCommand.current.invalidate();
                    setTitle(e.target.value);
                  }}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-item-acceptance">
                  <T>Completion criteria</T>
                </Label>
                <Textarea
                  id="new-item-acceptance"
                  required
                  rows={4}
                  placeholder={gt`Describe what done looks like...`}
                  value={acceptance}
                  onChange={(e) => {
                    createCommand.current.invalidate();
                    setAcceptance(e.target.value);
                  }}
                />
              </div>
            </fieldset>
          </DialogPanel>
          <DialogFooter>
            <DialogClose
              render={<Button type="button" variant="outline" size="sm" disabled={busy} />}
            >
              <T>Cancel</T>
            </DialogClose>
            <Button
              type="button"
              size="sm"
              disabled={
                !commands.canWrite || busy || !projectId || !title.trim() || !acceptance.trim()
              }
              onClick={() => {
                if (!projectId) return;
                void act(async () => {
                  const item = await createCommand.current.run(
                    {
                      botId: bot.bot.id,
                      projectId,
                      title: title.trim(),
                      acceptance: acceptance.trim(),
                      source: null,
                    },
                    commands.createWork,
                  );
                  setCreating(false);
                  setTitle("");
                  setAcceptance("");
                  setStatus(item.status);
                  setReason(item.waitingReason ?? "");
                  setComment("");
                  setSelected(item.id);
                  setDetail(await commands.getWork({ workId: item.id }));
                });
              }}
            >
              <T>Create item</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}

function WorkerRow({
  environmentId,
  detail,
  worker,
  canWrite,
  onRefresh,
}: {
  environmentId: EnvironmentId;
  detail: BotWorkDetail;
  worker: BotWorkDetail["workers"][number];
  canWrite: boolean;
  onRefresh: () => Promise<void>;
}) {
  const commands = useBotCommands(environmentId);
  const navigate = useNavigate();
  const gt = useGT();
  const [text, setText] = useState("");
  const messages = useMessages();
  const shell = useQuietThreadShell({ environmentId, threadId: worker.threadId });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const instructCommand = useRef(createRetryableItemCommand());
  const acting = useRef(false);

  async function act(fn: () => Promise<void>) {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    setError(null);
    try {
      await fn();
      await onRefresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setBusy(false);
    acting.current = false;
  }

  return (
    <SettingsGroup className="p-4" divided={false}>
      <article className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Badge
              variant={
                worker.state === "completed"
                  ? "success"
                  : worker.state === "failed" || worker.state === "stopped"
                    ? "error"
                    : "info"
              }
              size="sm"
            >
              {worker.state}
            </Badge>
            {shell?.title ? (
              <span className="truncate text-sm font-medium">{shell.title}</span>
            ) : null}
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: { environmentId, threadId: worker.threadId },
              })
            }
          >
            <T>Open worker</T>
          </Button>
        </div>
        {worker.result ? (
          <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-sm leading-relaxed">
            {worker.result}
          </p>
        ) : null}
        {worker.deliveryError ? (
          <p className="text-sm text-destructive">{worker.deliveryError}</p>
        ) : null}
        {workerPullRequests(worker, shell).map((pr) => {
          const state = pr.snapshot && resolvePullRequestState(pr.snapshot, messages);
          return (
            <a
              key={pr.url}
              href={pr.url}
              target="_blank"
              rel="noreferrer"
              className="flex w-fit flex-wrap items-center gap-1.5 text-sm text-primary underline"
            >
              {pr.repository} #{pr.number}
              {state ? (
                <span
                  className={`inline-flex items-center gap-1 no-underline ${state.toneClassName}`}
                >
                  <state.Icon aria-hidden className="size-3.5" />
                  {state.label}
                </span>
              ) : null}
            </a>
          );
        })}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (detail.work.status === "done" || detail.work.status === "cancelled") return;
            void act(async () => {
              await instructCommand.current.run(
                {
                  workId: detail.work.id,
                  threadId: worker.threadId,
                  text: text.trim(),
                },
                commands.instructWork,
              );
              setText("");
            });
          }}
        >
          <Input
            disabled={busy || detail.work.status === "done" || detail.work.status === "cancelled"}
            aria-label={gt`Additional instruction`}
            placeholder={gt`Send follow-up instructions to this worker...`}
            value={text}
            onChange={(e) => {
              instructCommand.current.invalidate();
              setText(e.target.value);
            }}
          />
          <Button
            type="submit"
            size="sm"
            disabled={
              !canWrite ||
              busy ||
              detail.work.status === "done" ||
              detail.work.status === "cancelled" ||
              !text.trim()
            }
          >
            <T>Send</T>
          </Button>
        </form>
      </article>
    </SettingsGroup>
  );
}
