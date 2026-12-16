import type {
  BotOffer,
  BotOfferDecision,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { SettingsGroup } from "../settings/SettingsGroup";
import { useBotAttention, useBotCommands } from "./botCommands";
import { NewBotDialog } from "./BotProfileForm";
import { useBotEnvironmentIds } from "./useBotEnvironmentIds";

export function ThreadBotOffers({ threadRef }: { threadRef: ScopedThreadRef }) {
  const { environmentId, threadId } = threadRef;
  const enabled = useBotEnvironmentIds().includes(environmentId);
  const { attention, refresh } = useBotAttention(enabled ? environmentId : null);
  const offers = attention?.offers?.filter((offer) => offer.sourceThreadId === threadId);
  if (!enabled || !offers?.length) return null;
  return (
    <div className="mb-2 max-h-[min(40dvh,22rem)] overflow-y-auto overscroll-contain rounded-lg bg-background">
      <BotOfferReview environmentId={environmentId} offers={offers} onRefresh={refresh} />
    </div>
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
      setReviewOpen(false);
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

  return (
    <SettingsGroup divided={false} className="p-4">
      <div className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            <h3 className="text-sm font-semibold">
              {offer.type === "ask_bot" ? <T>Suggested message</T> : <T>Suggested bot</T>}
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
          ) : (
            <>
              <p className="whitespace-pre-wrap break-words">{offer.displayName}</p>
              <p className="whitespace-pre-wrap break-words">{offer.purpose}</p>
            </>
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
          ) : (
            <Button
              size="sm"
              disabled={!commands.canDecideOffer || pending}
              onClick={() => setReviewOpen(true)}
            >
              <T>Review bot</T>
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
