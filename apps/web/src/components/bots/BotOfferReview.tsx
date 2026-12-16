import type {
  BotOffer,
  BotOfferDecision,
  BotScheduleReview,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { runtimeModeConfig } from "../chat/runtimeModeConfig";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SettingsGroup } from "../settings/SettingsGroup";
import { useBotAttention, useBotCommands } from "./botCommands";
import { NewBotDialog } from "./BotProfileForm";
import { useBotEnvironmentIds } from "./useBotEnvironmentIds";

export function ThreadBotOffers({ threadRef }: { threadRef: ScopedThreadRef }) {
  const { environmentId, threadId } = threadRef;
  const enabled = useBotEnvironmentIds().includes(environmentId);
  const { attention, refresh } = useBotAttention(enabled ? environmentId : null);
  const offers = attention?.offers?.filter((offer) => offer.sourceThreadId === threadId);
  const reviews = attention?.scheduleReviews?.filter(
    (review) => review.sourceThreadId === threadId,
  );
  if (!enabled || (!offers?.length && !reviews?.length)) return null;
  return (
    <div className="mb-2 max-h-[min(40dvh,22rem)] overflow-y-auto overscroll-contain rounded-lg bg-background">
      <BotOfferReview environmentId={environmentId} offers={offers ?? []} onRefresh={refresh} />
      <BotScheduleReviews
        environmentId={environmentId}
        reviews={reviews ?? []}
        onRefresh={refresh}
      />
    </div>
  );
}

export function BotScheduleReviews({
  environmentId,
  reviews,
  onRefresh,
}: {
  environmentId: EnvironmentId;
  reviews: readonly BotScheduleReview[];
  onRefresh: () => void;
}) {
  return (
    <div className="space-y-3">
      {reviews.map((review) => (
        <ScheduleReviewCard
          key={review.receipt}
          environmentId={environmentId}
          review={review}
          onRefresh={onRefresh}
        />
      ))}
    </div>
  );
}

function ScheduleReviewCard({
  environmentId,
  review,
  onRefresh,
}: {
  environmentId: EnvironmentId;
  review: BotScheduleReview;
  onRefresh: () => void;
}) {
  const gt = useGT();
  const commands = useBotCommands(environmentId);
  const settings = useEnvironmentSettings(environmentId);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<"queued" | "remembered" | "rejected" | null>(null);
  const expiry = formatDateTimeTimestamp(
    new Date(review.expiresAt).toISOString(),
    settings.timestampFormat,
  );
  async function decide(accept: boolean) {
    if (pending || !commands.canDecideOffer) return;
    setPending(true);
    setError(null);
    try {
      const result = await commands.decideOffer({
        receipt: review.receipt,
        sourceThreadId: review.sourceThreadId,
        botId: review.botId,
        decision:
          review.type === "missed_run"
            ? accept
              ? "run_missed"
              : "skip_missed"
            : accept
              ? "save_draft"
              : "discard_draft",
      });
      if (
        result.status === "queued" ||
        result.status === "remembered" ||
        result.status === "rejected"
      )
        setDone(result.status);
      onRefresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    setPending(false);
  }
  if (done)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {done === "queued" ? (
          <T>Queued. The run may start shortly.</T>
        ) : done === "remembered" ? (
          <T>Memory saved.</T>
        ) : (
          <T>Dismissed.</T>
        )}
      </p>
    );
  return (
    <SettingsGroup divided={false} className="space-y-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">
            {review.type === "missed_run" ? (
              <T>Missed scheduled run</T>
            ) : (
              <T>Suggested memory addition</T>
            )}
          </h3>
          <p className="text-sm">{review.title}</p>
        </div>
        <Link
          className="text-sm text-primary underline underline-offset-4"
          to="/$environmentId/$threadId"
          params={{ environmentId, threadId: review.sourceThreadId }}
        >
          <T>Open source conversation</T>
        </Link>
      </div>
      <p className="text-xs text-muted-foreground">{gt`Expires: ${{ expiry }}`}</p>
      {review.type === "missed_run" ? (
        <p className="text-xs text-muted-foreground">{gt`Missed: ${{ time: formatDateTimeTimestamp(review.slotAt, settings.timestampFormat) }}`}</p>
      ) : null}
      <div className="rounded-md border bg-muted/30 p-3 text-sm whitespace-pre-wrap break-words">
        {review.type === "memory_draft" ? (
          review.text
        ) : review.action === "propose_memory" ? (
          <T>Suggest a memory addition</T>
        ) : (
          review.prompt
        )}
      </div>
      {review.type === "missed_run" ? (
        <p className="text-xs text-muted-foreground">
          <T>Queueing requests a run; it may start shortly.</T>
        </p>
      ) : null}
      {review.type === "missed_run" && review.resultThreadId ? (
        <Link
          className="text-sm text-primary underline underline-offset-4"
          to="/$environmentId/$threadId"
          params={{ environmentId, threadId: review.resultThreadId }}
        >
          <T>Open result destination</T>
        </Link>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={pending || !commands.canDecideOffer}
          onClick={() => void decide(false)}
        >
          <T>Dismiss</T>
        </Button>
        <Button
          size="sm"
          disabled={pending || !commands.canDecideOffer}
          onClick={() => void decide(true)}
        >
          {review.type === "missed_run" ? <T>Queue missed run</T> : <T>Save to MEMORY.md</T>}
        </Button>
      </div>
    </SettingsGroup>
  );
}

export function BotOfferReview({
  environmentId,
  offers,
  onRefresh,
}: {
  environmentId: EnvironmentId;
  offers: readonly BotOffer[];
  onRefresh: () => void;
}) {
  return (
    <div className="space-y-3">
      {offers.map((offer) => (
        <OfferCard
          key={offer.receipt}
          environmentId={environmentId}
          offer={offer}
          onRefresh={onRefresh}
        />
      ))}
    </div>
  );
}

function OfferCard({
  environmentId,
  offer,
  onRefresh,
}: {
  environmentId: EnvironmentId;
  offer: BotOffer;
  onRefresh: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const commands = useBotCommands(environmentId);
  const settings = useEnvironmentSettings(environmentId);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [rejected, setRejected] = useState(false);
  const [completed, setCompleted] = useState<"scheduled" | "remembered" | null>(null);
  const expires = new Date(offer.expiresAt);
  const expiry = Number.isNaN(expires.getTime())
    ? gt`Unknown`
    : formatDateTimeTimestamp(expires.toISOString(), settings.timestampFormat);

  async function decide(decision: BotOfferDecision) {
    if (!commands.canDecideOffer || pending) return;
    setPending(true);
    setError(null);
    try {
      const result = await commands.decideOffer(decision);
      if (result.status === "rejected") setRejected(true);
      if (result.status === "scheduled" || result.status === "remembered")
        setCompleted(result.status);
      setReviewOpen(false);
      if (result.status === "remembered") {
        toastManager.add({ type: "success", title: <T>Memory saved.</T> });
      }
      onRefresh();
      if (result.status === "sent") {
        void navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId, threadId: result.threadId },
        });
      } else if (result.status === "created") {
        void navigate({
          to: "/bots",
          search: { env: environmentId, section: "settings", bot: result.botId },
        });
      } else if (result.status === "scheduled") {
        void navigate({
          to: "/bots",
          search: { env: environmentId, section: "schedules", bot: result.botId },
        });
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      setPending(false);
      throw cause;
    }
    setPending(false);
  }

  const base = { receipt: offer.receipt, sourceThreadId: offer.sourceThreadId };
  if (rejected)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        <T>Suggestion rejected.</T>
      </p>
    );
  if (completed && (offer.type === "create_schedule" || offer.type === "propose_memory"))
    return (
      <SettingsGroup divided={false} className="space-y-2 p-4 text-sm">
        <p role="status">
          {completed === "scheduled" ? <T>Schedule created.</T> : <T>Memory saved.</T>}
        </p>
        {completed === "scheduled" ? (
          <Link
            className="text-primary underline underline-offset-4"
            to="/bots"
            search={{ env: environmentId, section: "schedules", bot: offer.botId }}
          >
            <T>Open bot schedules</T>
          </Link>
        ) : null}
      </SettingsGroup>
    );

  return (
    <SettingsGroup divided={false} className="p-4">
      <div className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            <h3 className="text-sm font-semibold">
              {offer.type === "ask_bot" ? (
                <T>Suggested message</T>
              ) : offer.type === "propose_bot" ? (
                <T>Suggested bot</T>
              ) : offer.type === "create_schedule" ? (
                <T>Suggested schedule</T>
              ) : (
                <T>Suggested memory addition</T>
              )}
            </h3>
            <p className="text-xs text-muted-foreground">
              <T>Untrusted draft from a conversation. Review before deciding.</T>
            </p>
          </div>
          <Link
            className="text-sm text-primary underline underline-offset-4"
            to="/$environmentId/$threadId"
            params={{ environmentId, threadId: offer.sourceThreadId }}
          >
            <T>Open source conversation</T>
          </Link>
        </div>
        <p className="text-xs text-muted-foreground">{gt`Expires: ${{ expiry }}`}</p>
        <div className="space-y-2 rounded-md border bg-muted/30 p-3 text-sm">
          <p className="break-all font-medium">@{offer.handle}</p>
          {offer.type === "ask_bot" ? (
            <p className="whitespace-pre-wrap break-words">{offer.text}</p>
          ) : offer.type === "propose_bot" ? (
            <>
              <p className="whitespace-pre-wrap break-words">{offer.displayName}</p>
              <p className="whitespace-pre-wrap break-words">{offer.purpose}</p>
            </>
          ) : offer.type === "propose_memory" ? (
            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">
                <T>Suggested addition to this bot's MEMORY.md</T>
              </p>
              <p className="whitespace-pre-wrap break-words">{offer.text}</p>
            </div>
          ) : (
            <div className="space-y-3">
              <p className="font-medium break-words">{offer.title}</p>
              <ScheduleDetails environmentId={environmentId} offer={offer} />
              <div>
                <p className="mb-1 text-xs text-muted-foreground">
                  <T>Complete prompt</T>
                </p>
                <p className="whitespace-pre-wrap break-words">{offer.prompt}</p>
              </div>
              <p className="text-xs text-muted-foreground">
                <T>Nothing starts until you confirm.</T>
              </p>
            </div>
          )}
        </div>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        {!commands.canDecideOffer ? (
          <p className="text-xs text-muted-foreground">
            <T>You do not have permission to decide this suggestion.</T>
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!commands.canDecideOffer || pending}
            onClick={() => void decide({ ...base, decision: "reject" }).catch(() => {})}
          >
            <T>Reject</T>
          </Button>
          {offer.type === "ask_bot" ? (
            <Button
              size="sm"
              disabled={!commands.canDecideOffer || pending}
              onClick={() =>
                void decide({ ...base, decision: "send", botId: offer.botId }).catch(() => {})
              }
            >
              <T>Send message</T>
            </Button>
          ) : offer.type === "propose_bot" ? (
            <Button
              size="sm"
              disabled={!commands.canDecideOffer || pending}
              onClick={() => setReviewOpen(true)}
            >
              <T>Review bot</T>
            </Button>
          ) : (
            <Button
              size="sm"
              disabled={!commands.canDecideOffer || pending}
              onClick={() =>
                void decide({
                  ...base,
                  decision: offer.type === "create_schedule" ? "schedule" : "remember",
                  botId: offer.botId,
                }).catch(() => {})
              }
            >
              {offer.type === "create_schedule" ? (
                <T>Confirm schedule</T>
              ) : (
                <T>Save to MEMORY.md</T>
              )}
            </Button>
          )}
        </div>
        {pending ? (
          <p role="status" className="text-xs text-muted-foreground">
            <T>Working…</T>
          </p>
        ) : null}
      </div>
      {offer.type === "propose_bot" ? (
        <NewBotDialog
          open={reviewOpen}
          environmentId={environmentId}
          canWrite={commands.canDecideOffer && !pending}
          initialProfile={{
            handle: offer.handle,
            displayName: offer.displayName,
            purpose: offer.purpose,
          }}
          onOpenChange={setReviewOpen}
          onCreate={async (profile) => {
            await decide({ ...base, decision: "create", profile });
          }}
        />
      ) : null}
    </SettingsGroup>
  );
}

function ScheduleDetails({
  environmentId,
  offer,
}: {
  environmentId: EnvironmentId;
  offer: Extract<BotOffer, { type: "create_schedule" }>;
}) {
  const messages = useMessages();
  const settings = useEnvironmentSettings(environmentId);
  const tasks = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
    messages,
  );
  return (
    <dl className="grid gap-x-4 gap-y-2 sm:grid-cols-[auto_1fr]">
      <dt className="text-muted-foreground">
        <T>Runtime mode</T>
      </dt>
      <dd>
        {messages(runtimeModeConfig[offer.runtimeMode].label)}.{" "}
        {messages(runtimeModeConfig[offer.runtimeMode].description)}
      </dd>
      <dt className="text-muted-foreground">
        <T>Model</T>
      </dt>
      <dd className="break-all">
        {offer.modelSelection.instanceId} · {offer.modelSelection.model}
      </dd>
      <dt className="text-muted-foreground">
        <T>Schedule</T>
      </dt>
      <dd>
        {scheduleLabel(
          offer.schedule.type === "webhook" ? { type: "webhook", signature: null } : offer.schedule,
          settings.timestampFormat,
          tasks.data?.timeZone,
          undefined,
          messages,
        )}
        {offer.schedule.type === "fixed_time" && !tasks.data?.timeZone ? (
          <span className="block text-xs text-muted-foreground">
            <T>Schedule time zone is unavailable.</T>
          </span>
        ) : null}
      </dd>
      <dt className="text-muted-foreground">
        <T>Run in</T>
      </dt>
      <dd className="break-all">
        {offer.target.type === "current_home" ? (
          <T>Bot's current Home chat</T>
        ) : (
          <>
            <T>Conversation</T> {offer.target.threadId}
          </>
        )}
      </dd>
      <dt className="text-muted-foreground">
        <T>Send result to</T>
      </dt>
      <dd className="break-all">
        {offer.resultTarget ? (
          <>
            <T>Conversation</T> {offer.resultTarget.threadId}
          </>
        ) : (
          <T>No separate destination</T>
        )}
      </dd>
      <dt className="text-muted-foreground">
        <T>After confirmation</T>
      </dt>
      <dd>
        {offer.enabled && offer.source !== "template_import" ? (
          <T>Create enabled</T>
        ) : (
          <T>Create paused</T>
        )}
      </dd>
    </dl>
  );
}
