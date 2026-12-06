import { useAtomValue } from "@effect/atom-react";
import {
  type BotDetail,
  type EnvironmentId,
  type ThreadId,
  type ScheduledTask,
  type ScheduledTaskId,
  type ScheduledTaskUpsertSchedule,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

type ChatTarget = "home" | ThreadId;
type ResultTarget = "none" | ThreadId;
type ScheduleKind = "interval" | "fixed_time" | "once" | "webhook";

function ChatTargets({
  chats,
  target,
  onTargetChange,
  resultTarget,
  onResultTargetChange,
}: {
  chats: BotDetail["chats"];
  target: ChatTarget;
  onTargetChange: (value: ChatTarget) => void;
  resultTarget: ResultTarget;
  onResultTargetChange: (value: ResultTarget) => void;
}) {
  const gt = useGT();
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="block space-y-1 text-sm">
        <span>
          <T>Send to</T>
        </span>
        <Select<ChatTarget>
          value={target}
          onValueChange={(value) => {
            if (value) onTargetChange(value);
          }}
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="home">
              <T>Current Home chat</T>
            </SelectItem>
            {chats.map((chat) => (
              <SelectItem key={chat.threadId} value={chat.threadId}>
                {chat.kind === "home" ? gt`Home chat` : gt`Chat`} ·{" "}
                {new Date(chat.createdAt).toLocaleString()}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </label>
      <label className="block space-y-1 text-sm">
        <span>
          <T>Send result to</T>
        </span>
        <Select<ResultTarget>
          value={resultTarget}
          onValueChange={(value) => {
            if (value) onResultTargetChange(value);
          }}
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="none">
              <T>No result destination</T>
            </SelectItem>
            {chats.map((chat) => (
              <SelectItem key={chat.threadId} value={chat.threadId}>
                {chat.kind === "home" ? gt`Home chat` : gt`Chat`} ·{" "}
                {new Date(chat.createdAt).toLocaleString()}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </label>
    </div>
  );
}

export function BotSchedules({
  environmentId,
  detail,
}: {
  environmentId: EnvironmentId;
  detail: BotDetail;
}) {
  const gt = useGT(),
    navigate = useNavigate();
  const tasks = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
    useMessages(),
  );
  const canWrite = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const canToggle = useAtomValue(
    serverEnvironment.setScheduledTaskEnabled.permissionAtom(environmentId),
  );
  const upsert = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    label: "bot schedule create",
  });
  const toggle = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "bot schedule toggle",
  });
  const [creating, setCreating] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState(""),
    [prompt, setPrompt] = useState("");
  const [minutes, setMinutes] = useState("60"),
    [timeOfDay, setTimeOfDay] = useState("09:00");
  const [runAt, setRunAt] = useState(""),
    [weekdays, setWeekdays] = useState(["1", "2", "3", "4", "5"]);
  const [kind, setKind] = useState<ScheduleKind>("interval");
  const [target, setTarget] = useState<ChatTarget>("home");
  const [resultTarget, setResultTarget] = useState<ResultTarget>("none");
  const [editing, setEditing] = useState<ScheduledTaskId | null>(null);
  const [editTarget, setEditTarget] = useState<ChatTarget>("home");
  const [editResultTarget, setEditResultTarget] = useState<ResultTarget>("none");
  const schedules =
    tasks.data?.tasks.filter((task) => task.botSchedule?.botId === detail.bot.id) ?? [];
  const settings = (taskId?: ScheduledTaskId) =>
    void navigate({
      to: "/settings/scheduled-tasks",
      search: { environmentId, ...(taskId ? { taskId } : {}) },
    });
  const everyMs = Number(minutes) * 60_000;
  const onceTime = new Date(runAt).getTime();
  const scheduleValid =
    kind === "interval"
      ? Number.isSafeInteger(everyMs) && everyMs >= 60_000
      : kind === "fixed_time"
        ? /^([01]\d|2[0-3]):[0-5]\d$/.test(timeOfDay) && weekdays.length > 0
        : kind === "once"
          ? Number.isFinite(onceTime)
          : true;
  const binding = (destination: ChatTarget, result: ResultTarget) => ({
    botId: detail.bot.id,
    target:
      destination === "home"
        ? { type: "current_home" as const }
        : { type: "thread" as const, threadId: destination },
    resultTarget: result === "none" ? null : { type: "thread" as const, threadId: result },
  });
  const repair = (task: ScheduledTask) => {
    setBusy(true);
    setError(null);
    void upsert({
      environmentId,
      input: {
        id: task.id,
        requireExisting: true,
        title: task.title,
        prompt: task.prompt,
        enabled: task.enabled,
        schedule: task.schedule,
        projectId: task.projectId,
        workspaceStrategy: task.workspaceStrategy,
        modelSelection: task.modelSelection,
        runtimeMode: task.runtimeMode,
        interactionMode: task.interactionMode,
        botSchedule: binding(editTarget, editResultTarget),
      },
    }).then((result) => {
      setBusy(false);
      if (result._tag === "Failure") setError(gt`Could not update schedule targets.`);
      else setEditing(null);
    });
  };
  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-xl font-semibold">
          <T>Schedules</T>
        </h2>
        <Button disabled={!canWrite} onClick={() => setCreating(true)}>
          <T>New schedule</T>
        </Button>
      </div>
      {tasks.error ? (
        <p role="alert" className="text-sm text-destructive">
          <T>Could not load schedules.</T>
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {creating ? (
        <form
          className="max-w-xl space-y-3 rounded-lg border border-border p-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!scheduleValid || busy || !canWrite || !title.trim() || !prompt.trim()) return;
            if (kind === "once" && onceTime <= Date.now()) {
              setError(gt`Choose a future date and time.`);
              return;
            }
            const schedule: ScheduledTaskUpsertSchedule =
              kind === "interval"
                ? { type: "interval", everyMs }
                : kind === "fixed_time"
                  ? { type: "fixed_time", timeOfDay, weekdays: weekdays.map(Number) }
                  : kind === "once"
                    ? { type: "once", runAt: new Date(onceTime).toISOString() }
                    : { type: "webhook" };
            setBusy(true);
            setError(null);
            void upsert({
              environmentId,
              input: {
                title: title.trim(),
                prompt: prompt.trim(),
                enabled: true,
                schedule,
                projectId: detail.homeProjectId,
                threadId: null,
                workspaceStrategy: { type: "root" },
                modelSelection: detail.bot.modelSelection,
                runtimeMode: detail.bot.runtimeMode,
                interactionMode: "default",
                creationSource: "web",
                botSchedule: binding(target, resultTarget),
              },
            }).then((result) => {
              setBusy(false);
              if (result._tag === "Failure") {
                setError(gt`Could not create schedule.`);
                return;
              }
              setCreating(false);
              setTitle("");
              setPrompt("");
            });
          }}
        >
          <label className="block space-y-1 text-sm">
            <span>
              <T>Title</T>
            </span>
            <Input required value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label className="block space-y-1 text-sm">
            <span>
              <T>Prompt</T>
            </span>
            <Textarea required value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          </label>
          <ChatTargets
            chats={detail.chats}
            target={target}
            onTargetChange={setTarget}
            resultTarget={resultTarget}
            onResultTargetChange={setResultTarget}
          />
          <label className="block space-y-1 text-sm">
            <span>
              <T>Schedule</T>
            </span>
            <Select<ScheduleKind>
              value={kind}
              onValueChange={(value) => {
                if (value) setKind(value);
              }}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="interval">
                  <T>Interval</T>
                </SelectItem>
                <SelectItem value="fixed_time">
                  <T>Fixed time</T>
                </SelectItem>
                <SelectItem value="once">
                  <T>Once</T>
                </SelectItem>
                <SelectItem value="webhook">
                  <T>On webhook</T>
                </SelectItem>
              </SelectPopup>
            </Select>
          </label>
          {kind === "interval" ? (
            <label className="block space-y-1 text-sm">
              <span>
                <T>Repeat every (minutes)</T>
              </span>
              <Input
                type="number"
                min="1"
                step="1"
                required
                value={minutes}
                onChange={(e) => setMinutes(e.target.value)}
              />
            </label>
          ) : kind === "once" ? (
            <div className="space-y-1">
              <label className="block space-y-1 text-sm">
                <span>
                  <T>Run on</T>
                </span>
                <Input
                  type="datetime-local"
                  nativeInput
                  required
                  value={runAt}
                  onChange={(e) => setRunAt(e.target.value)}
                />
              </label>
              <p className="text-xs text-muted-foreground">
                <T>Uses your device's local time.</T>
              </p>
            </div>
          ) : kind === "fixed_time" ? (
            <div className="space-y-2">
              <label className="block space-y-1 text-sm">
                <span>
                  <T>Run at</T>
                </span>
                <Input
                  type="time"
                  nativeInput
                  required
                  value={timeOfDay}
                  onChange={(e) => setTimeOfDay(e.target.value)}
                />
              </label>
              {tasks.data?.timeZone ? (
                <p className="text-xs text-muted-foreground">{gt`Server time zone: ${{ timeZone: tasks.data.timeZone }}`}</p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  <T>Uses the server's local time.</T>
                </p>
              )}
              <ToggleGroup
                multiple
                variant="outline"
                size="sm"
                aria-label={gt`Days to run`}
                value={weekdays}
                onValueChange={setWeekdays}
              >
                <Toggle value="1">
                  <T>Mon</T>
                </Toggle>
                <Toggle value="2">
                  <T>Tue</T>
                </Toggle>
                <Toggle value="3">
                  <T>Wed</T>
                </Toggle>
                <Toggle value="4">
                  <T>Thu</T>
                </Toggle>
                <Toggle value="5">
                  <T>Fri</T>
                </Toggle>
                <Toggle value="6">
                  <T>Sat</T>
                </Toggle>
                <Toggle value="0">
                  <T>Sun</T>
                </Toggle>
              </ToggleGroup>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              <T>
                After creating this schedule, open it in Settings to manage its webhook URL and
                security.
              </T>
            </p>
          )}
          <div className="flex gap-2">
            <Button
              type="submit"
              disabled={!canWrite || busy || !title.trim() || !prompt.trim() || !scheduleValid}
            >
              <T>Create schedule</T>
            </Button>
            <Button type="button" variant="outline" onClick={() => setCreating(false)}>
              <T>Cancel</T>
            </Button>
          </div>
        </form>
      ) : null}
      {tasks.data ? (
        schedules.length ? (
          schedules.map((task) => {
            const savedTarget = task.botSchedule?.target;
            const missingTarget =
              savedTarget?.type === "thread" &&
              !detail.chats.some((chat) => chat.threadId === savedTarget.threadId);
            const missingResult =
              task.botSchedule?.resultTarget != null &&
              !detail.chats.some(
                (chat) => chat.threadId === task.botSchedule?.resultTarget?.threadId,
              );
            return (
              <article key={task.id} className="space-y-3 rounded-lg border border-border p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="font-medium">{task.title}</h3>
                    <p className="text-sm text-muted-foreground">
                      {task.enabled ? <T>Enabled</T> : <T>Paused</T>}
                      {task.enabled && task.nextRunAt ? (
                        <>
                          {" "}
                          · <T>Next:</T> {new Date(task.nextRunAt).toLocaleString()}
                        </>
                      ) : null}
                      {task.blockedByPolicy ? <> · {task.blockedByPolicy}</> : null}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" onClick={() => settings(task.id)}>
                      <T>Edit in Settings</T>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!canWrite || busy}
                      onClick={() => {
                        const existing = task.botSchedule;
                        setEditTarget(
                          existing?.target.type === "thread" && !missingTarget
                            ? existing.target.threadId
                            : "home",
                        );
                        setEditResultTarget(
                          existing?.resultTarget && !missingResult
                            ? existing.resultTarget.threadId
                            : "none",
                        );
                        setEditing(task.id);
                        setError(null);
                      }}
                    >
                      <T>Edit targets</T>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!canToggle || busy}
                      onClick={() => {
                        setBusy(true);
                        setError(null);
                        void toggle({
                          environmentId,
                          input: { id: task.id, enabled: !task.enabled },
                        }).then((result) => {
                          setBusy(false);
                          if (result._tag === "Failure") setError(gt`Could not update schedule.`);
                        });
                      }}
                    >
                      {task.enabled ? <T>Pause</T> : <T>Enable</T>}
                    </Button>
                  </div>
                </div>
                {missingTarget ? (
                  <p className="text-sm text-destructive">
                    <T>
                      The conversation target is no longer available. Edit targets to choose
                      another.
                    </T>
                  </p>
                ) : null}
                {missingResult ? (
                  <p className="text-sm text-destructive">
                    <T>
                      The result destination is no longer available. Edit targets to choose another.
                    </T>
                  </p>
                ) : null}
                {task.lastRunError ? (
                  <p className="text-sm text-destructive">{task.lastRunError}</p>
                ) : null}
                {editing === task.id ? (
                  <div className="space-y-3 border-t border-border pt-3">
                    <ChatTargets
                      chats={detail.chats}
                      target={editTarget}
                      onTargetChange={setEditTarget}
                      resultTarget={editResultTarget}
                      onResultTargetChange={setEditResultTarget}
                    />
                    <div className="flex gap-2">
                      <Button size="sm" disabled={!canWrite || busy} onClick={() => repair(task)}>
                        <T>Save targets</T>
                      </Button>
                      <Button size="sm" variant="outline" onClick={() => setEditing(null)}>
                        <T>Cancel</T>
                      </Button>
                    </div>
                  </div>
                ) : null}
              </article>
            );
          })
        ) : (
          <p className="rounded-lg border border-dashed border-border p-6 text-sm text-muted-foreground">
            <T>No schedules yet.</T>
          </p>
        )
      ) : (
        <p className="text-sm text-muted-foreground">
          <T>Loading…</T>
        </p>
      )}
    </section>
  );
}
