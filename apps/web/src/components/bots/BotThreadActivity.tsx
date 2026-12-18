import {
  AuthOrchestrationReadScope,
  type BotActiveWorker,
  type BotDetail,
  type BotWork,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  BookOpenIcon,
  BotIcon,
  CalendarClockIcon,
  ChevronRightIcon,
  ListTodoIcon,
  SettingsIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import {
  useQuietThreadProjection,
  useQuietThreadShell,
  useThreadShell,
} from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { BotAvatarBadge } from "./BotProfileForm";
import { useBotAttention, useBotCommands } from "./botCommands";
import { useBotEnvironmentIds } from "./useBotEnvironmentIds";
import { classifyBotThread } from "./botSidebar";
import { BotCoordinator } from "./BotCoordinator";
import { BotItems } from "./BotItems";
import { BotTidyButton } from "./BotTidy";

type Activity = {
  bots: readonly BotDetail[];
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
  const { attention, attentionError } = useBotAttention(
    activity?.bots.length ? environmentId : null,
  );
  const [error, setError] = useState(false);
  const [verified, setVerified] = useState(false);
  const [failureEpoch, setFailureEpoch] = useState(0);
  const [selection, setSelection] = useState<{
    botId: BotWork["botId"];
    workId: BotWork["id"];
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follow bot revisions while this authorized thread is visible
  useEffect(() => {
    let active = true;
    let running = false;
    let dirty = false;
    const load = () => {
      setVerified(false);
      if (running) {
        dirty = true;
        return;
      }
      running = true;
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
              return { bot: detail, work, workers };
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
              setSelection((previous) =>
                previous &&
                next.bots.some((bot) => bot.bot.id === previous.botId) &&
                next.work.some(
                  (work) => work.botId === previous.botId && work.id === previous.workId,
                )
                  ? previous
                  : null,
              );
              setError(false);
              setVerified(true);
            }
          },
          () => {
            if (active && !dirty) {
              setFailureEpoch((epoch) => epoch + 1);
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

  if (!activity || activity.bots.length === 0) {
    if (error && !ordinary)
      return (
        <p role="alert" className="px-4 py-3 text-xs text-destructive">
          <T>Could not load bot activity.</T>
        </p>
      );
    return null;
  }

  const pending = projection ? derivePendingThreadRequests(projection) : null;
  const reviewIds = new Set(
    (attention?.reviews ?? [])
      .filter((review) => activity.bots.some(({ bot }) => bot.id === review.botId))
      .map((review) => `${review.botId}:${review.workId}`),
  );
  const isReview = (work: BotWork) => reviewIds.has(`${work.botId}:${work.id}`);
  const waiting = activity.work.filter(
    (work) =>
      work.status === "waiting-owner" ||
      ((work.status === "open" || work.status === "waiting-external") && isReview(work)),
  );
  const ongoing = activity.work.filter(
    (work) => (work.status === "open" || work.status === "waiting-external") && !isReview(work),
  );
  const botName = (id: string) => activity.bots.find((bot) => bot.bot.id === id)?.bot.displayName;
  const openItem = (work: BotWork) => setSelection({ botId: work.botId, workId: work.id });
  const selectedBot = selection && activity.bots.find((bot) => bot.bot.id === selection.botId);
  const selectedItem =
    selection &&
    activity.work.find((work) => work.id === selection.workId && work.botId === selection.botId);

  if (selection && selectedBot && selectedItem) {
    return (
      <div data-thread-details-block className="min-w-0 px-3 py-2">
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            <T>Could not load bot activity.</T>
          </p>
        ) : null}
        <BotItems
          key={`${selection.botId}:${selection.workId}`}
          environmentId={environmentId}
          bot={selectedBot}
          initialWorkId={selection.workId}
          compact={{
            verified,
            unavailable: error,
            failureEpoch,
            workers: activity.workers,
            onBack: () => setSelection(null),
            onFullPage: () =>
              void navigate({
                to: "/bots",
                search: {
                  env: environmentId,
                  section: "items",
                  bot: selection.botId,
                  work: selection.workId,
                },
              }),
          }}
        />
      </div>
    );
  }

  if (error)
    return (
      <p role="alert" className="px-4 py-3 text-xs text-destructive">
        <T>Could not load bot activity.</T>
      </p>
    );

  return (
    <div data-thread-details-block>
      <ThreadDetailsSection
        headingId="bot-activity-heading"
        title={gt`Work activity`}
        separated={false}
      >
        <div className="space-y-1 px-2.5 pb-1">
          {activity.bots.map(({ bot }) => (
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
                {activity.bots.length > 1 ? (
                  <span className="block truncate text-2xs text-muted-foreground">
                    {botName(work.botId)}
                  </span>
                ) : null}
                {isReview(work) ? (
                  <span className="block text-2xs text-warning-foreground">
                    <T>Result ready for review</T>
                  </span>
                ) : null}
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
          ) : attentionError ? (
            <p role="alert" className="px-2.5 py-1 text-xs text-destructive">
              <T>Could not load bot activity.</T>
            </p>
          ) : !attention ? (
            <p className="px-2.5 py-1 text-xs text-muted-foreground">
              <T>Loading…</T>
            </p>
          ) : !pending.userInputs.length &&
            !pending.approvals.length &&
            waiting.length === 0 &&
            attention &&
            !attentionError ? (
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
                {activity.bots.length > 1 ? (
                  <span className="block truncate text-2xs text-muted-foreground">
                    {botName(work.botId)}
                  </span>
                ) : null}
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
            <ActiveWorkerLink
              key={`${worker.workId}:${worker.threadId}`}
              environmentId={environmentId}
              worker={worker}
              owner={
                activity.bots.length > 1
                  ? botName(activity.work.find((work) => work.id === worker.workId)?.botId ?? "")
                  : undefined
              }
            />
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
          {activity.bots.map(({ bot }) => (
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
              {!ordinary &&
              activity.bots
                .find((detail) => detail.bot.id === bot.id)
                ?.chats.some((chat) => chat.threadId === threadId) ? (
                <div className="px-2.5 py-1">
                  <BotTidyButton
                    environmentId={environmentId}
                    botId={bot.id}
                    botName={bot.displayName}
                    initialTab="run"
                  />
                </div>
              ) : null}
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
              {commands.canReadHome || commands.canTidy ? (
                <ThreadDetailsControl
                  part="row"
                  onClick={() =>
                    void navigate({
                      to: "/bots",
                      search: { env: environmentId, section: "memory", bot: bot.id },
                    })
                  }
                >
                  <BookOpenIcon />
                  <span className="flex-1 text-left">
                    <T context="bot's remembered information">Memory</T>
                  </span>
                  <ChevronRightIcon />
                </ThreadDetailsControl>
              ) : null}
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

function ActiveWorkerLink({
  environmentId,
  worker,
  owner,
}: {
  environmentId: EnvironmentId;
  worker: BotActiveWorker;
  owner: string | undefined;
}) {
  const shell = useQuietThreadShell({ environmentId, threadId: worker.threadId });
  const navigate = useNavigate();
  return (
    <ThreadDetailsControl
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
        <span className="block truncate">{shell?.title || <T>Worker</T>}</span>
        {owner ? (
          <span className="block truncate text-2xs text-muted-foreground">{owner}</span>
        ) : null}
        <span className="block text-2xs text-muted-foreground">
          {worker.runId ? (
            <T>Worker active or starting</T>
          ) : (
            <T>Starting; open the worker for details.</T>
          )}
        </span>
      </span>
      <ChevronRightIcon />
    </ThreadDetailsControl>
  );
}
