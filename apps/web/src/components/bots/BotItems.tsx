import {
  type BotDetail,
  type BotActiveWorker,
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
import { useEffect, useRef, useState, type ReactNode } from "react";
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

function CompactDisclosure({
  compact,
  title,
  children,
}: {
  compact: boolean;
  title: string;
  children: ReactNode;
}) {
  if (!compact) return children;
  return (
    <details className="space-y-2">
      <summary className="cursor-pointer text-sm font-medium">{title}</summary>
      {children}
    </details>
  );
}

type BotItemsProps = {
  environmentId: EnvironmentId;
  bot: BotDetail;
  initialWorkId?: BotWorkId | null;
  compact?: {
    verified: boolean;
    unavailable: boolean;
    failureEpoch: number;
    workers: readonly BotActiveWorker[];
    onBack: () => void;
    onFullPage: () => void;
  };
};

export function BotItems(props: BotItemsProps) {
  return (
    <BotItemsContent
      key={JSON.stringify([props.environmentId, props.bot.bot.id, props.initialWorkId ?? null])}
      {...props}
    />
  );
}

function BotItemsContent({ environmentId, bot, initialWorkId = null, compact }: BotItemsProps) {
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
  const [statusDraft, setStatusDraft] = useState<BotWorkStatus | null>(null);
  const [reasonDraft, setReasonDraft] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [instruction, setInstruction] = useState("");
  const [mode, setMode] = useState<"worktree" | "direct">("worktree");
  const [baseRef, setBaseRef] = useState("");
  const [workerModel, setWorkerModel] = useState<ModelSelection | null>(null);
  const [retryModel, setRetryModel] = useState<ModelSelection | null>(null);
  const [retryPermission, setRetryPermission] = useState(bot.bot.runtimeMode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [verified, setVerified] = useState(false);
  const [confirmedEpoch, setConfirmedEpoch] = useState<number | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [workerDrafts, setWorkerDrafts] = useState<ReadonlyMap<ThreadId, string>>(new Map());
  const updateCommand = useRef(createRetryableItemCommand());
  const dispatchCommand = useRef(createRetryableItemCommand());
  const createCommand = useRef(createRetryableItemCommand());
  const acceptCommand = useRef(createRetryableItemCommand());
  const acting = useRef(false);
  const revision = useRef(0);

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
    const current = revision.current;
    setVerified(false);
    try {
      const [nextItems, next] = await Promise.all([
        compact ? Promise.resolve(null) : commands.listWork({ botId: bot.bot.id }),
        selected ? commands.getWork({ workId: selected }) : Promise.resolve(null),
      ]);
      if (current !== revision.current) return;
      if (next && (next.work.botId !== bot.bot.id || next.work.id !== selected)) {
        setDetail(null);
        setLoadFailed(true);
        setSelected(null);
        setStatusDraft(null);
        setReasonDraft(null);
        setComment("");
        setInstruction("");
        setWorkerDrafts(new Map());
        setError(gt`Could not load item.`);
        return;
      }
      if (nextItems) setItems(nextItems);
      setDetail(next);
      setLoadFailed(false);
      setConfirmedEpoch(compact?.failureEpoch ?? 0);
      setVerified(true);
    } catch (error) {
      if (current === revision.current) {
        setDetail(null);
        setLoadFailed(true);
        setError(error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
  }

  const isCompact = Boolean(compact);
  const unavailable = compact?.unavailable ?? false;
  const failureEpoch = compact?.failureEpoch ?? 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the item view in sync with server revisions
  useEffect(() => {
    if (unavailable) return;
    let active = true;
    let sequence = 0;
    const load = () => {
      revision.current += 1;
      sequence = sequence + 1;
      const n = sequence;
      setVerified(false);
      void Promise.all([
        isCompact ? Promise.resolve(null) : commands.listWork({ botId: bot.bot.id }),
        selected ? commands.getWork({ workId: selected }) : Promise.resolve(null),
      ])
        .then(([nextItems, next]) => {
          if (active && n === sequence) {
            if (next && (next.work.botId !== bot.bot.id || next.work.id !== selected)) {
              setDetail(null);
              setLoadFailed(true);
              setSelected(null);
              setStatusDraft(null);
              setReasonDraft(null);
              setComment("");
              setInstruction("");
              setWorkerDrafts(new Map());
              setError(gt`Could not load item.`);
              return;
            }
            if (nextItems) setItems(nextItems);
            setDetail(next);
            setLoadFailed(false);
            setConfirmedEpoch(failureEpoch);
            setVerified(true);
            setError(null);
          }
        })
        .catch((e: unknown) => {
          if (active && n === sequence) {
            setItems(null);
            setDetail(null);
            setLoadFailed(true);
            setError(e instanceof Error ? e.message : String(e));
          }
        });
    };
    const unsubscribe = commands.watch(load);
    return () => {
      active = false;
      revision.current += 1;
      unsubscribe();
    };
  }, [commands, bot.bot.id, selected, isCompact, unavailable, failureEpoch, gt]);

  const selectedWork =
    confirmedEpoch === failureEpoch &&
    detail?.work.id === selected &&
    detail.work.botId === bot.bot.id
      ? detail
      : null;
  const status = statusDraft ?? selectedWork?.work.status ?? "open";
  const reason = reasonDraft ?? selectedWork?.work.waitingReason ?? "";
  const writable = confirmedEpoch === failureEpoch && verified && (compact?.verified ?? true);
  const closed = selectedWork?.work.status === "done" || selectedWork?.work.status === "cancelled";
  const queued = (selectedWork?.work.queuedWorkers ?? 0) > 0;
  const canEdit = commands.canWrite && (!closed || commands.canAcceptWork);
  const canUpdate = writable && canEdit;
  const canMarkDone =
    writable && commands.canAcceptWork && selectedWork?.workers.length === 0 && !queued;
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

  function backToItems() {
    updateCommand.current.invalidate();
    resetDispatch();
    setStatusDraft(null);
    setReasonDraft(null);
    setComment("");
    setInstruction("");
    setMode("worktree");
    setBaseRef("");
    setWorkerModel(null);
    setWorkerDrafts(new Map());
    setLoadFailed(false);
    if (compact) compact.onBack();
    else {
      setSelected(null);
      setDetail(null);
    }
  }

  async function leaveItem(next: () => void, sentInstruction = false) {
    const dirty =
      comment.trim() ||
      (!sentInstruction && instruction.trim()) ||
      baseRef.trim() ||
      mode !== "worktree" ||
      workerModel !== null ||
      workerDrafts.size > 0 ||
      (statusDraft !== null && (!selectedWork || statusDraft !== selectedWork.work.status)) ||
      (reasonDraft !== null &&
        (!selectedWork || reasonDraft !== (selectedWork.work.waitingReason ?? "")));
    if (dirty) {
      const prompt = gt`Discard draft?`;
      const confirmed = await (requestConfirmDialog(prompt, { variant: "destructive" }) ??
        Promise.resolve(window.confirm(prompt)));
      if (!confirmed) return;
    }
    next();
  }

  const openCreateDialog = () => {
    updateCommand.current.invalidate();
    resetDispatch();
    createCommand.current.invalidate();
    if (!projectId) {
      setProjectId(bot.grants[0]?.projectId ?? projects[0]?.id ?? null);
    }
    setCreating(true);
  };

  if (unavailable) return null;
  if (loadFailed)
    return (
      <div className="space-y-2">
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <Button size="sm" variant="ghost" onClick={() => void leaveItem(backToItems)}>
          <ArrowLeftIcon />
          <T>Back to items</T>
        </Button>
      </div>
    );

  return (
    <div className={compact ? "min-w-0 space-y-3" : "space-y-5"}>
      {!compact ? (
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
      ) : null}

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}

      {selectedWork && !loadFailed ? (
        <div className={compact ? "min-w-0 space-y-4" : "space-y-6"}>
          <div
            className={
              compact
                ? "grid min-w-0 justify-items-start gap-1"
                : "flex flex-wrap items-center justify-between gap-2"
            }
          >
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void leaveItem(backToItems)}
            >
              <ArrowLeftIcon />
              <T>Back to items</T>
            </Button>
            {compact ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void leaveItem(compact.onFullPage)}
              >
                <T>Open full page</T>
              </Button>
            ) : null}
            {selectedWork.work.source?.kind === "thread" ? (
              (() => {
                const threadId = selectedWork.work.source.threadId;
                return (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void leaveItem(() => openThread(threadId))}
                  >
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
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <h3 className="min-w-0 max-w-full break-words [overflow-wrap:anywhere] text-base font-semibold">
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
                ) : !closed &&
                  selectedWork.workers.some(
                    (worker) => worker.state === "pending" && !worker.resultInvalidated,
                  ) ? (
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
                    onClick={() =>
                      void leaveItem(() => openThread(selectedWork.work.accepted!.threadId))
                    }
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
                    onClick={() =>
                      void leaveItem(() => openThread(selectedWork.review!.proof.threadId))
                    }
                  >
                    <T>Open worker run</T>
                  </Button>
                  <Button
                    size="sm"
                    disabled={!writable || !commands.canAcceptWork || busy || queued}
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
                        setStatusDraft(null);
                        setReasonDraft(null);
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
            <CompactDisclosure compact={Boolean(compact)} title={gt`Update item`}>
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
                      setStatusDraft(null);
                      setReasonDraft(null);
                      await refresh();
                    });
                  }}
                >
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Review the result against the completion criteria before marking this item
                      done. A worker reply or stop request does not accept the work.
                    </T>
                  </p>
                  <div className={compact ? "grid gap-3" : "grid gap-3 sm:grid-cols-2"}>
                    <div className="space-y-1.5">
                      <Label>
                        <T>Status</T>
                      </Label>
                      <Select
                        value={status}
                        disabled={!canEdit || busy}
                        onValueChange={(v) => {
                          if (v && statuses.includes(v)) {
                            if (v !== status) updateCommand.current.invalidate();
                            setStatusDraft(v === selectedWork.work.status ? null : v);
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
                        disabled={!canEdit || busy}
                        placeholder={gt`Optional`}
                        value={reason}
                        onChange={(e) => {
                          updateCommand.current.invalidate();
                          setReasonDraft(
                            e.target.value === (selectedWork.work.waitingReason ?? "")
                              ? null
                              : e.target.value,
                          );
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
                      disabled={!canEdit || busy}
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
            </CompactDisclosure>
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
                    canWrite={writable && commands.canWrite}
                    canEdit={commands.canWrite}
                    text={workerDrafts.get(worker.threadId) ?? ""}
                    onOpen={() => void leaveItem(() => openThread(worker.threadId))}
                    onDraftChange={(text) =>
                      setWorkerDrafts((previous) => {
                        const next = new Map(previous);
                        if (text) next.set(worker.threadId, text);
                        else next.delete(worker.threadId);
                        return next;
                      })
                    }
                    onRefresh={refresh}
                  />
                ))}
              </div>
            ) : null}
            <BotActiveWorkers
              environmentId={environmentId}
              botId={bot.bot.id}
              workId={selectedWork.work.id}
              verified={writable}
              onOpenThread={(threadId) => void leaveItem(() => openThread(threadId))}
              {...(compact ? { initialWorkers: compact.workers } : {})}
            />
            <CompactDisclosure compact={Boolean(compact)} title={gt`Start a worker`}>
              <SettingsGroup className="p-4" divided={false}>
                <form
                  className="space-y-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (
                      acting.current ||
                      !writable ||
                      !commands.canWrite ||
                      !canLaunchModel ||
                      closed ||
                      queued
                    )
                      return;
                    void act(async () => {
                      const current = revision.current;
                      if (mode === "direct") {
                        const prompt = gt`Start this worker in the original project directory?`;
                        const confirmed = await (requestConfirmDialog(prompt, {
                          variant: "destructive",
                        }) ?? Promise.resolve(window.confirm(prompt)));
                        if (!confirmed) return;
                      }
                      if (current !== revision.current) return;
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
                      await leaveItem(() => openThread(result.threadId), true);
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
                          The selected provider or the bot's saved permission is unavailable. Choose
                          a compatible provider or update the bot's permissions before starting.
                        </T>
                      </p>
                    ) : null}
                    {retryModel && retryPermission !== bot.bot.runtimeMode ? (
                      <div className="space-y-2">
                        <p role="alert" className="text-xs text-destructive">
                          <T>
                            The bot's permission changed after the previous attempt. Check the
                            worker before starting a new request; the previous request may have
                            succeeded.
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
                      !writable ||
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
            </CompactDisclosure>
          </SettingsSection>
        </div>
      ) : selected ? (
        <div className="grid min-w-0 justify-items-start gap-1">
          <Button size="sm" variant="ghost" onClick={() => void leaveItem(backToItems)}>
            <ArrowLeftIcon />
            <T>Back to items</T>
          </Button>
          {compact ? (
            <Button size="sm" variant="outline" onClick={() => void leaveItem(compact.onFullPage)}>
              <T>Open full page</T>
            </Button>
          ) : null}
          {!error ? (
            <p className="text-sm text-muted-foreground">
              <T>Loading…</T>
            </p>
          ) : null}
        </div>
      ) : (
        <>
          {compact ? (
            <Button size="sm" variant="ghost" onClick={() => void leaveItem(backToItems)}>
              <ArrowLeftIcon />
              <T>Back to items</T>
            </Button>
          ) : items === null ? (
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
            <div className="space-y-4">
              {[
                {
                  label: gt`Waiting for you`,
                  items: items.filter((item) => item.status === "waiting-owner"),
                },
                {
                  label: gt`Open work`,
                  items: items.filter(
                    (item) => item.status === "open" || item.status === "waiting-external",
                  ),
                },
                {
                  label: gt`Closed`,
                  items: items.filter(
                    (item) => item.status === "done" || item.status === "cancelled",
                  ),
                },
              ]
                .filter((group) => group.items.length > 0)
                .map((group) => (
                  <details key={group.label} open={group.label !== gt`Closed`}>
                    <summary className="cursor-pointer py-2 text-sm font-medium">
                      {group.label}{" "}
                      <span className="text-muted-foreground">{group.items.length}</span>
                    </summary>
                    <SettingsGroup className="divide-y">
                      {group.items.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          disabled={busy}
                          className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors hover:bg-accent/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                          onClick={() => {
                            updateCommand.current.invalidate();
                            resetDispatch();
                            setStatusDraft(null);
                            setReasonDraft(null);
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
                  </details>
                ))}
            </div>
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
                  setStatusDraft(null);
                  setReasonDraft(null);
                  setComment("");
                  setSelected(item.id);
                  const createdDetail = await commands.getWork({ workId: item.id });
                  if (
                    createdDetail.work.botId !== bot.bot.id ||
                    createdDetail.work.id !== item.id
                  ) {
                    setDetail(null);
                    setVerified(false);
                    throw new Error(gt`Could not load item.`);
                  }
                  setDetail(createdDetail);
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
  canEdit,
  onRefresh,
  onDraftChange,
  onOpen,
  text,
}: {
  environmentId: EnvironmentId;
  detail: BotWorkDetail;
  worker: BotWorkDetail["workers"][number];
  canWrite: boolean;
  canEdit: boolean;
  onRefresh: () => Promise<void>;
  onDraftChange: (text: string) => void;
  onOpen: () => void;
  text: string;
}) {
  const commands = useBotCommands(environmentId);
  const gt = useGT();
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
          <div className="flex min-w-0 items-center gap-2">
            <Badge
              variant={
                worker.resultInvalidated
                  ? "warning"
                  : worker.state === "completed"
                    ? "success"
                    : worker.state === "failed" || worker.state === "stopped"
                      ? "error"
                      : "info"
              }
              size="sm"
            >
              {worker.resultInvalidated ? gt`Result authorization expired` : worker.state}
            </Badge>
            {shell?.title ? (
              <span className="truncate text-sm font-medium">{shell.title}</span>
            ) : null}
          </div>
          <Button size="sm" variant="outline" onClick={onOpen}>
            <T>Open worker</T>
          </Button>
        </div>
        {worker.result ? (
          <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-sm leading-relaxed">
            {worker.result}
          </p>
        ) : null}
        {worker.deliveryError && !worker.resultInvalidated ? (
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
          className="flex min-w-0 gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!canWrite || detail.work.status === "done" || detail.work.status === "cancelled")
              return;
            void act(async () => {
              await instructCommand.current.run(
                {
                  workId: detail.work.id,
                  threadId: worker.threadId,
                  text: text.trim(),
                },
                commands.instructWork,
              );
              onDraftChange("");
            });
          }}
        >
          <Input
            disabled={
              !canEdit ||
              busy ||
              detail.work.status === "done" ||
              detail.work.status === "cancelled"
            }
            aria-label={gt`Additional instruction`}
            placeholder={gt`Send follow-up instructions to this worker...`}
            value={text}
            onChange={(e) => {
              instructCommand.current.invalidate();
              onDraftChange(e.target.value);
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
