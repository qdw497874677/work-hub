import {
  type BotDetail,
  type BotWork,
  type BotWorkDetail,
  type BotWorkId,
  type BotWorkStatus,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { useProjects, useQuietThreadShell } from "../../state/entities";
import { resolvePullRequestState } from "../pullRequest/pullRequestPresentation";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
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
  const navigate = useNavigate();
  const projects = useProjects().filter((p) => p.environmentId === environmentId);
  const [items, setItems] = useState<readonly BotWork[] | null>(null);
  const [selected, setSelected] = useState<BotWorkId | null>(initialWorkId);
  const [detail, setDetail] = useState<BotWorkDetail | null>(null);
  const [creating, setCreating] = useState(false);
  const [projectId, setProjectId] = useState<ProjectId | null>(null);
  const [title, setTitle] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [status, setStatus] = useState<BotWorkStatus>("open");
  const [reason, setReason] = useState("");
  const [comment, setComment] = useState("");
  const [instruction, setInstruction] = useState("");
  const [mode, setMode] = useState<"worktree" | "direct">("worktree");
  const [baseRef, setBaseRef] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [initializedWork, setInitializedWork] = useState<BotWorkId | null>(null);
  const updateCommand = useRef(createRetryableItemCommand());
  const dispatchCommand = useRef(createRetryableItemCommand());
  const createCommand = useRef(createRetryableItemCommand());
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
    let active = true,
      sequence = 0;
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
  const grant = selectedWork && bot.grants.find((g) => g.projectId === selectedWork.work.projectId);
  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-xl font-semibold">
          <T>Items</T>
        </h2>
        <Button
          disabled={!commands.canWrite || busy}
          onClick={() => {
            updateCommand.current.invalidate();
            dispatchCommand.current.invalidate();
            setCreating(true);
            setSelected(null);
            setDetail(null);
          }}
        >
          <T>New item</T>
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {creating ? (
        <form
          className="max-w-xl space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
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
          <label className="block space-y-1 text-sm">
            <span>
              <T>Project</T>
            </span>
            <Select
              value={projectId}
              disabled={busy}
              onValueChange={(value) => {
                if (value !== projectId) createCommand.current.invalidate();
                setProjectId(value);
              }}
            >
              <SelectTrigger>
                <SelectValue placeholder={gt`Select a project`} />
              </SelectTrigger>
              <SelectPopup>
                {projects.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.title}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </label>
          <label className="block space-y-1 text-sm">
            <span>
              <T>Title</T>
            </span>
            <Input
              required
              disabled={busy}
              value={title}
              onChange={(e) => {
                createCommand.current.invalidate();
                setTitle(e.target.value);
              }}
            />
          </label>
          <label className="block space-y-1 text-sm">
            <span>
              <T>Completion criteria</T>
            </span>
            <Textarea
              required
              disabled={busy}
              value={acceptance}
              onChange={(e) => {
                createCommand.current.invalidate();
                setAcceptance(e.target.value);
              }}
            />
          </label>
          <div className="flex gap-2">
            <Button
              type="submit"
              disabled={
                !commands.canWrite || busy || !projectId || !title.trim() || !acceptance.trim()
              }
            >
              <T>Create item</T>
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                createCommand.current.invalidate();
                setCreating(false);
              }}
            >
              <T>Cancel</T>
            </Button>
          </div>
        </form>
      ) : selectedWork ? (
        <div className="space-y-6">
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              updateCommand.current.invalidate();
              dispatchCommand.current.invalidate();
              setSelected(null);
              setDetail(null);
            }}
          >
            <T>Back to items</T>
          </Button>
          <div>
            <h3 className="text-lg font-semibold">{selectedWork.work.title}</h3>
            <p className="text-sm text-muted-foreground">
              {projects.find((p) => p.id === selectedWork.work.projectId)?.title ??
                selectedWork.work.projectId}{" "}
              · <Status value={selectedWork.work.status} />
            </p>
            <p className="mt-3 whitespace-pre-wrap text-sm">{selectedWork.work.acceptance}</p>
            {selectedWork.work.waitingReason ? (
              <p className="mt-2 text-sm">
                <T>Waiting reason:</T> {selectedWork.work.waitingReason}
              </p>
            ) : null}
          </div>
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
            <p className="text-sm text-muted-foreground">
              <T>Source: group room</T> · {selectedWork.work.source.roomId}
            </p>
          ) : null}
          <section className="space-y-3 border-t border-border pt-5">
            <h4 className="font-medium">
              <T>Progress</T>
            </h4>
            {selectedWork.events.map((event) => (
              <div key={event.commandId} className="text-sm">
                <time className="text-xs text-muted-foreground">
                  {new Date(event.createdAt).toLocaleString()}
                </time>
                <p className="whitespace-pre-wrap">{event.text}</p>
              </div>
            ))}
            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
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
              <Select
                value={status}
                disabled={busy}
                onValueChange={(v) => {
                  if (v && statuses.includes(v)) {
                    if (v !== status) updateCommand.current.invalidate();
                    setStatus(v);
                  }
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {statuses.map((s) => (
                    <SelectItem key={s} value={s}>
                      <Status value={s} />
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Input
                disabled={busy}
                aria-label={gt`Waiting reason`}
                placeholder={gt`Waiting reason (optional)`}
                value={reason}
                onChange={(e) => {
                  updateCommand.current.invalidate();
                  setReason(e.target.value);
                }}
              />
              <Textarea
                disabled={busy}
                aria-label={gt`Comment`}
                placeholder={gt`Add a comment (optional)`}
                value={comment}
                onChange={(e) => {
                  updateCommand.current.invalidate();
                  setComment(e.target.value);
                }}
              />
              <Button type="submit" disabled={!commands.canWrite || busy}>
                <T>Update item</T>
              </Button>
            </form>
          </section>
          <section className="space-y-3 border-t border-border pt-5">
            <h4 className="font-medium">
              <T>Workers</T>
            </h4>
            {selectedWork.workers.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                <T>No workers yet.</T>
              </p>
            ) : (
              selectedWork.workers.map((worker) => (
                <WorkerRow
                  key={worker.threadId}
                  environmentId={environmentId}
                  detail={selectedWork}
                  worker={worker}
                  canWrite={commands.canWrite}
                  onRefresh={refresh}
                />
              ))
            )}
            <BotActiveWorkers
              environmentId={environmentId}
              botId={bot.bot.id}
              workId={selectedWork.work.id}
            />
            <form
              className="space-y-3 rounded-lg border border-border p-4"
              onSubmit={(e) => {
                e.preventDefault();
                if (acting.current) return;
                if (
                  mode === "direct" &&
                  !window.confirm(gt`Start this worker in the original project directory?`)
                )
                  return;
                void act(async () => {
                  const result = await dispatchCommand.current.run(
                    {
                      workId: selectedWork.work.id,
                      text: instruction.trim(),
                      mode,
                      ...(baseRef.trim() && mode === "worktree" ? { baseRef: baseRef.trim() } : {}),
                    },
                    commands.dispatchWork,
                  );
                  setInstruction("");
                  await refresh();
                  openThread(result.threadId);
                });
              }}
            >
              <h5 className="font-medium">
                <T>Start a worker</T>
              </h5>
              {!grant ? (
                <p className="text-sm text-muted-foreground">
                  <T>Grant this bot access to the project before starting work.</T>
                </p>
              ) : null}
              <Textarea
                required
                disabled={busy}
                aria-label={gt`Instructions`}
                value={instruction}
                onChange={(e) => {
                  dispatchCommand.current.invalidate();
                  setInstruction(e.target.value);
                }}
              />
              <Select
                value={mode}
                disabled={busy}
                onValueChange={(v) => {
                  if (v === "direct" || v === "worktree") {
                    if (v !== mode) dispatchCommand.current.invalidate();
                    setMode(v);
                  }
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="worktree">
                    <T>Worktree</T>
                  </SelectItem>
                  {grant?.mode === "direct" ? (
                    <SelectItem value="direct">
                      <T>Direct access</T>
                    </SelectItem>
                  ) : null}
                </SelectPopup>
              </Select>
              {mode === "worktree" ? (
                <Input
                  disabled={busy}
                  aria-label={gt`Base ref`}
                  placeholder={gt`Base ref (default: HEAD)`}
                  value={baseRef}
                  onChange={(e) => {
                    dispatchCommand.current.invalidate();
                    setBaseRef(e.target.value);
                  }}
                />
              ) : null}
              <Button
                type="submit"
                disabled={
                  !commands.canWrite ||
                  busy ||
                  bot.bot.paused ||
                  !grant ||
                  (mode === "direct" && grant.mode !== "direct") ||
                  !instruction.trim()
                }
              >
                <T>Start worker</T>
              </Button>
            </form>
          </section>
        </div>
      ) : (
        <div className="space-y-2">
          {items === null ? (
            <p className="text-sm text-muted-foreground">
              <T>Loading…</T>
            </p>
          ) : items.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border p-6 text-sm text-muted-foreground">
              <T>No items yet.</T>
            </p>
          ) : (
            items.map((item) => (
              <button
                key={item.id}
                type="button"
                disabled={busy}
                className="flex w-full items-center justify-between gap-3 rounded-lg border border-border p-4 text-left hover:bg-accent"
                onClick={() => {
                  updateCommand.current.invalidate();
                  dispatchCommand.current.invalidate();
                  setStatus(item.status);
                  setReason(item.waitingReason ?? "");
                  setComment("");
                  setSelected(item.id);
                }}
              >
                <span className="font-medium">{item.title}</span>
                <span className="text-sm text-muted-foreground">
                  <Status value={item.status} />
                </span>
              </button>
            ))
          )}
        </div>
      )}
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
    <article className="space-y-2 rounded-lg border border-border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm">{worker.state}</span>
        <div className="flex gap-2">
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
      </div>
      {worker.result ? <p className="whitespace-pre-wrap text-sm">{worker.result}</p> : null}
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
          disabled={busy}
          aria-label={gt`Additional instruction`}
          value={text}
          onChange={(e) => {
            instructCommand.current.invalidate();
            setText(e.target.value);
          }}
        />
        <Button type="submit" size="sm" disabled={!canWrite || busy || !text.trim()}>
          <T>Send</T>
        </Button>
      </form>
    </article>
  );
}
