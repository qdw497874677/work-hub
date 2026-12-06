import { useAtomValue } from "@effect/atom-react";
import {
  type BotDetail,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
  type ScheduledTaskId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";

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
  const projects = useProjects().filter((p) => p.environmentId === environmentId);
  const [creating, setCreating] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState(""),
    [prompt, setPrompt] = useState(""),
    [minutes, setMinutes] = useState("60");
  const [projectId, setProjectId] = useState<ProjectId | null>(null);
  const [target, setTarget] = useState<"home" | ThreadId>("home");
  const schedules =
    tasks.data?.tasks.filter((task) => task.botSchedule?.botId === detail.bot.id) ?? [];
  const settings = (taskId?: ScheduledTaskId) =>
    void navigate({
      to: "/settings/scheduled-tasks",
      search: { environmentId, ...(taskId ? { taskId } : {}) },
    });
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
            const everyMs = Number(minutes) * 60_000;
            if (!projectId || !Number.isSafeInteger(everyMs) || everyMs < 60_000) return;
            setBusy(true);
            setError(null);
            void upsert({
              environmentId,
              input: {
                title: title.trim(),
                prompt: prompt.trim(),
                enabled: true,
                schedule: { type: "interval", everyMs },
                projectId,
                threadId: target === "home" ? null : target,
                workspaceStrategy: { type: "root" },
                modelSelection: detail.bot.modelSelection,
                runtimeMode: detail.bot.runtimeMode,
                interactionMode: "default",
                creationSource: "web",
                botSchedule: {
                  botId: detail.bot.id,
                  target:
                    target === "home"
                      ? { type: "current_home" }
                      : { type: "thread", threadId: target },
                },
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
          <label className="block space-y-1 text-sm">
            <span>
              <T>Project</T>
            </span>
            <Select value={projectId} onValueChange={setProjectId}>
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
              <T>Send to</T>
            </span>
            <Select<"home" | ThreadId>
              value={target}
              onValueChange={(v) => {
                if (v) setTarget(v);
              }}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="home">
                  <T>Current Home chat</T>
                </SelectItem>
                {detail.chats.map((chat) => (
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
          <p className="text-xs text-muted-foreground">
            <T>For other schedules, edit the task in Settings after creating it.</T>
          </p>
          <div className="flex gap-2">
            <Button
              type="submit"
              disabled={
                !canWrite ||
                busy ||
                !projectId ||
                !title.trim() ||
                !prompt.trim() ||
                !Number.isSafeInteger(Number(minutes) * 60_000) ||
                Number(minutes) < 1
              }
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
          schedules.map((task) => (
            <article
              key={task.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-4"
            >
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
              <div className="flex gap-2">
                <Button size="sm" variant="outline" onClick={() => settings(task.id)}>
                  <T>Edit</T>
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
            </article>
          ))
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
