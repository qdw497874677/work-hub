import { type BotProfile, type BotRoomId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useRef, useState } from "react";

import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { BotRemoteTarget, type BotRemoteTargetValue } from "./BotRemoteTarget";
import { type useBotCommands } from "./botCommands";
import { type createRetryableItemCommand } from "./retryableItemCommand";

export function BotRoomRemoteDialog({
  roomId,
  text,
  members,
  commands,
  command,
  onClose,
}: {
  roomId: BotRoomId;
  text: string;
  members: readonly BotProfile[];
  commands: ReturnType<typeof useBotCommands>;
  command: ReturnType<typeof createRetryableItemCommand>;
  onClose: () => void;
}) {
  const gt = useGT();
  const [sourceId, setSourceId] = useState("");
  const [target, setTarget] = useState<BotRemoteTargetValue | null>(null);
  const [queue, setQueue] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sending = useRef(false);
  const source = members.find(
    (member) => member.id === sourceId && !member.paused && !member.archivedAt,
  );

  async function send() {
    if (
      sending.current ||
      !commands.canWrite ||
      !commands.canRemote ||
      !source ||
      !target ||
      (!target.connected && !queue)
    )
      return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      await command.run(
        {
          type: "room-consult" as const,
          roomId,
          peerId: target.peerId,
          authority: target.authority,
          publicationId: target.publicationId,
          sourceBotId: source.id,
          operation: "consult" as const,
          acceptance: null,
          text,
          queueIfOffline: !target.connected && queue,
        },
        (action) => commands.remote(action),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      sending.current = false;
      setBusy(false);
      return;
    }
    onClose();
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Ask a remote bot</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Review this text and choose who will send and receive it. Attachments and room history
              are not sent.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="min-w-0 space-y-4">
            <div className="space-y-1 text-sm">
              <p className="font-medium">
                <T>Text to send</T>
              </p>
              <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border p-3">
                {text}
              </p>
              <p className="text-xs text-muted-foreground">
                <T>Your room draft will remain in the composer.</T>
              </p>
            </div>
            <label className="block min-w-0 space-y-1 text-sm">
              <span>
                <T>From group member</T>
              </span>
              <Select
                value={sourceId}
                disabled={busy}
                onValueChange={(value) => setSourceId(value ?? "")}
              >
                <SelectTrigger className="min-w-0">
                  <SelectValue placeholder={gt`Choose a group member`}>
                    {source ? `${source.displayName} · @${source.handle}` : null}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup className="max-w-[calc(100vw-2rem)]">
                  {members.map((member) => (
                    <SelectItem key={member.id} value={member.id}>
                      {member.displayName} · @{member.handle}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </label>
            <BotRemoteTarget
              commands={commands}
              disabled={busy || !commands.canRemote || !commands.canWrite}
              onChange={(next) => {
                setTarget(next);
                setQueue(false);
              }}
            />
            {target && !target.connected ? (
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={queue} disabled={busy} onCheckedChange={setQueue} />
                <T>Send when this device reconnects</T>
              </label>
            ) : null}
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            type="button"
            disabled={
              busy ||
              !commands.canWrite ||
              !commands.canRemote ||
              !source ||
              !target ||
              (!target.connected && !queue)
            }
            onClick={() => void send()}
          >
            <T>Send request</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
