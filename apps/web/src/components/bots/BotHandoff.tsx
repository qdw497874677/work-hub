import type { BotCoordination, BotId, ProjectId, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { requestConfirmDialog } from "../../confirmDialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Textarea } from "../ui/textarea";
import type { useBotCommands } from "./botCommands";
import { BotRemoteTarget, type BotRemoteTargetValue } from "./BotRemoteTarget";
import { createRetryableItemCommand } from "./retryableItemCommand";

export function BotHandoff({
  commands,
  command,
  threadId,
  projectId,
  sourceBotId,
  revision,
  disabled,
}: {
  commands: ReturnType<typeof useBotCommands>;
  command: ReturnType<typeof createRetryableItemCommand>;
  threadId: ThreadId;
  projectId: ProjectId;
  sourceBotId: BotId;
  revision: BotCoordination["revision"];
  disabled: boolean;
}) {
  const gt = useGT();
  const [target, setTarget] = useState<BotRemoteTargetValue | null>(null);
  const [text, setText] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [queue, setQueue] = useState(false);
  const [busy, setBusy] = useState(false);
  const [offered, setOffered] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- do not send an offer after the review closes
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function send() {
    if (
      !target ||
      !text.trim() ||
      !acceptance.trim() ||
      disabled ||
      busy ||
      !commands.canRemote ||
      (!target.connected && !queue)
    )
      return;
    setBusy(true);
    setError(null);
    try {
      const prompt =
        gt`Offer coordination to ${{ bot: target.label }} on device ${{ device: target.peerId }}? Only the summary and criteria below will be sent, not the conversation history.` +
        `\n${target.botId} / ${target.publicationId}\n\n${text.trim()}\n\n${acceptance.trim()}`;
      if (((await requestConfirmDialog(prompt)) ?? window.confirm(prompt)) && alive.current) {
        await command.run(
          {
            type: "offer-handoff" as const,
            threadId,
            expectedProjectId: projectId,
            expectedRevision: revision,
            sourceBotId,
            peerId: target.peerId,
            authority: target.authority,
            publicationId: target.publicationId,
            operation: "handoff" as const,
            text: text.trim(),
            acceptance: acceptance.trim(),
            queueIfOffline: queue,
          },
          commands.remote,
        );
        setOffered(true);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
    setBusy(false);
  }

  return (
    <div className="space-y-3">
      <BotRemoteTarget
        commands={commands}
        disabled={disabled || busy || offered}
        onChange={(next) => {
          setTarget(next);
          setQueue(false);
        }}
      />
      <label className="block space-y-1 text-sm">
        <span>
          <T>Summary to send</T>
        </span>
        <Textarea
          value={text}
          maxLength={2000}
          disabled={disabled || busy || offered}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      <label className="block space-y-1 text-sm">
        <span>
          <T>Acceptance criteria</T>
        </span>
        <Textarea
          value={acceptance}
          maxLength={500}
          disabled={disabled || busy || offered}
          onChange={(event) => setAcceptance(event.target.value)}
        />
      </label>
      {target && !target.connected ? (
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={queue}
            disabled={disabled || busy || offered}
            onCheckedChange={setQueue}
          />
          <T>Send when this device reconnects</T>
        </label>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {offered ? (
        <p role="status" className="text-sm text-muted-foreground">
          <T>Offer recorded. Check remote requests for transfer status.</T>
        </p>
      ) : (
        <Button
          size="sm"
          disabled={
            disabled ||
            busy ||
            !commands.canRemote ||
            !target ||
            !text.trim() ||
            !acceptance.trim() ||
            (!target.connected && !queue)
          }
          onClick={() => void send()}
        >
          <T>Review and offer handoff</T>
        </Button>
      )}
    </div>
  );
}
