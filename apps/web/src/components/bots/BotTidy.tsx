import {
  CommandId,
  type BotId,
  type BotTidyInput,
  type BotTidyItem,
  type BotTidyPlan,
  type BotTidySnapshot,
  type EnvironmentId,
  type ModelSelection,
} from "@t3tools/contracts";
import { pickModelSelection } from "@t3tools/shared/model";
import { T, useGT } from "gt-react";
import { useBlocker, useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { randomUUID } from "~/lib/utils";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getTextGenerationModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { isRuntimeModelDefaultAlias } from "../../providerModels";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useBotCommands } from "./botCommands";
import { useBotTidyLabels } from "./botTidyStatus";

type Tab = "pending" | "memory" | "history" | "settings" | "run";
const automaticForms = [
  "长期记住：<单行事实>",
  "将长期记忆「<原条目>」改为「<新条目>」",
  "不再适用：<原条目>",
  "Remember long-term: <fact>",
  'Change long-term memory "<old>" to "<new>"',
  "No longer applies: <old>",
];
type Draft = {
  revision: number;
  endpoints: BotTidySnapshot["endpoints"];
  mode: BotTidyPlan["mode"];
  source: "bot" | "agent" | "direct";
  selection: ModelSelection | null;
  endpoint: string;
  model: string;
  time: string;
  weekday: string;
};

function draftFor(snapshot: BotTidySnapshot): Draft {
  const plan = snapshot.plan;
  const agentPlan = plan && "selection" in plan ? plan : null;
  const directPlan = plan && !("selection" in plan) ? plan : null;
  return {
    revision: snapshot.revision,
    endpoints: snapshot.endpoints,
    mode: plan?.mode ?? "review",
    source: agentPlan?.kind ?? (directPlan || !snapshot.agentInstanceIds ? "direct" : "bot"),
    selection: agentPlan?.selection ?? null,
    endpoint: directPlan?.instanceId ?? "",
    model: directPlan?.model ?? "",
    time: plan?.time ?? "09:00",
    weekday: plan?.weekday == null ? "daily" : String(plan.weekday),
  };
}

function modelDescription(label: string | undefined, instanceId: string, model: string) {
  return [label && label !== instanceId ? label : null, instanceId, model]
    .filter(Boolean)
    .join(" · ");
}

export function BotTidyButton(props: {
  environmentId: EnvironmentId;
  botId: BotId;
  initialTab?: Tab | undefined;
  request?: string;
  hideButton?: boolean;
  onClose?: () => void;
  botName?: string;
  batchId?: string | undefined;
}) {
  return <BotTidyPanel key={JSON.stringify([props.environmentId, props.botId])} {...props} />;
}

export function BotMemoryWorkspace(props: {
  environmentId: EnvironmentId;
  botId: BotId;
  botName: string;
  initialTab?: Tab | undefined;
  onEdit?: (() => void) | undefined;
}) {
  return (
    <BotTidyPanel key={JSON.stringify([props.environmentId, props.botId])} {...props} embedded />
  );
}

function BotModelNotice({
  unsupported,
  run,
  canChooseAgent,
  busy,
  onChooseAgent,
}: {
  unsupported: boolean;
  run: boolean;
  canChooseAgent: boolean;
  busy: boolean;
  onChooseAgent: () => void;
}) {
  return (
    <div
      role={run ? "alert" : "status"}
      className={`space-y-2 ${run ? "text-destructive" : "text-muted-foreground"}`}
    >
      <p>
        {unsupported ? (
          <T>
            This bot’s model can’t tidy memory without tools. Choose another agent or a direct
            model.
          </T>
        ) : (
          <T>This bot's model is unavailable. Choose another agent or a direct model.</T>
        )}
      </p>
      {canChooseAgent ? (
        <Button size="sm" variant="outline" disabled={busy} onClick={onChooseAgent}>
          <T>Choose an agent</T>
        </Button>
      ) : null}
    </div>
  );
}

function BotTidyPanel({
  environmentId,
  botId,
  initialTab,
  request,
  hideButton = false,
  onClose,
  botName,
  embedded = false,
  onEdit,
  batchId,
}: {
  environmentId: EnvironmentId;
  botId: BotId;
  initialTab?: Tab | undefined;
  request?: string;
  hideButton?: boolean;
  onClose?: () => void;
  botName?: string | undefined;
  embedded?: boolean;
  onEdit?: (() => void) | undefined;
  batchId?: string | undefined;
}) {
  const commands = useBotCommands(environmentId);
  const gt = useGT();
  const sourceLabels = {
    bot: gt`Follow this bot`,
    agent: gt`Choose an agent`,
    direct: gt`Direct model`,
  };
  const labels = useBotTidyLabels();
  const navigate = useNavigate();
  const router = useRouter();
  const [open, setOpen] = useState(embedded);
  const [chosenTab, setTab] = useState<Tab | null>(embedded ? null : (initialTab ?? "pending"));
  const [snapshot, setSnapshot] = useState<BotTidySnapshot | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const requestedTab = (embedded ? initialTab : undefined) ?? chosenTab ?? "settings";
  const tab = batchId !== undefined && requestedTab === "run" ? "pending" : requestedTab;
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [sourceFor, setSourceFor] = useState<string | null>(null);
  const [history, setHistory] = useState<readonly BotTidyItem[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [reload, setReload] = useState(0);
  const [revisionUnknown, setRevisionUnknown] = useState(false);
  const settings = useEnvironmentSettings(environmentId);
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const sequence = useRef(0);
  const busyRef = useRef(false);
  const refreshAfterBusy = useRef(false);
  const readPaused = useRef(false);
  const dirtyRef = useRef(false);
  const draftVersion = useRef(0);
  const discardOnLoad = useRef<number | null>(null);
  const savedRevision = useRef<number | null>(null);
  const [handledRequest, setHandledRequest] = useState<string | undefined>(undefined);
  const runCommand = useRef<{ revision: number; id: ReturnType<typeof CommandId.make> } | null>(
    null,
  );
  const readTidy = useStableCallback(commands.tidy);
  const watch = useStableCallback(commands.watch);
  const hasDraft = dirty || Object.keys(edits).length > 0;
  useBlocker({
    shouldBlockFn: ({ next }) => {
      if (
        embedded &&
        next.routeId === "/_chat/bots" &&
        next.search.env === environmentId &&
        next.search.section === "memory" &&
        next.search.bot === botId &&
        !next.search.layer
      )
        return false;
      return hasDraft && !window.confirm(gt`Discard unsaved memory tidy changes?`);
    },
    enableBeforeUnload: () => hasDraft,
  });

  if (request && handledRequest !== request) {
    setHandledRequest(request);
    if (!open && !hasDraft && !busy && commands.canTidy && batchId === undefined) {
      setTab("run");
      setOpen(true);
    }
  }
  if (!commands.canTidy && snapshot !== null) {
    setSnapshot(null);
    setHistory([]);
    setSourceFor(null);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- load the server snapshot when the panel opens
  useEffect(() => {
    if (!open || !commands.canTidy) return;
    let active = true;
    let lastSequence = reload;
    const load = () => {
      if (readPaused.current) return;
      if (busyRef.current) {
        refreshAfterBusy.current = true;
        return;
      }
      const current = ++sequence.current;
      lastSequence = current;
      void readTidy({ action: "read", botId }).then(
        (next) => {
          if (!active || current !== sequence.current || current !== lastSequence) return;
          setSnapshot(next);
          if (savedRevision.current !== next.revision) setSaved(false);
          setTab((current) => current ?? (next.plan ? "memory" : "settings"));
          const discardDraft = discardOnLoad.current === draftVersion.current;
          if (!dirtyRef.current || discardDraft) {
            setDraft(draftFor(next));
            if (discardDraft) {
              dirtyRef.current = false;
              setDirty(false);
              setSaved(false);
            }
          }
          discardOnLoad.current = null;
          setRevisionUnknown(false);
          const pendingIds = new Set(
            next.pending
              .filter((item) => batchId === undefined || item.batchId === batchId)
              .map((item) => item.id),
          );
          setSelected((current) => current.filter((id) => pendingIds.has(id)));
          setEdits((current) =>
            Object.fromEntries(Object.entries(current).filter(([id]) => pendingIds.has(id))),
          );
          setHistory(next.history);
          setNextBefore(next.nextBefore);
          setError(null);
        },
        () => {
          if (active && current === sequence.current) {
            discardOnLoad.current = null;
            readPaused.current = true;
            setSnapshot(null);
            setHistory([]);
            setSourceFor(null);
            setNextBefore(null);
            setRevisionUnknown(true);
            setSaved(false);
            setError(gt`Could not load memory tidy.`);
          }
        },
      );
    };
    const unsubscribe = watch(load);
    return () => {
      active = false;
      sequence.current++;
      unsubscribe();
    };
  }, [open, botId, batchId, commands.canTidy, readTidy, watch, gt, reload]);

  function changeTab(next: Tab) {
    if (embedded) {
      if (next === tab) return;
      void navigate({
        to: "/bots",
        search: { env: environmentId, section: "memory", bot: botId, tab: next },
      });
    } else setTab(next);
  }

  async function send(input: BotTidyInput, options?: { append?: boolean; sourceId?: string }) {
    if (busyRef.current || !commands.canTidy) return;
    busyRef.current = true;
    const current = ++sequence.current;
    setBusy(true);
    setError(null);
    if (input.action === "configure") setSaved(false);
    try {
      const next = await commands.tidy(input);
      if (current !== sequence.current) return;
      if (input.action === "run") {
        runCommand.current = null;
        changeTab(next.plan?.mode === "auto" ? "history" : "pending");
      }
      setSnapshot(next);
      if (savedRevision.current !== next.revision) setSaved(false);
      if (!dirtyRef.current) setDraft(draftFor(next));
      const pendingIds = new Set(
        next.pending
          .filter((item) => batchId === undefined || item.batchId === batchId)
          .map((item) => item.id),
      );
      setSelected((current) => current.filter((id) => pendingIds.has(id)));
      setEdits((current) =>
        Object.fromEntries(Object.entries(current).filter(([id]) => pendingIds.has(id))),
      );
      if (options?.append)
        setHistory((current) => [
          ...current,
          ...next.history.filter((item) => !current.some((old) => old.id === item.id)),
        ]);
      else if (!options?.sourceId) setHistory(next.history);
      if (!options?.sourceId) setNextBefore(next.nextBefore);
      setSourceFor(options?.sourceId ?? null);
      if (input.action === "configure") {
        setDraft(draftFor(next));
        setDirty(false);
        dirtyRef.current = false;
        setRevisionUnknown(false);
        savedRevision.current = next.revision;
        setSaved(input.plan !== null);
      }
      if (input.action === "decide") {
        const ids = new Set(input.decisions.map((item) => item.id));
        setSelected((current) => current.filter((id) => !ids.has(id)));
        setEdits((current) =>
          Object.fromEntries(Object.entries(current).filter(([id]) => !ids.has(id))),
        );
      }
    } catch (cause) {
      if (current === sequence.current) {
        readPaused.current = true;
        refreshAfterBusy.current = false;
        setSnapshot(null);
        setHistory([]);
        setSourceFor(null);
        setNextBefore(null);
        setRevisionUnknown(true);
        setSaved(false);
        setError(cause instanceof Error ? cause.message : gt`Memory tidy failed.`);
      }
    }
    if (current === sequence.current) {
      busyRef.current = false;
      setBusy(false);
      if (refreshAfterBusy.current) {
        refreshAfterBusy.current = false;
        setReload((value) => value + 1);
      }
    }
  }
  function resetAndClose() {
    sequence.current++;
    busyRef.current = false;
    refreshAfterBusy.current = false;
    readPaused.current = false;
    dirtyRef.current = false;
    setBusy(false);
    setSnapshot(null);
    setHistory([]);
    setSourceFor(null);
    setError(null);
    setDirty(false);
    setSaved(false);
    setRevisionUnknown(false);
    discardOnLoad.current = null;
    setDraft(null);
    setEdits({});
    setSelected([]);
    setOpen(false);
    onClose?.();
  }
  function close(next: boolean) {
    if (!next && hasDraft && !window.confirm(gt`Discard unsaved memory tidy changes?`)) return;
    if (next) setOpen(true);
    else resetAndClose();
  }
  function changeDraft(update: Partial<Draft>) {
    if (busy) return;
    draftVersion.current++;
    setDraft((current) => (current ? { ...current, ...update } : current));
    dirtyRef.current = true;
    setDirty(true);
    setSaved(false);
  }
  const endpoint = draft?.endpoints.find((item) => item.instanceId === draft.endpoint);
  const selection = draft?.source === "bot" ? snapshot?.botModelSelection : draft?.selection;
  const savedAgentPlan = snapshot?.plan && "selection" in snapshot.plan ? snapshot.plan : null;
  const savedDirectPlan = snapshot?.plan && !("selection" in snapshot.plan) ? snapshot.plan : null;
  const botChanged = Boolean(
    savedAgentPlan?.kind === "bot" &&
    snapshot?.botModelSelection?.instanceId !== savedAgentPlan.selection.instanceId,
  );
  const savedSelection =
    savedAgentPlan?.kind === "bot" && !botChanged
      ? snapshot?.botModelSelection
      : savedAgentPlan?.selection;
  const modelOptions = getTextGenerationModelOptionsByInstance(
    settings,
    providers,
    selection?.instanceId,
    selection?.model,
  );
  const savedOptions =
    selection?.instanceId === savedSelection?.instanceId &&
    selection?.model === savedSelection?.model
      ? modelOptions
      : getTextGenerationModelOptionsByInstance(
          settings,
          providers,
          savedSelection?.instanceId,
          savedSelection?.model,
        );
  const agentEntries = entries.filter(
    (entry) =>
      snapshot?.agentInstanceIds?.includes(entry.instanceId) && entry.enabled && entry.isAvailable,
  );
  const selectableOptions = new Map(
    [...modelOptions].map(([id, options]) => {
      const entry = agentEntries.find((candidate) => candidate.instanceId === id);
      return [
        id,
        options.filter(
          (option) =>
            entry &&
            !option.isUnavailable &&
            !isRuntimeModelDefaultAlias(entry.driverKind, option.slug),
        ),
      ] as const;
    }),
  );
  const pickerEntries = agentEntries.filter(
    (entry) => (selectableOptions.get(entry.instanceId)?.length ?? 0) > 0,
  );
  const selectionUsable = (value: ModelSelection | null | undefined, options = modelOptions) => {
    const entry = agentEntries.find((candidate) => candidate.instanceId === value?.instanceId);
    return Boolean(
      value &&
      entry &&
      !isRuntimeModelDefaultAlias(entry.driverKind, value.model) &&
      options
        .get(value.instanceId)
        ?.some((model) => model.slug === value.model && !model.isUnavailable),
    );
  };
  const savedSelectionUsable = selectionUsable(savedSelection, savedOptions);
  const describeSelection = (value: ModelSelection) =>
    modelDescription(
      entries.find((entry) => entry.instanceId === value.instanceId)?.displayName,
      value.instanceId,
      value.model,
    );
  const savedDescription = savedAgentPlan
    ? describeSelection(savedSelection ?? savedAgentPlan.selection)
    : savedDirectPlan
      ? modelDescription(
          snapshot?.endpoints.find((item) => item.instanceId === savedDirectPlan.instanceId)
            ?.label ?? savedDirectPlan.kind,
          savedDirectPlan.instanceId,
          savedDirectPlan.model,
        )
      : "";
  const unsupportedBot = (value: ModelSelection | null | undefined) => {
    const entry = entries.find((candidate) => candidate.instanceId === value?.instanceId);
    return Boolean(
      value &&
      entry?.enabled &&
      entry.isAvailable &&
      (!snapshot?.agentInstanceIds?.includes(value.instanceId) ||
        entry.models.some(
          (model) => model.slug === value.model && model.supportsTextGeneration === false,
        )),
    );
  };
  const stale =
    revisionUnknown || Boolean(snapshot && draft && snapshot.revision !== draft.revision);
  const valid = Boolean(
    draft &&
    (draft.source === "direct" ? endpoint && draft.model.trim() : selectionUsable(selection)) &&
    /^([01]\d|2[0-3]):[0-5]\d$/.test(draft.time),
  );
  function save() {
    if (!snapshot || !draft || !valid || stale) return;
    const schedule = {
      mode: draft.mode,
      time: draft.time,
      weekday: draft.weekday === "daily" ? null : Number(draft.weekday),
    };
    const plan: BotTidyPlan | null =
      draft.source === "direct"
        ? endpoint
          ? {
              instanceId: endpoint.instanceId,
              kind: endpoint.kind,
              baseUrl: endpoint.baseUrl,
              model: draft.model.trim(),
              ...schedule,
            }
          : null
        : selection
          ? { kind: draft.source, selection, ...schedule }
          : null;
    if (!plan) return;
    void send({
      action: "configure",
      botId,
      expectedRevision: draft.revision,
      plan,
    });
  }
  const pending =
    snapshot?.pending.filter((item) => batchId === undefined || item.batchId === batchId) ?? [];
  const visibleIds = new Set(pending.map((item) => item.id));
  const visibleSelected = selected.filter((id) => visibleIds.has(id));
  const buttons: { id: Tab; label: string }[] = [
    { id: "memory", label: gt`Current memory` },
    {
      id: "pending",
      label: pending.length ? gt`To review (${{ count: pending.length }})` : gt`To review`,
    },
    { id: "history", label: gt`History` },
    { id: "settings", label: gt`Memory strategy` },
  ];
  const modes = { manual: labels.manual, review: labels.review, auto: labels.auto };
  const kinds = {
    add: gt`Add`,
    update: gt`Update`,
    merge: gt`Merge`,
    archive: gt`Archive`,
    forget: gt`Forget`,
    undo: gt`Undo`,
  };
  const statuses = {
    pending: gt`Pending`,
    applied: gt`Applied`,
    ignored: gt`Ignored`,
    kept: gt`Original kept`,
    stale: gt`Changed elsewhere`,
    skipped: gt`Skipped`,
    undone: gt`Undone`,
    uncertain: gt`Checking`,
    running: gt`Running`,
    complete: gt`Complete`,
    unchanged: gt`No changes`,
    failed: gt`Failed`,
    cancelled: gt`Cancelled`,
  };
  const weekdays = [
    gt`Sunday`,
    gt`Monday`,
    gt`Tuesday`,
    gt`Wednesday`,
    gt`Thursday`,
    gt`Friday`,
    gt`Saturday`,
  ];
  const formatTime = (time: string) => formatDateTimeTimestamp(time, settings.timestampFormat);
  const invalidEdits = visibleSelected.some((id) => id in edits && !edits[id]?.trim());
  const content = commands.canTidy ? (
    <div className={embedded ? "min-w-0" : "min-h-0 overflow-y-auto"}>
      {snapshot ? (
        <section
          className={
            embedded
              ? "mb-4 rounded-lg border bg-muted/40 p-4 text-sm"
              : "mx-4 mb-4 rounded-lg border bg-muted/40 p-4 text-sm sm:mx-6"
          }
          aria-label={snapshot.plan ? gt`Saved memory strategy` : gt`Memory strategy`}
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <h3 className="font-medium">
                {snapshot.plan ? <T>Saved memory strategy</T> : gt`Memory strategy`}
              </h3>
              <p className="text-muted-foreground">
                {!snapshot.plan
                  ? labels.off
                  : !snapshot.authorized
                    ? labels.expired
                    : snapshot.plan.mode !== "manual" && snapshot.nextAt === null
                      ? labels.paused
                      : modes[snapshot.plan.mode]}
              </p>
              {snapshot.plan ? (
                <p className="break-words text-xs text-muted-foreground">
                  {!snapshot.authorized ||
                  (snapshot.plan.mode !== "manual" && snapshot.nextAt === null) ? (
                    <>{modes[snapshot.plan.mode]} · </>
                  ) : null}
                  {snapshot.plan.mode !== "manual" ? (
                    <>
                      {snapshot.plan.weekday === null ? gt`Daily` : weekdays[snapshot.plan.weekday]}{" "}
                      · {snapshot.plan.time} · {snapshot.zone} ·{" "}
                    </>
                  ) : null}
                  {savedDescription}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  <T>Set up a strategy to organize this bot's memory.</T>
                </p>
              )}
              {snapshot.nextAt ? (
                <p className="text-xs text-muted-foreground">{gt`Next run: ${{ time: formatTime(snapshot.nextAt) }}`}</p>
              ) : snapshot.plan && snapshot.plan.mode !== "manual" ? (
                <p className="text-xs text-muted-foreground">
                  <T>No next run scheduled</T>
                </p>
              ) : null}
              {snapshot.latest ? (
                <p className="text-xs text-muted-foreground">
                  {gt`Latest run: ${{ status: statuses[snapshot.latest.status] }}`} ·{" "}
                  {formatTime(snapshot.latest.at)}{" "}
                  {snapshot.latest.more ? <T>More content remains to be processed.</T> : null}
                </p>
              ) : snapshot.plan ? (
                <p className="text-xs text-muted-foreground">
                  <T>No runs yet</T>
                </p>
              ) : null}
              {dirty && tab !== "settings" ? (
                <p className="text-xs text-muted-foreground">
                  <T>Unsaved changes</T>
                </p>
              ) : null}
            </div>
            {snapshot.plan && batchId === undefined ? (
              <Button
                size="sm"
                variant={tab === "run" ? "secondary" : "outline"}
                aria-pressed={tab === "run"}
                onClick={() => changeTab("run")}
              >
                {gt`Run now`}
              </Button>
            ) : null}
          </div>
        </section>
      ) : null}
      <nav
        className={
          embedded
            ? "flex flex-wrap gap-x-4 border-b"
            : "flex flex-wrap gap-x-4 border-b px-4 sm:px-6"
        }
        aria-label={gt`Memory strategy`}
      >
        {buttons.map((button) => (
          <button
            key={button.id}
            type="button"
            className={
              tab === button.id
                ? "border-b-2 border-primary py-2 text-sm font-medium text-primary focus-visible:outline-2 focus-visible:outline-ring"
                : "border-b-2 border-transparent py-2 text-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            }
            aria-current={tab === button.id ? "page" : undefined}
            onClick={() => changeTab(button.id)}
          >
            {button.label}
          </button>
        ))}
      </nav>
      <div
        className={
          embedded
            ? "min-w-0 space-y-4 pt-3 pb-5 text-sm break-words"
            : "min-w-0 space-y-4 px-4 pt-3 pb-5 text-sm break-words sm:px-6 sm:pb-6"
        }
      >
        {error ? (
          <div className="space-y-2">
            <p role="alert" className="text-destructive">
              {error}
            </p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                readPaused.current = false;
                setReload((current) => current + 1);
              }}
            >
              <T>Try again</T>
            </Button>
          </div>
        ) : null}
        {!snapshot || !draft ? (
          !error ? (
            <p role="status">
              <T>Loading…</T>
            </p>
          ) : null
        ) : (
          <>
            {snapshot.plan &&
            snapshot.plan.mode !== "manual" &&
            snapshot.authorized &&
            snapshot.nextAt === null ? (
              <p role="status" className="text-muted-foreground">
                <T>Schedule paused. Check the last run and save settings to resume.</T>
              </p>
            ) : null}
            {snapshot.memory.editable === null ? (
              <p role="status" className="text-muted-foreground">
                <T>
                  Use headings and simple bullets in MEMORY.md (up to 64 KiB) to enable tidying.
                </T>
              </p>
            ) : null}
            {tab === "settings" ? (
              <div className="space-y-4">
                {!snapshot.authorized && snapshot.plan ? (
                  <p role="alert" className="text-destructive">
                    <T>Permission is no longer valid. Review and save the settings again.</T>
                  </p>
                ) : null}
                {dirty || !snapshot.plan ? (
                  <p className="text-muted-foreground">
                    <T>Unsaved draft</T>
                  </p>
                ) : null}
                {stale ? (
                  <div className="space-y-2">
                    <p role="alert" className="text-xs text-warning-foreground">
                      <T>
                        Settings changed elsewhere. Your draft is preserved; reload it before
                        saving.
                      </T>
                    </p>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        discardOnLoad.current = draftVersion.current;
                        setReload((current) => current + 1);
                      }}
                    >
                      <T>Discard draft and reload</T>
                    </Button>
                  </div>
                ) : null}
                <label className="block space-y-1">
                  <span>
                    <T>Mode</T>
                  </span>
                  <Select
                    value={draft.mode}
                    disabled={busy}
                    onValueChange={(value) => {
                      if (value === "manual" || value === "review" || value === "auto")
                        changeDraft({ mode: value });
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>{modes[draft.mode]}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="manual">{modes.manual}</SelectItem>
                      <SelectItem value="review">{modes.review}</SelectItem>
                      <SelectItem value="auto">{modes.auto}</SelectItem>
                    </SelectPopup>
                  </Select>
                </label>
                <p className="text-muted-foreground">
                  {draft.mode === "manual" ? (
                    <T>
                      Only organize memory when you choose to run it. Review suggestions before
                      applying them.
                    </T>
                  ) : draft.mode === "review" ? (
                    <T>Organize on a schedule, then review suggestions before applying them.</T>
                  ) : (
                    <T>Organize on a schedule and apply eligible changes automatically.</T>
                  )}
                </p>
                {draft.mode !== "manual" ? (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="space-y-1">
                      <span>
                        <T>Frequency</T>
                      </span>
                      <Select
                        value={draft.weekday}
                        disabled={busy}
                        onValueChange={(value) => {
                          if (value) changeDraft({ weekday: value });
                        }}
                      >
                        <SelectTrigger>
                          <SelectValue>
                            {draft.weekday === "daily"
                              ? gt`Daily`
                              : weekdays[Number(draft.weekday)]}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="daily">
                            <T>Daily</T>
                          </SelectItem>
                          {weekdays.map((day, index) => (
                            <SelectItem key={day} value={String(index)}>
                              {day}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </label>
                    <label className="space-y-1">
                      <span>
                        <T>Time</T> · {snapshot.zone}
                      </span>
                      <Input
                        type="time"
                        disabled={busy}
                        value={draft.time}
                        onChange={(event) => changeDraft({ time: event.target.value })}
                      />
                    </label>
                  </div>
                ) : null}
                {draft.mode === "auto" ? (
                  <div className="space-y-2 text-muted-foreground">
                    <p>
                      <T>
                        New changes may be applied automatically. You can review and undo individual
                        changes in history. Existing suggestions are not approved by this setting.
                      </T>
                    </p>
                    <details className="rounded-md border p-3">
                      <summary className="cursor-pointer font-medium">
                        <T>Automatic message formats</T>
                      </summary>
                      <p className="mt-2">
                        <T>
                          Automatic changes require the entire message to match one of these exact
                          forms. Only exact duplicates are merged.
                        </T>
                      </p>
                      <ul className="mt-2 space-y-1 text-xs">
                        {automaticForms.map((form) => (
                          <li key={form}>
                            <code className="break-all">{form}</code>
                          </li>
                        ))}
                      </ul>
                    </details>
                  </div>
                ) : null}
                {snapshot.agentInstanceIds ? (
                  <label className="block space-y-1">
                    <span>
                      <T>Model</T>
                    </span>
                    <Select
                      value={draft.source}
                      disabled={busy}
                      onValueChange={(value) => {
                        if (value === "bot" || value === "agent" || value === "direct")
                          changeDraft({ source: value });
                      }}
                    >
                      <SelectTrigger>
                        <SelectValue>{sourceLabels[draft.source]}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value="bot">{sourceLabels.bot}</SelectItem>
                        <SelectItem value="agent">{sourceLabels.agent}</SelectItem>
                        <SelectItem value="direct">{sourceLabels.direct}</SelectItem>
                      </SelectPopup>
                    </Select>
                  </label>
                ) : null}
                {draft.source === "bot" ? (
                  <p className="break-all text-muted-foreground">
                    {selection ? describeSelection(selection) : gt`Choose a model`}
                  </p>
                ) : null}
                {draft.source === "bot" && unsupportedBot(selection) ? (
                  <BotModelNotice
                    unsupported
                    run={false}
                    canChooseAgent={pickerEntries.length > 0}
                    busy={busy}
                    onChooseAgent={() => changeDraft({ source: "agent" })}
                  />
                ) : draft.source === "bot" && botChanged ? (
                  <p role="alert" className="text-warning-foreground">
                    <T>The bot's provider changed. Review and save the settings again.</T>
                  </p>
                ) : draft.source === "bot" && !selectionUsable(selection) ? (
                  <BotModelNotice
                    unsupported={false}
                    run={false}
                    canChooseAgent={pickerEntries.length > 0}
                    busy={busy}
                    onChooseAgent={() => changeDraft({ source: "agent" })}
                  />
                ) : null}
                {draft.source === "agent" ? (
                  <div className="space-y-1">
                    {pickerEntries.length > 0 ? (
                      <ProviderModelPicker
                        environmentId={environmentId}
                        disabled={busy}
                        activeInstanceId={selection?.instanceId ?? pickerEntries[0]!.instanceId}
                        model={selection?.model ?? ""}
                        triggerLabel={selection?.model ?? gt`Choose a model`}
                        lockedProvider={null}
                        instanceEntries={pickerEntries}
                        modelOptionsByInstance={selectableOptions}
                        isComposerOwned={false}
                        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                        onInstanceModelChange={(instanceId, model) =>
                          changeDraft({
                            selection: pickModelSelection(draft.selection, instanceId, model),
                          })
                        }
                      />
                    ) : (
                      <p className="text-muted-foreground">
                        <T>No agents available.</T>
                      </p>
                    )}
                    {selection ? (
                      <p className="break-all text-xs text-muted-foreground">
                        {describeSelection(selection)}
                      </p>
                    ) : null}
                    {selection && pickerEntries.length > 0 && !selectionUsable(selection) ? (
                      <p role="status" className="text-muted-foreground">
                        <T>Choose an available model before saving.</T>
                      </p>
                    ) : null}
                  </div>
                ) : null}
                {draft.source === "direct" ? (
                  <>
                    <label className="block space-y-1">
                      <span>
                        <T>Direct model provider</T>
                      </span>
                      <Select
                        value={draft.endpoint}
                        disabled={busy}
                        onValueChange={(value) => changeDraft({ endpoint: value ?? "" })}
                      >
                        <SelectTrigger>
                          <SelectValue placeholder={gt`Choose a provider`}>
                            {endpoint ? `${endpoint.label} · ${endpoint.instanceId}` : undefined}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {draft.endpoints.map((item) => (
                            <SelectItem key={item.instanceId} value={item.instanceId}>
                              <span className="block max-w-[min(70vw,30rem)] break-all">
                                {item.label} · {item.instanceId} · {item.baseUrl}
                              </span>
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </label>
                    {draft.endpoints.length === 0 ? (
                      <div role="status" className="space-y-2 text-muted-foreground">
                        <p>
                          <T>
                            No direct model provider is available. Configure a text generator in
                            Providers first.
                          </T>
                        </p>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            void navigate({
                              to: "/settings/providers",
                              search: { environmentId },
                            }).then(() => {
                              if (
                                !embedded &&
                                router.state.location.pathname === "/settings/providers"
                              )
                                resetAndClose();
                            });
                          }}
                        >
                          <T>Open Providers</T>
                        </Button>
                      </div>
                    ) : null}
                    <label className="block space-y-1">
                      <span>
                        <T>Model name</T>
                      </span>
                      <Input
                        value={draft.model}
                        disabled={busy}
                        onChange={(event) => changeDraft({ model: event.target.value })}
                      />
                    </label>
                    {endpoint ? (
                      <p className="text-xs text-muted-foreground break-all">
                        {endpoint.label} · {endpoint.instanceId} · {endpoint.baseUrl}
                      </p>
                    ) : null}
                  </>
                ) : null}
                <div className="space-y-2 rounded-lg bg-muted/40 p-3 text-xs text-muted-foreground">
                  {" "}
                  <p className="text-muted-foreground">
                    {snapshot.plan ? (
                      <T>Draft changes do not affect the saved strategy until you save them.</T>
                    ) : (
                      <T>Nothing runs until you explicitly save these settings.</T>
                    )}{" "}
                    <T>
                      The first read after upgrade includes only verified messages you sent directly
                      to this bot in the previous 24 hours. Later runs continue from the last
                      successful position.
                    </T>
                  </p>
                  <p className="text-muted-foreground">
                    <T>
                      Each batch includes at most 20 private chats and 40,000 characters. Longer
                      messages and messages without verified provenance are excluded. Manual and
                      review modes accept natural language.
                    </T>
                  </p>
                  <p className="text-muted-foreground">
                    <T>
                      Only this bot's memory and your verified private text are used. Other bots,
                      shared memory, project notes, attachments and tool output are excluded. The
                      selected provider receives this material; model charges may apply.
                    </T>
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button disabled={busy || !valid || stale} onClick={save}>
                    {draft.mode === "auto" ? <T>Enable fully automatic</T> : <T>Save settings</T>}
                  </Button>
                  {snapshot.plan ? (
                    <Button
                      variant="outline"
                      disabled={busy || stale}
                      onClick={() => {
                        if (!stale && window.confirm(gt`Disable memory tidy?`))
                          void send({
                            action: "configure",
                            botId,
                            expectedRevision: draft.revision,
                            plan: null,
                          });
                      }}
                    >
                      <T>Disable</T>
                    </Button>
                  ) : null}
                </div>
                {saved ? (
                  <p role="status" className="text-muted-foreground">
                    <T>Saved</T>
                  </p>
                ) : null}
              </div>
            ) : null}
            {tab === "run" ? (
              <div className="space-y-3">
                <p>
                  <T>
                    Run with the saved settings below? This may incur model charges and does not
                    change the saved mode.
                  </T>
                </p>
                {snapshot.plan ? (
                  <>
                    <p className="break-all text-muted-foreground">
                      {modes[snapshot.plan.mode]} · {savedDescription}
                      {savedDirectPlan ? ` · ${savedDirectPlan.baseUrl}` : null}
                    </p>
                    {savedAgentPlan?.kind === "bot" &&
                    unsupportedBot(snapshot.botModelSelection) ? (
                      <BotModelNotice
                        unsupported
                        run
                        canChooseAgent={pickerEntries.length > 0}
                        busy={busy}
                        onChooseAgent={() => {
                          changeDraft({ source: "agent" });
                          changeTab("settings");
                        }}
                      />
                    ) : botChanged ? (
                      <p role="alert" className="text-destructive">
                        <T>The bot's provider changed. Review and save the settings again.</T>
                      </p>
                    ) : savedAgentPlan?.kind === "bot" && !savedSelectionUsable ? (
                      <BotModelNotice
                        unsupported={false}
                        run
                        canChooseAgent={pickerEntries.length > 0}
                        busy={busy}
                        onChooseAgent={() => {
                          changeDraft({ source: "agent" });
                          changeTab("settings");
                        }}
                      />
                    ) : savedAgentPlan && !savedSelectionUsable ? (
                      <p role="alert" className="text-destructive">
                        <T>Choose an available model before saving.</T>
                      </p>
                    ) : null}
                    <p className="text-muted-foreground">
                      <T>
                        The first read after upgrade includes only verified messages you sent
                        directly to this bot in the previous 24 hours, and this bot's saved memory.
                        Other sources are excluded.
                      </T>
                    </p>
                    {!snapshot.authorized ? (
                      <p role="alert" className="text-destructive">
                        <T>
                          Permission is no longer valid. Save the settings again before running.
                        </T>
                      </p>
                    ) : null}
                    <Button
                      disabled={
                        busy ||
                        !snapshot.authorized ||
                        botChanged ||
                        Boolean(savedAgentPlan && !savedSelectionUsable) ||
                        snapshot.latest?.status === "running" ||
                        snapshot.memory.editable === null
                      }
                      onClick={() => {
                        if (
                          !runCommand.current ||
                          runCommand.current.revision !== snapshot.revision
                        )
                          runCommand.current = {
                            revision: snapshot.revision,
                            id: CommandId.make(randomUUID()),
                          };
                        void send({
                          action: "run",
                          botId,
                          expectedRevision: snapshot.revision,
                          commandId: runCommand.current.id,
                        });
                      }}
                    >
                      <T>Confirm and run</T>
                    </Button>
                  </>
                ) : (
                  <div className="space-y-2">
                    <p>
                      <T>Save settings before running.</T>
                    </p>
                    <Button size="sm" variant="outline" onClick={() => changeTab("settings")}>
                      <T>Open settings</T>
                    </Button>
                  </div>
                )}
              </div>
            ) : null}
            {tab === "memory" ? (
              <div className="space-y-3">
                <p className="text-muted-foreground">
                  <T>
                    Only the first 20,000 characters are included in private chats. Content beyond
                    that is saved but not included.
                  </T>
                </p>
                {onEdit ? (
                  <Button size="sm" variant="outline" onClick={onEdit}>
                    <T>Edit memory file</T>
                  </Button>
                ) : null}
                <p className="text-muted-foreground">
                  <T>
                    Simple memory entries can be locked or forgotten below. Forgetting does not
                    erase history.
                  </T>
                </p>
                {!snapshot.memory.content.trim() ? (
                  <p className="text-muted-foreground">
                    <T>Nothing here yet.</T>
                  </p>
                ) : null}
                {(snapshot.memory.editable ?? []).map((text) => {
                  const locked = snapshot.locked.includes(text);
                  return (
                    <div
                      key={text}
                      className="flex flex-wrap items-center justify-between gap-2 border-t pt-2"
                    >
                      <span className="min-w-0 flex-1 break-words">{text}</span>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() =>
                          void send({
                            action: locked ? "unlock" : "lock",
                            botId,
                            text,
                            revision: snapshot.memory.revision,
                          })
                        }
                      >
                        {locked ? <T>Unlock</T> : <T>Lock</T>}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy || locked}
                        onClick={() => {
                          if (window.confirm(gt`Forget this entry? History is not erased.`))
                            void send({
                              action: "forget",
                              botId,
                              text,
                              revision: snapshot.memory.revision,
                            });
                        }}
                      >
                        <T>Forget</T>
                      </Button>
                    </div>
                  );
                })}
                {snapshot.memory.content.trim() && !snapshot.memory.editable?.length ? (
                  <div className="rounded-md bg-muted/40 p-3">
                    <p className="font-medium">
                      <T>View original memory</T>
                    </p>
                    <pre className="mt-3 max-h-64 overflow-auto font-sans text-xs whitespace-pre-wrap break-words">
                      {snapshot.memory.content}
                    </pre>
                  </div>
                ) : (
                  <details className="rounded-md bg-muted/40 p-3">
                    <summary className="cursor-pointer font-medium">
                      <T>View original memory</T>
                    </summary>
                    <pre className="mt-3 max-h-64 overflow-auto font-sans text-xs whitespace-pre-wrap break-words">
                      {snapshot.memory.content || gt`Empty`}
                    </pre>
                  </details>
                )}
              </div>
            ) : null}
            {tab === "pending" || tab === "history" ? (
              <div className="space-y-3">
                {tab === "pending" && visibleSelected.length > 0 ? (
                  <Button
                    size="sm"
                    disabled={busy || invalidEdits}
                    onClick={() =>
                      void send({
                        action: "decide",
                        botId,
                        decisions: visibleSelected.slice(0, 25).map((id) => ({
                          id,
                          decision: "apply" as const,
                          ...(id in edits ? { text: (edits[id] ?? "").trim() } : {}),
                        })),
                      })
                    }
                  >{gt`Apply selected: ${{ count: Math.min(visibleSelected.length, 25) }}`}</Button>
                ) : null}
                {invalidEdits ? (
                  <p role="alert" className="text-destructive">
                    <T>Edited suggestions cannot be empty.</T>
                  </p>
                ) : null}
                {(tab === "pending" ? pending : history).length === 0 ? (
                  <div className="space-y-2">
                    <p className="text-muted-foreground">
                      <T>Nothing here yet.</T>
                    </p>
                    {tab === "pending" && !snapshot.plan ? (
                      <Button size="sm" variant="outline" onClick={() => changeTab("settings")}>
                        <T>Set up memory tidy</T>
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {(tab === "pending" ? pending : history).map((item) => (
                  <div key={item.id} className="space-y-2 rounded-lg border p-3">
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{kinds[item.kind]}</span>
                      <span className="text-xs text-muted-foreground">
                        {statuses[item.status]} · {formatTime(item.createdAt)}
                      </span>
                    </div>
                    {tab === "history" && item.status === "skipped" ? (
                      <p className="text-xs text-muted-foreground">
                        <T>Locked entry or no explicit instruction.</T>
                      </p>
                    ) : null}
                    {item.before ? (
                      <p className="break-words text-muted-foreground">{gt`Before: ${{ text: item.before }}`}</p>
                    ) : null}
                    {item.after ? (
                      <p className="break-words">{gt`After: ${{ text: item.after }}`}</p>
                    ) : null}
                    {tab === "pending" && (item.kind === "add" || item.kind === "update") ? (
                      <label className="block space-y-1">
                        <span className="text-xs">
                          <T>Edit suggestion (optional)</T>
                        </span>
                        <Input
                          disabled={busy}
                          value={edits[item.id] ?? item.after ?? ""}
                          onChange={(event) =>
                            setEdits((current) => ({
                              ...current,
                              [item.id]: event.target.value,
                            }))
                          }
                        />
                      </label>
                    ) : null}
                    <div className="flex flex-wrap items-center gap-2">
                      {tab === "pending" ? (
                        <>
                          <label className="flex items-center gap-2">
                            <Checkbox
                              disabled={busy}
                              checked={selected.includes(item.id)}
                              onCheckedChange={(checked) =>
                                setSelected((current) =>
                                  checked
                                    ? [...current, item.id]
                                    : current.filter((id) => id !== item.id),
                                )
                              }
                            />
                            <T>Select</T>
                          </label>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() =>
                              void send({
                                action: "decide",
                                botId,
                                decisions: [{ id: item.id, decision: "ignore" }],
                              })
                            }
                          >
                            <T>Ignore</T>
                          </Button>
                          {item.before ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busy}
                              onClick={() =>
                                void send({
                                  action: "decide",
                                  botId,
                                  decisions: [{ id: item.id, decision: "keep" }],
                                })
                              }
                            >
                              <T>Keep original</T>
                            </Button>
                          ) : null}
                        </>
                      ) : item.status === "applied" &&
                        item.kind !== "forget" &&
                        item.kind !== "undo" ? (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            void send({
                              action: "decide",
                              botId,
                              decisions: [{ id: item.id, decision: "undo" }],
                            })
                          }
                        >
                          <T>Undo</T>
                        </Button>
                      ) : null}
                      {item.hasSource ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            void send(
                              { action: "read", botId, sourceId: item.id },
                              { sourceId: item.id },
                            )
                          }
                        >
                          <T>View source</T>
                        </Button>
                      ) : null}
                    </div>
                    {sourceFor === item.id ? (
                      <div className="rounded-md bg-muted p-2 text-xs whitespace-pre-wrap break-words">
                        {snapshot.source?.text ?? gt`Source is unavailable.`}
                      </div>
                    ) : null}
                  </div>
                ))}
                {tab === "history" && nextBefore !== null ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      void send({ action: "read", botId, before: nextBefore }, { append: true })
                    }
                  >
                    <T>Load more</T>
                  </Button>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  ) : (
    <p className="px-4 py-3 text-sm text-muted-foreground">
      <T>You do not have permission to manage memory tidy.</T>
    </p>
  );

  if (embedded) return <div className="min-w-0">{content}</div>;
  return (
    <>
      {!hideButton ? (
        <Button
          size="sm"
          variant="outline"
          disabled={!commands.canTidy}
          onClick={() => {
            setTab(initialTab ?? "pending");
            setOpen(true);
          }}
        >
          <T>Memory tidy</T>
        </Button>
      ) : null}
      <Dialog open={open} onOpenChange={close}>
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {botName ? gt`Memory tidy: ${{ name: botName }}` : <T>Memory tidy</T>}
            </DialogTitle>
            <DialogDescription>
              <T>Review suggestions and manage this bot's memory.</T>
            </DialogDescription>
          </DialogHeader>
          {content}
        </DialogPopup>
      </Dialog>
    </>
  );
}
