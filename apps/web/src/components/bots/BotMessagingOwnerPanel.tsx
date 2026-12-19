import {
  CommandId,
  type BotId,
  type BotMessagingChannel,
  type BotMessagingInput,
  type BotProfile,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { requestConfirmDialog } from "../../confirmDialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import type { useBotCommands } from "./botCommands";
import { NewBotDialog } from "./BotProfileForm";
import { BotRemoteTarget, type BotRemoteTargetValue } from "./BotRemoteTarget";
import { randomUUID } from "~/lib/utils";

type Props = {
  channel: BotMessagingChannel;
  environmentId: EnvironmentId;
  bots: readonly BotProfile[];
  commands: ReturnType<typeof useBotCommands>;
  busy: boolean;
  run: (input: BotMessagingInput) => Promise<boolean>;
};

export function BotMessagingOwnerPanel({
  channel,
  environmentId,
  bots,
  commands,
  busy,
  run,
}: Props) {
  const gt = useGT();
  const navigate = useNavigate();
  const owner = channel.owner;
  const target = {
    channelId: channel.id,
    revision: channel.revision,
    ownerRevision: owner.revision,
  };
  const [kind, setKind] = useState<"note" | "reply">("note");
  const [drafts, setDrafts] = useState({ note: "", reply: "" });
  const text = drafts[kind];
  const [assistant, setAssistant] = useState<BotId | "">("");
  const [role, setRole] = useState("");
  const [draftOpen, setDraftOpen] = useState(false);
  const [alerts, setAlerts] = useState<{
    enabled: boolean;
    success: boolean;
    failure: boolean;
    decision: boolean;
    daily: boolean;
    inspection: boolean;
    hour: number | null;
    quietStart: number | null;
    quietEnd: number | null;
  }>(owner.alerts);
  const writeAttempt = useRef<{ key: string; id: string } | null>(null);
  const writeLock = useRef(false);
  const alive = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- do not act on a stale owner revision after confirmation or review
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const disabled = busy || channel.status === "disabled" || channel.status === "paused";

  async function write() {
    if (disabled || !text.trim() || writeLock.current) return;
    writeLock.current = true;
    try {
      if (kind === "reply") {
        const prompt =
          gt`Send this reply to the verified owner?` +
          `\n${channel.platform} · ${channel.appId} · ${channel.sender}\n\n${text.trim()}`;
        if (!(await (requestConfirmDialog(prompt) ?? Promise.resolve(false))) || !alive.current)
          return;
      }
      const key = JSON.stringify([kind, text.trim(), target]);
      if (writeAttempt.current?.key !== key) writeAttempt.current = { key, id: randomUUID() };
      const saved = await run({
        action: "write",
        ...target,
        kind,
        text: text.trim(),
        commandId: writeAttempt.current.id,
      });
      if (saved && alive.current) {
        writeAttempt.current = null;
        setDrafts((current) => ({ ...current, [kind]: "" }));
        setKind("note");
      }
    } finally {
      writeLock.current = false;
    }
  }

  return (
    <div className="mt-3 space-y-4 text-xs">
      <p className="break-all text-muted-foreground">
        <T>Verified owner</T>: {channel.platform} · {channel.appId} · {channel.sender}.{" "}
        <T>Text only; no tools or high-risk approvals.</T>
      </p>
      <section className="space-y-2">
        <h4 className="font-medium">
          <T>Human handoff</T> · {owner.human ? <T>On</T> : <T>Off</T>}
        </h4>
        <p className="text-muted-foreground">
          <T>
            Take over the verified direct message to respond yourself. Internal notes are never
            sent.
          </T>
        </p>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={() => void run({ action: "takeover", ...target, enabled: !owner.human })}
        >
          {owner.human ? <T>Resume bot</T> : <T>Take over</T>}
        </Button>
        {owner.entries.length ? (
          <div className="max-h-56 space-y-2 overflow-auto rounded border p-2">
            {owner.entries.map((entry) => (
              <div key={entry.id} className="space-y-1">
                <p className="text-muted-foreground">
                  {entry.kind === "received" ? (
                    <>
                      <T>Incoming</T> · {channel.sender}
                    </>
                  ) : entry.kind === "note" ? (
                    <T>Internal note</T>
                  ) : (
                    <T>Reply to owner</T>
                  )}{" "}
                  · {new Date(entry.at).toLocaleString()}
                </p>
                <p className="whitespace-pre-wrap break-words">{entry.text}</p>
              </div>
            ))}
          </div>
        ) : null}
        {owner.human ? (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant={kind === "note" ? "default" : "outline"}
                disabled={disabled}
                onClick={() => {
                  writeAttempt.current = null;
                  setKind("note");
                }}
              >
                <T>Internal note</T>
              </Button>
              <Button
                size="sm"
                variant={kind === "reply" ? "default" : "outline"}
                disabled={disabled}
                onClick={() => {
                  writeAttempt.current = null;
                  setKind("reply");
                }}
              >
                <T>Reply to owner</T>
              </Button>
            </div>
            <label className="block space-y-1">
              <span>{kind === "note" ? <T>Internal note</T> : <T>Reply to owner</T>}</span>
              <Textarea
                maxLength={2000}
                value={text}
                disabled={disabled}
                onChange={(event) => {
                  writeAttempt.current = null;
                  setDrafts({ ...drafts, [kind]: event.target.value });
                }}
              />
            </label>
            <Button size="sm" disabled={disabled || !text.trim()} onClick={() => void write()}>
              {kind === "note" ? <T>Save note</T> : <T>Send reply</T>}
            </Button>
          </div>
        ) : null}
      </section>
      <details className="rounded border p-2">
        <summary className="cursor-pointer font-medium">
          <T>Assistants</T> · {owner.assistants.length}
          {owner.draft ? (
            <>
              {" "}
              · <T>Review bot draft</T>
            </>
          ) : null}
        </summary>
        <div className="mt-2 space-y-3">
          <p className="text-muted-foreground">
            <T>
              Choose bots explicitly and write a public role. Their private profiles are not shared.
              These replies are text only, with no tools.
            </T>
          </p>
          <p className="text-muted-foreground">
            <T>
              In the owner direct message: /bots, /switch @handle, /back, or /draft handle Name
              purpose.
            </T>
          </p>
          {owner.assistants.map((item) => (
            <div key={item.botId} className="space-y-1 border-b pb-2">
              <p className="break-all font-medium">
                @{item.handle} {owner.selected === item.botId ? <T>Selected</T> : null}
              </p>
              <p className="break-words text-muted-foreground">{item.role}</p>
              <div className="flex flex-wrap gap-2">
                {item.threadId ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      if (item.threadId)
                        void navigate({
                          to: "/$environmentId/$threadId",
                          params: { environmentId, threadId: item.threadId },
                        });
                    }}
                  >
                    <T>Open original thread</T>
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  onClick={() =>
                    void run({ action: "assistant", ...target, botId: item.botId, role: null })
                  }
                >
                  <T>Revoke</T>
                </Button>
              </div>
            </div>
          ))}
          <label className="block space-y-1">
            <span>
              <T>Bot</T>
            </span>
            <Select<BotId>
              value={assistant || null}
              onValueChange={(value) => setAssistant(value ?? "")}
            >
              <SelectTrigger>
                <SelectValue placeholder={gt`Select a bot`} />
              </SelectTrigger>
              <SelectPopup>
                {bots
                  .filter(
                    (bot) =>
                      bot.id !== channel.botId &&
                      !owner.assistants.some((item) => item.botId === bot.id),
                  )
                  .map((bot) => (
                    <SelectItem key={bot.id} value={bot.id}>
                      {bot.displayName} · @{bot.handle}
                    </SelectItem>
                  ))}
              </SelectPopup>
            </Select>
          </label>
          <label className="block space-y-1">
            <span>
              <T>Public role</T>
            </span>
            <Textarea
              maxLength={250}
              value={role}
              onChange={(event) => setRole(event.target.value)}
            />
          </label>
          <Button
            size="sm"
            disabled={disabled || !assistant || !role.trim()}
            onClick={() => {
              if (assistant)
                void run({ action: "assistant", ...target, botId: assistant, role: role.trim() });
            }}
          >
            <T>Add assistant</T>
          </Button>
          {owner.draft ? (
            <div className="space-y-2 rounded border p-2">
              <p className="font-medium">
                <T>Review bot draft</T>
              </p>
              <p className="break-words">
                @{owner.draft.handle} · {owner.draft.displayName}
              </p>
              <p className="break-words text-muted-foreground">{owner.draft.purpose}</p>
              <div className="flex gap-2">
                <Button
                  size="sm"
                  disabled={disabled || !commands.canWrite}
                  onClick={() => setDraftOpen(true)}
                >
                  <T>Review bot draft</T>
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  onClick={() => {
                    if (owner.draft)
                      void run({ action: "dismiss-draft", ...target, draftId: owner.draft.id });
                  }}
                >
                  <T>Dismiss</T>
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      </details>
      {owner.draft ? (
        <NewBotDialog
          open={draftOpen}
          environmentId={environmentId}
          canWrite={commands.canWrite && !disabled}
          existingBots={bots}
          requireModelChoice
          initialProfile={{
            handle: owner.draft.handle,
            displayName: owner.draft.displayName,
            purpose: owner.draft.purpose,
          }}
          onOpenChange={setDraftOpen}
          onCreate={async (values) => {
            if (!alive.current || disabled || !commands.canWrite || !owner.draft)
              throw new Error(gt`The request could not be completed. Please try again.`);
            const approved = await run({
              action: "approve-draft",
              ...target,
              draftId: owner.draft.id,
              profile: values,
            });
            if (!approved)
              throw new Error(gt`The request could not be completed. Please try again.`);
            if (alive.current) setDraftOpen(false);
          }}
        />
      ) : null}
      {owner.deviceRequest ? (
        <DeviceRequest
          key={owner.deviceRequest}
          requestId={owner.deviceRequest}
          channel={channel}
          commands={commands}
          busy={disabled}
          run={run}
        />
      ) : null}
      <details className="rounded border p-2">
        <summary className="cursor-pointer font-medium">
          <T>Alerts</T> · {owner.alerts.enabled ? <T>On</T> : <T>Off</T>}
        </summary>
        <div className="mt-2 space-y-2">
          <p className="text-muted-foreground">
            <T>
              Alerts are sent to the verified owner direct message. Times are UTC; usage may be
              unknown.
            </T>
          </p>
          {(
            [
              ["enabled", gt`Enable alerts`],
              ["success", gt`Success`],
              ["failure", gt`Failure`],
              ["decision", gt`Needs a decision`],
              ["daily", gt`Daily summary`],
              ["inspection", gt`Inspection`],
            ] as const
          ).map(([key, label]) => (
            <label key={key} className="flex items-center gap-2">
              <Checkbox
                checked={alerts[key]}
                disabled={disabled}
                onCheckedChange={(checked) => setAlerts({ ...alerts, [key]: checked === true })}
              />
              {label}
            </label>
          ))}
          <div className="flex flex-wrap gap-2">
            {(
              [
                ["hour", gt`Summary hour (UTC)`],
                ["quietStart", gt`Quiet from (UTC)`],
                ["quietEnd", gt`Quiet until (UTC)`],
              ] as const
            ).map(([key, label]) => (
              <label key={key} className="w-32 space-y-1">
                <span className="block">{label}</span>
                <Input
                  type="number"
                  min={0}
                  max={23}
                  value={alerts[key] ?? ""}
                  onChange={(event) =>
                    setAlerts({
                      ...alerts,
                      [key]: event.target.value === "" ? null : Number(event.target.value),
                    })
                  }
                />
              </label>
            ))}
          </div>
          <Button
            size="sm"
            disabled={
              disabled ||
              alerts.hour === null ||
              !Number.isInteger(alerts.hour) ||
              alerts.hour < 0 ||
              alerts.hour > 23 ||
              [alerts.quietStart, alerts.quietEnd].some(
                (value) => value !== null && (!Number.isInteger(value) || value < 0 || value > 23),
              ) ||
              (alerts.quietStart === null) !== (alerts.quietEnd === null) ||
              (alerts.quietStart !== null && alerts.quietStart === alerts.quietEnd)
            }
            onClick={() => {
              if (alerts.hour !== null)
                void run({ action: "alerts", ...target, alerts: { ...alerts, hour: alerts.hour } });
            }}
          >
            <T>Save alerts</T>
          </Button>
        </div>
      </details>
    </div>
  );
}

function DeviceRequest({
  requestId,
  channel,
  commands,
  busy,
  run,
}: {
  requestId: string;
  channel: BotMessagingChannel;
  commands: ReturnType<typeof useBotCommands>;
  busy: boolean;
  run: (input: BotMessagingInput) => Promise<boolean>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<BotRemoteTargetValue | null>(null);
  const [text, setText] = useState("");
  const [queue, setQueue] = useState(false);
  const [sending, setSending] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState(false);
  const alive = useRef(true);
  const lock = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prevent a confirmed send after the request changes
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
      busy ||
      sending ||
      lock.current ||
      !commands.canRemote ||
      (!target.connected && !queue)
    )
      return;
    lock.current = true;
    setSending(true);
    try {
      const prompt =
        gt`Send this consultation? A standing grant may allow the remote bot to execute it.` +
        `\n${target.peerId} / ${target.authority}\n${target.label} · ${target.botId} / ${target.publicationId}\n${target.connected ? gt`Connected` : gt`Offline`}${!target.connected && queue ? `\n${gt`Send when this device reconnects`}` : ""}\n\n${text.trim()}`;
      if (!(await (requestConfirmDialog(prompt) ?? Promise.resolve(false))) || !alive.current)
        return;
      setAttempted(true);
      setError(false);
      await commands.remote({
        type: "send",
        commandId: CommandId.make(`im-device:${requestId}`),
        sourceBotId: channel.botId,
        peerId: target.peerId,
        authority: target.authority,
        publicationId: target.publicationId,
        text: text.trim(),
        operation: "consult",
        acceptance: null,
        queueIfOffline: queue,
      });
      if (alive.current) {
        setSent(true);
        await run({
          action: "dismiss-device",
          channelId: channel.id,
          revision: channel.revision,
          ownerRevision: channel.owner.revision,
          requestId,
        });
      }
    } catch {
      if (alive.current) setError(true);
    } finally {
      lock.current = false;
      if (alive.current) setSending(false);
    }
  }
  return (
    <div className="space-y-2 rounded border p-2">
      <h4 className="font-medium">
        <T>Device request</T>
      </h4>
      <p className="text-muted-foreground">
        <T>
          The owner requested a device selection. Nothing is sent automatically; write your own
          consultation.
        </T>
      </p>
      {!open ? (
        <div className="flex gap-2">
          <Button size="sm" disabled={busy || !commands.canRemote} onClick={() => setOpen(true)}>
            <T>Choose remote destination</T>
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void run({
                action: "dismiss-device",
                channelId: channel.id,
                revision: channel.revision,
                ownerRevision: channel.owner.revision,
                requestId,
              })
            }
          >
            <T>Dismiss</T>
          </Button>
        </div>
      ) : (
        <div className="space-y-2">
          <BotRemoteTarget
            commands={commands}
            disabled={busy || sending || attempted || sent}
            onChange={(value) => {
              setTarget(value);
              setQueue(false);
            }}
          />
          <label className="block space-y-1">
            <span>
              <T>Summary to send</T>
            </span>
            <Textarea
              maxLength={2000}
              value={text}
              disabled={busy || sending || attempted || sent}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          {target && !target.connected ? (
            <label className="flex items-center gap-2">
              <Checkbox
                checked={queue}
                disabled={busy || sending || attempted || sent}
                onCheckedChange={(checked) => setQueue(checked === true)}
              />
              <T>Send when this device reconnects</T>
            </label>
          ) : null}
          <p className="text-muted-foreground">
            <T>
              A standing grant may allow the remote bot to execute this request. Results remain in
              Remote bots.
            </T>
          </p>
          {error ? (
            <p role="alert" className="text-destructive">
              <T>Could not send. Retry the same request.</T>
            </p>
          ) : null}
          {sent ? (
            <p role="status">
              <T>Request sent. Check Remote bots for the result.</T>
            </p>
          ) : (
            <Button
              size="sm"
              disabled={
                busy ||
                sending ||
                !commands.canRemote ||
                !target ||
                !text.trim() ||
                (!target.connected && !queue)
              }
              onClick={() => void send()}
            >
              <T>Review and send</T>
            </Button>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy || sending}
              onClick={() =>
                void run({
                  action: "dismiss-device",
                  channelId: channel.id,
                  revision: channel.revision,
                  ownerRevision: channel.owner.revision,
                  requestId,
                })
              }
            >
              <T>Dismiss</T>
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
