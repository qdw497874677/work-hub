import {
  type BotAttentionSnapshot,
  type BotId,
  type BotPostId,
  type BotProfile,
  type BotRoomId,
  type BotWorkId,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { CheckCircle2Icon, RefreshCwIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useQuietThreadShells } from "../../state/entities";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { SettingsGroup } from "../settings/SettingsGroup";
import { SettingsSection } from "../settings/settingsLayout";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useBotCommands } from "./botCommands";
import { BotRequestCard } from "./BotRequestCard";
import { BotOfferReview, BotScheduleReviews } from "./BotOfferReview";
import { BotTidyButton } from "./BotTidy";
import { groupAttentionRequests } from "./botAttentionRequests";
import { loadBotRequestBindings } from "./botRequestBindings";

export function BotAttention({
  environmentId,
  filter,
  bots,
  attention,
  attentionError,
  onRefresh,
  onItem,
  onRoom,
  hasRemotePending = false,
}: {
  environmentId: EnvironmentId;
  filter: string;
  bots: readonly BotProfile[];
  attention: BotAttentionSnapshot | null;
  attentionError: boolean;
  onRefresh: () => void;
  onItem: (botId: BotId, workId: BotWorkId) => void;
  onRoom: (roomId: BotRoomId, rootId: BotPostId) => void;
  hasRemotePending?: boolean;
}) {
  const commands = useBotCommands(environmentId);
  const gt = useGT();
  const { timestampFormat } = useEnvironmentSettings(environmentId);
  const navigate = useNavigate();
  const [reloadKey, setReloadKey] = useState(0);
  const [hiddenInspection, setHiddenInspection] = useState<{
    botId: BotId;
    evidence: string;
    title: string;
  } | null>(null);
  const [inspectionError, setInspectionError] = useState<string | null>(null);
  const [inspectionBusy, setInspectionBusy] = useState(false);
  const shells = useQuietThreadShells();
  const pendingIds = shells
    .filter(
      (shell) =>
        shell.environmentId === environmentId &&
        (shell.hasPendingApprovals || shell.hasPendingUserInput),
    )
    .map((shell) => shell.id);
  const pendingKey = JSON.stringify([...new Set(pendingIds)].sort());
  const [bindings, setBindings] = useState<{
    environmentId: EnvironmentId;
    key: string;
    rows: readonly { botId: BotId; threadId: ThreadId }[];
  } | null>(null);
  const [bindingError, setBindingError] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- join native pending shells to their authorized bot bindings and refresh on bot revisions
  useEffect(() => {
    let active = true;
    let sequence = reloadKey;
    const ids = JSON.parse(pendingKey) as ThreadId[];
    const load = () => {
      sequence = sequence + 1;
      const current = sequence;
      void (async () => {
        const rows = await loadBotRequestBindings(ids, commands.threadBindings);
        if (active && current === sequence) {
          setBindings({ environmentId, key: pendingKey, rows });
          setBindingError(null);
        }
      })().catch(() => {
        if (active && current === sequence) {
          setBindings(null);
          setBindingError(gt`Could not load conversation requests.`);
        }
      });
    };
    const unsubscribe = commands.watch(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [commands, environmentId, gt, pendingKey, reloadKey]);

  const visibleItems =
    attention?.waitingItems.filter((item) => filter === "all" || item.botId === filter) ?? [];
  const held =
    attention?.pausedRoots.filter(
      (root) =>
        filter === "all" ||
        attention.rootParticipants.some(
          (participant) => participant.rootId === root.id && participant.botId === filter,
        ),
    ) ?? [];
  const name = (id: string | null) =>
    id === null ? gt`Conversation` : (bots.find((bot) => bot.id === id)?.displayName ?? id);
  const failures =
    attention?.failures.filter((failure) => filter === "all" || failure.botId === filter) ?? [];
  const offers = (attention?.offers ?? []).filter(
    (offer) => filter === "all" || ("botId" in offer && offer.botId === filter),
  );
  const reviews = (attention?.reviews ?? []).filter(
    (review) => filter === "all" || review.botId === filter,
  );
  const scheduleReviews = (attention?.scheduleReviews ?? []).filter(
    (review) => filter === "all" || review.botId === filter,
  );
  const tidy = (attention?.tidy ?? []).filter(
    (batch) => filter === "all" || batch.botId === filter,
  );
  const inspections = (attention?.inspections ?? []).filter(
    (inspection) =>
      (filter === "all" || inspection.botId === filter) &&
      !(
        hiddenInspection?.botId === inspection.botId &&
        hiddenInspection.evidence === inspection.evidence
      ),
  );
  const currentBindings = bindings?.environmentId === environmentId && bindings.key === pendingKey;
  const pending = groupAttentionRequests(
    pendingIds,
    currentBindings ? bindings.rows : [],
    bots,
    filter,
  );
  const nothingWaiting =
    attention !== null &&
    (filter === "all" || currentBindings) &&
    pending.size === 0 &&
    failures.length === 0 &&
    visibleItems.length === 0 &&
    held.length === 0 &&
    offers.length === 0 &&
    reviews.length === 0 &&
    scheduleReviews.length === 0 &&
    tidy.length === 0 &&
    inspections.length === 0 &&
    !hiddenInspection &&
    !bindingError &&
    !attentionError;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold">
            <T>Needs You</T>
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            <T>
              Conversation requests, items, and group discussions waiting on your input in this
              environment.
            </T>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={filter}
            onValueChange={(value) => {
              if (!value) return;
              void navigate({
                to: "/bots",
                search: {
                  env: environmentId,
                  section: "attention",
                  bot: value === "all" ? undefined : value,
                },
                replace: true,
              });
            }}
          >
            <SelectTrigger size="sm" className="w-44">
              <SelectValue>{filter === "all" ? gt`All bots` : name(filter)}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="all">
                <T>All bots</T>
              </SelectItem>
              {bots.map((bot) => (
                <SelectItem key={bot.id} value={bot.id}>
                  {bot.displayName}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setReloadKey((n) => n + 1);
              onRefresh();
            }}
          >
            <RefreshCwIcon />
            <T>Refresh</T>
          </Button>
        </div>
      </div>

      {nothingWaiting && !hasRemotePending ? (
        <SettingsGroup divided={false}>
          <Empty size="compact">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <CheckCircle2Icon />
              </EmptyMedia>
              <EmptyTitle>
                <T>All clear</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>No conversation requests, waiting items, failures, or paused rooms right now.</T>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </SettingsGroup>
      ) : (
        <div className="space-y-6">
          {tidy.length > 0 ? (
            <SettingsSection title={gt`Memory tidy`}>
              {tidy.map((batch) => (
                <div
                  key={batch.batchId}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                >
                  <div>
                    <p className="flex flex-wrap items-baseline gap-2 text-sm font-medium">
                      {name(batch.botId)}
                      {batch.createdAt ? (
                        <time
                          className="text-xs font-normal text-muted-foreground"
                          dateTime={batch.createdAt}
                        >
                          {formatDateTimeTimestamp(batch.createdAt, timestampFormat)}
                        </time>
                      ) : null}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {gt`Suggestions: ${{ count: batch.count }}`} ·{" "}
                      {gt`Conflicts: ${{ count: batch.conflicts }}`}
                    </p>
                  </div>
                  <BotTidyButton
                    environmentId={environmentId}
                    botId={batch.botId}
                    botName={name(batch.botId)}
                    batchId={batch.batchId}
                  />
                </div>
              ))}
            </SettingsSection>
          ) : null}
          {inspectionError ? (
            <p role="alert" className="text-sm text-destructive">
              {inspectionError}
            </p>
          ) : null}
          {hiddenInspection ? (
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span>
                <T>Suggestion hidden for 30 days.</T> {hiddenInspection.title}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={inspectionBusy || !commands.canDismissInspection}
                onClick={() => {
                  setInspectionBusy(true);
                  setInspectionError(null);
                  void commands
                    .dismissInspection({
                      botId: hiddenInspection.botId,
                      evidence: hiddenInspection.evidence,
                      dismissed: false,
                    })
                    .then(() => {
                      setHiddenInspection(null);
                      onRefresh();
                    })
                    .catch((e: unknown) =>
                      setInspectionError(e instanceof Error ? e.message : String(e)),
                    )
                    .finally(() => setInspectionBusy(false));
                }}
              >
                <T>Undo</T>
              </Button>
            </div>
          ) : null}
          {reviews.length > 0 ? (
            <SettingsSection title={gt`Results to review`}>
              {reviews.map((review) => (
                <div
                  key={review.workId}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                >
                  <div>
                    <p className="text-sm font-medium">{review.title}</p>
                    <p className="text-xs text-muted-foreground">{name(review.botId)}</p>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => onItem(review.botId, review.workId)}
                  >
                    <T>Review result</T>
                  </Button>
                </div>
              ))}
            </SettingsSection>
          ) : null}
          {inspections.length > 0 ? (
            <SettingsSection title={gt`Inspection suggestions`}>
              {inspections.map((inspection) => (
                <div
                  key={`${inspection.botId}:${inspection.evidence}`}
                  className="flex flex-wrap items-start justify-between gap-3 px-4 py-3.5"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium">{inspection.title}</p>
                    <p className="text-xs text-muted-foreground">{name(inspection.botId)}</p>
                    <p className="break-words text-xs text-muted-foreground">
                      {inspection.reason === "idle" ? (
                        <T>Idle item</T>
                      ) : inspection.reason === "failure" ? (
                        <T>Worker needs attention</T>
                      ) : (
                        <T>Result may need review</T>
                      )}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => onItem(inspection.botId, inspection.workId)}
                    >
                      <T>Open item</T>
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={inspectionBusy || !commands.canDismissInspection}
                      onClick={() => {
                        setInspectionBusy(true);
                        setInspectionError(null);
                        void commands
                          .dismissInspection({
                            botId: inspection.botId,
                            evidence: inspection.evidence,
                            dismissed: true,
                          })
                          .then(() => {
                            setHiddenInspection({
                              botId: inspection.botId,
                              evidence: inspection.evidence,
                              title: inspection.title,
                            });
                            onRefresh();
                          })
                          .catch((e: unknown) =>
                            setInspectionError(e instanceof Error ? e.message : String(e)),
                          )
                          .finally(() => setInspectionBusy(false));
                      }}
                    >
                      <T>Hide for 30 days</T>
                    </Button>
                  </div>
                </div>
              ))}
            </SettingsSection>
          ) : null}
          {offers.length > 0 ? (
            <SettingsSection title={gt`Suggestions to review`} variant="plain">
              <BotOfferReview environmentId={environmentId} offers={offers} onRefresh={onRefresh} />
            </SettingsSection>
          ) : null}
          {scheduleReviews.length > 0 ? (
            <SettingsSection title={gt`Scheduled reviews`} variant="plain">
              <BotScheduleReviews
                environmentId={environmentId}
                reviews={scheduleReviews}
                onRefresh={onRefresh}
              />
            </SettingsSection>
          ) : null}
          {pending.size > 0 || (filter !== "all" && (bindingError || !currentBindings)) ? (
            <SettingsSection title={gt`Conversation requests`} variant="plain">
              {bindingError && filter !== "all" ? (
                <p role="alert" className="text-sm text-destructive">
                  {bindingError}
                </p>
              ) : !currentBindings && filter !== "all" ? (
                <p className="text-sm text-muted-foreground">
                  <T>Loading…</T>
                </p>
              ) : (
                <div className="space-y-3">
                  {[...pending].map(([threadId, matchedBots]) => (
                    <BotRequestCard
                      key={threadId}
                      threadRef={{ environmentId, threadId }}
                      bots={matchedBots}
                      title={
                        shells.find(
                          (shell) => shell.environmentId === environmentId && shell.id === threadId,
                        )?.title ?? threadId
                      }
                    />
                  ))}
                </div>
              )}
            </SettingsSection>
          ) : null}

          {attentionError ? (
            <p role="alert" className="text-sm text-destructive">
              <T>Could not load items, rooms and delivery failures.</T>
            </p>
          ) : !attention ? (
            <p className="text-sm text-muted-foreground">
              <T>Loading…</T>
            </p>
          ) : (
            <>
              {failures.length > 0 ? (
                <SettingsSection title={gt`Delivery and run failures`}>
                  {failures.map((failure) => {
                    const threadId =
                      failure.kind === "work"
                        ? failure.threadId
                        : failure.kind === "answer"
                          ? null
                          : failure.sourceThreadId;
                    const id =
                      failure.kind === "work"
                        ? failure.threadId
                        : failure.kind === "schedule"
                          ? failure.messageId
                          : failure.id;
                    return (
                      <div
                        key={`${failure.kind}:${id}`}
                        className="flex flex-wrap items-start justify-between gap-3 px-4 py-3.5"
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-medium">
                              {failure.kind === "work" || failure.kind === "answer"
                                ? failure.title
                                : name(failure.botId)}
                            </span>
                            <Badge variant="error" size="sm">
                              {failure.kind === "work" ? (
                                <T>Item worker</T>
                              ) : failure.kind === "answer" ? (
                                <T>Item answer</T>
                              ) : failure.kind === "action" ? (
                                <T>Bot action</T>
                              ) : (
                                <T>Scheduled task</T>
                              )}
                            </Badge>
                          </div>
                          {failure.kind === "work" || failure.kind === "answer" ? (
                            <p className="text-xs text-muted-foreground">{name(failure.botId)}</p>
                          ) : null}
                          <p className="text-xs text-muted-foreground">
                            {"detail" in failure ? (
                              failure.detail
                            ) : failure.reason === "dispatch" ? (
                              <T>Worker dispatch could not be resumed.</T>
                            ) : failure.reason === "run" ? (
                              <T>The run failed or was stopped.</T>
                            ) : failure.reason === "stopped" ? (
                              <T>The worker was stopped before returning a result.</T>
                            ) : failure.reason === "no-result" ? (
                              <T>The run completed without a final result.</T>
                            ) : failure.reason === "unavailable" ? (
                              <T>The source or destination conversation is unavailable.</T>
                            ) : (
                              <T>The result could not be delivered or the run could not resume.</T>
                            )}
                          </p>
                        </div>
                        <div className="flex shrink-0 flex-wrap gap-2">
                          {failure.kind === "work" || failure.kind === "answer" ? (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => onItem(failure.botId, failure.workId)}
                            >
                              <T>Open item</T>
                            </Button>
                          ) : failure.kind === "schedule" ? (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() =>
                                void navigate({
                                  to: "/settings/scheduled-tasks",
                                  search: {
                                    environmentId,
                                    taskId: failure.taskId,
                                    project: undefined,
                                    machine: undefined,
                                    checkout: undefined,
                                  },
                                })
                              }
                            >
                              <T>Open schedule</T>
                            </Button>
                          ) : null}
                          {threadId !== null &&
                          shells.some(
                            (shell) =>
                              shell.environmentId === environmentId && shell.id === threadId,
                          ) ? (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() =>
                                void navigate({
                                  to: "/$environmentId/$threadId",
                                  params: {
                                    environmentId,
                                    threadId,
                                  },
                                })
                              }
                            >
                              <T>Open conversation</T>
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </SettingsSection>
              ) : null}

              {visibleItems.length > 0 ? (
                <SettingsSection title={gt`Waiting items`}>
                  {visibleItems.map((item) => (
                    <div
                      key={item.id}
                      className="flex flex-wrap items-start justify-between gap-3 px-4 py-3.5"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium">{item.title}</span>
                          <Badge variant="warning" size="sm">
                            {name(item.botId)}
                          </Badge>
                        </div>
                        {item.waitingReason ? (
                          <p className="whitespace-pre-wrap text-xs text-muted-foreground">
                            {item.waitingReason}
                          </p>
                        ) : null}
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => onItem(item.botId, item.id)}
                      >
                        <T>Open item</T>
                      </Button>
                    </div>
                  ))}
                </SettingsSection>
              ) : null}

              {held.length > 0 ? (
                <SettingsSection title={gt`Paused room discussions`}>
                  {held.map((root) => (
                    <div
                      key={root.id}
                      className="flex flex-wrap items-start justify-between gap-3 px-4 py-3.5"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium">{root.roomName}</span>
                          <Badge variant="outline" size="sm">
                            {root.groupName}
                          </Badge>
                        </div>
                        {root.reason ? (
                          <p className="text-xs text-muted-foreground">{root.reason}</p>
                        ) : null}
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => onRoom(root.roomId, root.id)}
                      >
                        <T>Open room</T>
                      </Button>
                    </div>
                  ))}
                </SettingsSection>
              ) : null}
            </>
          )}
        </div>
      )}
    </div>
  );
}
