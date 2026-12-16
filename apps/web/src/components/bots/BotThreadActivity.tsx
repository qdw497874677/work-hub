import {
  AuthOrchestrationReadScope,
  type BotActiveWorker,
  type BotProfile,
  type BotWork,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  BotIcon,
  CalendarClockIcon,
  ChevronRightIcon,
  ListTodoIcon,
  SettingsIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { useQuietThreadProjection, useThreadShell } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { BotAvatarBadge } from "./BotProfileForm";
import { useBotCommands } from "./botCommands";
import { useBotEnvironmentIds } from "./useBotEnvironmentIds";
import { classifyBotThread } from "./botSidebar";
import { BotCoordinator } from "./BotCoordinator";

type Activity = {
  bots: readonly BotProfile[];
  work: readonly BotWork[];
  workers: readonly BotActiveWorker[];
};

export function BotThreadActivity({
  environmentId,
  threadId,
  projectId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  projectId: ProjectId;
}) {
  const enabled = useBotEnvironmentIds().includes(environmentId);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const shell = useThreadShell({ environmentId, threadId });
  if (!enabled || !canRead) return null;
  return (
    <>
      {shell && !shell.archivedAt && !classifyBotThread({ id: threadId, projectId }) ? (
        <BotCoordinator
          key={JSON.stringify([environmentId, threadId, projectId])}
          environmentId={environmentId}
          threadId={threadId}
          projectId={projectId}
        />
      ) : null}
      <BotThreadActivityContent
        key={`${environmentId}:${threadId}`}
        environmentId={environmentId}
        threadId={threadId}
        ordinary={!classifyBotThread({ id: threadId, projectId })}
      />
    </>
  );
}

function BotThreadActivityContent({
  environmentId,
  threadId,
  ordinary,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  ordinary: boolean;
}) {
  const commands = useBotCommands(environmentId);
  const navigate = useNavigate();
  const gt = useGT();
  const environment = useEnvironment(environmentId);
  const projection = useQuietThreadProjection({ environmentId, threadId })?.projection ?? null;
  const [activity, setActivity] = useState<Activity | null>(null);
  const [error, setError] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follow bot revisions while this authorized thread is visible
  useEffect(() => {
    let active = true;
    let running = false;
    let dirty = false;
    const load = () => {
      if (running) {
        dirty = true;
        return;
      }
      running = true;
      setActivity(null);
      void commands
        .threadBindings({ threadIds: [threadId] })
        .then(async (bindings) => {
          if (!active) return null;
          const ids = [
            ...new Set(
              bindings
                .filter((binding) => binding.threadId === threadId)
                .map((binding) => binding.botId),
            ),
          ];
          const results = await Promise.all(
            ids.map(async (botId) => {
              const detail = await commands.detail({ botId });
              if (!active) return null;
              const [work, workers] = await Promise.all([
                commands.listWork({ botId }),
                commands.activeWorkers({ botId }),
              ]);
              return { bot: detail.bot, work, workers };
            }),
          );
          if (!active) return null;
          const available = results.filter((result) => result !== null);
          return {
            bots: available.map((result) => result.bot),
            work: available.flatMap((result) => result.work),
            workers: available.flatMap((result) => result.workers),
          };
        })
        .then(
          (next) => {
            if (active && !dirty && next) {
              setActivity(next);
              setError(false);
            }
          },
          () => {
            if (active && !dirty) {
              setActivity(null);
              setError(true);
            }
          },
        )
        .then(() => {
          running = false;
          if (active && dirty) {
            dirty = false;
            load();
          }
        });
    };
    const unsubscribe = commands.watch(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [commands, threadId]);

  if (error && ordinary) return null;
  if (error)
    return (
      <p role="alert" className="px-4 py-3 text-xs text-destructive">
        <T>Could not load bot activity.</T>
      </p>
    );
  if (!activity || activity.bots.length === 0) return null;

  const pending = projection ? derivePendingThreadRequests(projection) : null;
  const waiting = activity.work.filter((work) => work.status === "waiting-owner");
  const ongoing = activity.work.filter(
    (work) => work.status === "open" || work.status === "waiting-external",
  );
  const botName = (id: string) => activity.bots.find((bot) => bot.id === id)?.displayName;
  const openItem = (work: BotWork) =>
    void navigate({
      to: "/bots",
      search: { env: environmentId, section: "items", bot: work.botId, work: work.id },
    });

  return (
    <div data-thread-details-block>
      <ThreadDetailsSection
        headingId="bot-activity-heading"
        title={gt`Work activity`}
        separated={false}
      >
        <div className="space-y-1 px-2.5 pb-1">
          {activity.bots.map((bot) => (
            <div key={bot.id} className="flex min-w-0 items-center gap-2 py-1">
              <BotAvatarBadge bot={bot} size="xs" />
              <div className="min-w-0">
                <p className="truncate text-xs font-medium">{bot.displayName}</p>
                <p className="truncate text-2xs text-muted-foreground">
                  {environment?.label ?? environmentId}
                </p>
              </div>
            </div>
          ))}
        </div>
      </ThreadDetailsSection>
      <ThreadDetailsSection headingId="bot-attention-heading" title={gt`Needs You`}>
        <div>
          {pending?.userInputs.flatMap((input) =>
            input.questions.map((question) => (
              <p
                key={`${input.requestId}:${question.id}`}
                className="px-2.5 py-1 text-xs break-words"
              >
                {question.question}
              </p>
            )),
          )}
          {pending?.approvals.map((approval) => (
            <p key={approval.requestId} className="px-2.5 py-1 text-xs break-words">
              {approval.detail || gt`Waiting for approval`}
            </p>
          ))}
          {waiting.map((work) => (
            <ThreadDetailsControl key={work.id} part="row" multiline onClick={() => openItem(work)}>
              <span className="min-w-0 flex-1 text-left">
                <span className="block truncate">{work.title}</span>
                {(work.queuedWorkers ?? 0) > 0 ? (
                  <span className="block truncate text-2xs text-muted-foreground">
                    {gt`Workers waiting to start: ${{ count: work.queuedWorkers ?? 0 }}`}
                  </span>
                ) : null}
                {work.waitingReason ? (
                  <span className="block truncate text-2xs text-muted-foreground">
                    {work.waitingReason}
                  </span>
                ) : null}
              </span>
              <ChevronRightIcon />
            </ThreadDetailsControl>
          ))}
          {!pending ? (
            <p className="px-2.5 py-1 text-xs text-muted-foreground">
              <T>Loading conversation requests…</T>
            </p>
          ) : !pending.userInputs.length && !pending.approvals.length && waiting.length === 0 ? (
            <p className="px-2.5 py-1 text-xs text-muted-foreground">
              <T>Nothing needs your attention.</T>
            </p>
          ) : null}
          <ThreadDetailsControl
            part="row"
            onClick={() =>
              void navigate({ to: "/bots", search: { env: environmentId, section: "attention" } })
            }
          >
            <span className="flex-1 text-left">
              <T>See all</T>
            </span>
            <ChevronRightIcon />
          </ThreadDetailsControl>
        </div>
      </ThreadDetailsSection>
      <ThreadDetailsSection headingId="bot-work-heading" title={gt`Open work and workers`}>
        <div>
          {ongoing.map((work) => (
            <ThreadDetailsControl key={work.id} part="row" multiline onClick={() => openItem(work)}>
              <span className="min-w-0 flex-1 text-left">
                <span className="block truncate">{work.title}</span>
                {(work.queuedWorkers ?? 0) > 0 ? (
                  <span className="block truncate text-2xs text-muted-foreground">
                    {gt`Workers waiting to start: ${{ count: work.queuedWorkers ?? 0 }}`}
                  </span>
                ) : null}
                {work.waitingReason ? (
                  <span className="block truncate text-2xs text-muted-foreground">
                    {work.waitingReason}
                  </span>
                ) : null}
              </span>
              <ChevronRightIcon />
            </ThreadDetailsControl>
          ))}
          {activity.workers.map((worker) => (
            <ThreadDetailsControl
              key={`${worker.workId}:${worker.threadId}`}
              part="row"
              multiline
              onClick={() =>
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: { environmentId, threadId: worker.threadId },
                })
              }
            >
              <span className="min-w-0 flex-1 text-left">
                <span className="block truncate">
                  {activity.work.find((work) => work.id === worker.workId)?.title ?? gt`Worker`}
                </span>
                <span className="block truncate text-2xs text-muted-foreground">
                  <T>Open worker</T>
                </span>
              </span>
              <ChevronRightIcon />
            </ThreadDetailsControl>
          ))}
          {ongoing.length === 0 && activity.workers.length === 0 ? (
            <p className="px-2.5 py-1 text-xs text-muted-foreground">
              <T>No open work or active workers.</T>
            </p>
          ) : null}
        </div>
      </ThreadDetailsSection>
      <ThreadDetailsSection headingId="bot-more-heading" title={gt`More`}>
        <div>
          {activity.bots.map((bot) => (
            <div key={bot.id}>
              {activity.bots.length > 1 ? (
                <p className="px-2.5 pt-2 text-2xs text-muted-foreground">{botName(bot.id)}</p>
              ) : null}
              <ThreadDetailsControl
                part="row"
                onClick={() =>
                  void navigate({
                    to: "/bots",
                    search: { env: environmentId, section: "home", bot: bot.id },
                  })
                }
              >
                <BotIcon />
                <span className="flex-1 text-left">
                  <T>Home</T>
                </span>
                <ChevronRightIcon />
              </ThreadDetailsControl>
              <ThreadDetailsControl
                part="row"
                onClick={() =>
                  void navigate({
                    to: "/bots",
                    search: { env: environmentId, section: "items", bot: bot.id },
                  })
                }
              >
                <ListTodoIcon />
                <span className="flex-1 text-left">
                  <T>Work items</T>
                </span>
                <ChevronRightIcon />
              </ThreadDetailsControl>
              <ThreadDetailsControl
                part="row"
                onClick={() =>
                  void navigate({
                    to: "/bots",
                    search: { env: environmentId, section: "schedules", bot: bot.id },
                  })
                }
              >
                <CalendarClockIcon />
                <span className="flex-1 text-left">
                  <T>Automations</T>
                </span>
                <ChevronRightIcon />
              </ThreadDetailsControl>
              <ThreadDetailsControl
                part="row"
                onClick={() =>
                  void navigate({
                    to: "/bots",
                    search: { env: environmentId, section: "settings", bot: bot.id },
                  })
                }
              >
                <SettingsIcon />
                <span className="flex-1 text-left">
                  <T>Settings</T>
                </span>
                <ChevronRightIcon />
              </ThreadDetailsControl>
            </div>
          ))}
          <ThreadDetailsControl
            part="row"
            onClick={() =>
              void navigate({ to: "/bots", search: { env: environmentId, section: "directory" } })
            }
          >
            <BotIcon />
            <span className="flex-1 text-left">
              <T>Bots</T>
            </span>
            <ChevronRightIcon />
          </ThreadDetailsControl>
        </div>
      </ThreadDetailsSection>
    </div>
  );
}
