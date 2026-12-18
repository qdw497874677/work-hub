import { useAtomValue } from "@effect/atom-react";
import { requiresBotScheduleEditor } from "@t3tools/client-runtime/state/bots";
import type { BotDetail, EnvironmentId, ScheduledTask, ScheduledTaskId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { ScheduledTaskEditorDialog, ScheduledTaskRow } from "../settings/ScheduledTasksSettings";
import { SettingsScopeProvider } from "../settings/SettingsScopeContext";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { Button } from "../ui/button";

export function BotSchedules({
  environmentId,
  detail,
}: {
  environmentId: EnvironmentId;
  detail: BotDetail;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const tasks = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
    useMessages(),
  );
  const canWrite = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const [editor, setEditor] = useState<{ task: ScheduledTask | null } | null>(null);
  const schedules =
    tasks.data?.tasks.filter((task) => task.botSchedule?.botId === detail.bot.id) ?? [];
  const settings = (taskId: ScheduledTaskId) =>
    void navigate({
      to: "/settings/scheduled-tasks",
      search: {
        environmentId,
        taskId,
        project: undefined,
        machine: undefined,
        checkout: undefined,
      },
    });
  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-xl font-semibold">
          <T>Schedules</T>
        </h2>
        <Button disabled={!canWrite} onClick={() => setEditor({ task: null })}>
          <T>New schedule</T>
        </Button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-4">
        <div>
          <p className="text-sm font-medium">
            <T>Memory tidy</T>
          </p>
          <p className="text-xs text-muted-foreground">
            <T>Manage this bot's memory tidy schedule and model.</T>
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            void navigate({
              to: "/bots",
              search: {
                env: environmentId,
                section: "memory",
                bot: detail.bot.id,
                tab: "settings",
              },
            })
          }
        >
          <T>Memory strategy</T>
        </Button>
      </div>
      <SettingsSection title={gt`Schedules`} hideTitle>
        {tasks.error ? (
          <SettingsRow title={gt`Could not load schedules.`} description={tasks.error} />
        ) : !tasks.data ? (
          <SettingsRow title={gt`Loading…`} />
        ) : schedules.length === 0 ? (
          <SettingsRow title={gt`No schedules yet.`} />
        ) : (
          schedules.map((task) => {
            const target = task.botSchedule?.target;
            const missingTarget =
              target?.type === "thread" &&
              !detail.chats.some((chat) => chat.threadId === target.threadId);
            const result = task.botSchedule?.resultTarget;
            const missingResult =
              result != null && !detail.chats.some((chat) => chat.threadId === result.threadId);
            return (
              <ScheduledTaskRow
                key={task.id}
                environmentId={environmentId}
                task={task}
                allowEventEdit
                timeZone={tasks.data?.timeZone}
                onEdit={() => setEditor({ task })}
                extraActions={
                  requiresBotScheduleEditor(task) ? null : (
                    <Button size="sm" variant="outline" onClick={() => settings(task.id)}>
                      <T>Edit in Settings</T>
                    </Button>
                  )
                }
                extraStatus={
                  <>
                    {missingTarget ? (
                      <span className="text-destructive">
                        <T>
                          The conversation target is no longer available. Edit the task to choose
                          another.
                        </T>
                      </span>
                    ) : null}
                    {missingResult ? (
                      <span className="text-destructive">
                        <T>
                          The result destination is no longer available. Edit the task to choose
                          another.
                        </T>
                      </span>
                    ) : null}
                  </>
                }
              />
            );
          })
        )}
      </SettingsSection>
      {editor ? (
        <SettingsScopeProvider search={{}} onChange={() => {}}>
          <ScheduledTaskEditorDialog
            initialEnvironmentId={environmentId}
            task={editor.task}
            bot={detail}
            onClose={() => setEditor(null)}
          />
        </SettingsScopeProvider>
      ) : null}
    </section>
  );
}
