import type {
  BotId,
  BotMessagingChannel,
  BotMessagingInput,
  BotMessagingSnapshot,
  BotProfile,
  EnvironmentId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { requestConfirmDialog } from "../../confirmDialog";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironments } from "../../state/environments";
import { useSettingsScope } from "../settings/SettingsScopeContext";
import { SettingsPageContainer, SettingsSection } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { QRCodeSvg } from "../ui/qr-code";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useBotCommands } from "./botCommands";

export function MessagingChannelsSettings() {
  const { environment } = useSettingsScope();
  return (
    <SettingsPageContainer>
      {environment ? (
        <BotMessagingPanel
          key={environment.environmentId}
          environmentId={environment.environmentId}
        />
      ) : null}
    </SettingsPageContainer>
  );
}

export function BotMessagingPanel({
  environmentId,
  botId,
  botName,
}: {
  environmentId: EnvironmentId;
  botId?: BotId;
  botName?: string;
}) {
  const gt = useGT();
  const commands = useBotCommands(environmentId);
  const settings = useEnvironmentSettings(environmentId);
  const { environments } = useEnvironments();
  const environmentName =
    environments.find((item) => item.environmentId === environmentId)?.label ?? environmentId;
  const navigate = useNavigate();
  const [snapshot, setSnapshot] = useState<BotMessagingSnapshot | null>(null);
  const [bots, setBots] = useState<readonly BotProfile[]>([]);
  const [selectedBot, setSelectedBot] = useState<BotId | "">(botId ?? "");
  const [open, setOpen] = useState(false);
  const [method, setMethod] = useState<"create" | "update" | "manual">("create");
  const [appId, setAppId] = useState("");
  const [secret, setSecret] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [verified, setVerified] = useState(false);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: () => setError(gt`Could not copy the text. Please select and copy it manually.`),
  });
  const command = useStableCallback(commands.messaging);
  const list = useStableCallback(commands.list);
  const watch = useStableCallback(commands.watch);
  const setupRef = useRef<string | null>(null);
  const sequence = useRef(0);
  const busyRef = useRef(false);
  const setupGeneration = useRef(0);
  const allowed = commands.canMessaging && settings.botsEnabled;
  const setup =
    snapshot?.setup && (!botId || snapshot.setup.botId === botId) ? snapshot.setup : null;

  const refresh = useStableCallback(() => {
    const current = ++sequence.current;
    void Promise.all([command({ action: "read" }), list()]).then(
      ([next, nextBots]) => {
        if (current !== sequence.current || busyRef.current) return;
        setupRef.current =
          next.setup && (!botId || next.setup.botId === botId) ? next.setup.id : null;
        setSnapshot(next);
        setBots(nextBots);
      },
      () => {
        if (current === sequence.current) setError(gt`Could not load messaging channels.`);
      },
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- watch server changes while this panel is visible
  useEffect(() => {
    if (!allowed) return;
    const unsubscribe = watch(refresh);
    return () => {
      sequence.current++;
      unsubscribe();
    };
  }, [allowed, watch, refresh]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel an unfinished setup when leaving this environment
  useEffect(
    () => () => {
      setupGeneration.current++;
      const id = setupRef.current;
      setupRef.current = null;
      if (id) void command({ action: "cancel", setupId: id }).catch(() => {});
    },
    [command],
  );

  async function run(input: BotMessagingInput) {
    const generation = setupGeneration.current;
    if (input.action === "begin" || input.action === "test") setVerified(false);
    busyRef.current = true;
    ++sequence.current;
    setBusy(true);
    setError(null);
    try {
      const next = await command(input);
      if (generation !== setupGeneration.current) {
        if (
          (input.action === "begin" || input.action === "test") &&
          next.setup &&
          (input.action === "begin"
            ? next.setup.botId === input.botId
            : next.setup.channelId === input.channelId)
        ) {
          void command({ action: "cancel", setupId: next.setup.id }).catch(() => {});
        }
        return;
      }
      setupRef.current =
        next.setup && (!botId || next.setup.botId === botId) ? next.setup.id : null;
      setSnapshot(next);
      if (input.action === "confirm" && !next.setup) {
        setupRef.current = null;
        setOpen(false);
        setCode("");
        setVerified(true);
      }
      if (input.action === "cancel") setupRef.current = null;
    } catch (cause) {
      if (generation !== setupGeneration.current) return;
      const reason =
        typeof cause === "object" && cause !== null && "reason" in cause ? cause.reason : null;
      if (input.action === "confirm" && reason === "forbidden") {
        setError(
          gt`The code may be incorrect, or this setup may have expired or lost authorization. Check the code and refresh status.`,
        );
      } else if (reason === "conflict") {
        setError(
          gt`This app may already be connected, or the setup or channel has changed. Refresh status before continuing.`,
        );
      } else {
        setError(gt`The request could not be completed. Please try again.`);
      }
    } finally {
      if (input.action === "begin") setSecret("");
      busyRef.current = false;
      setBusy(false);
      if (generation === setupGeneration.current) refresh();
    }
  }
  function close() {
    setupGeneration.current++;
    setOpen(false);
    setSecret("");
    setCode("");
    if (setup) {
      setupRef.current = null;
      setSnapshot((current) =>
        current?.setup?.id === setup.id ? { ...current, setup: null } : current,
      );
      void command({ action: "cancel", setupId: setup.id }).then(refresh, refresh);
    }
  }
  const channels = snapshot?.channels.filter((channel) => !botId || channel.botId === botId) ?? [];
  const currentBot = bots.find((bot) => bot.id === (setup?.botId ?? selectedBot));
  if (!allowed)
    return (
      <p className="px-4 text-sm text-muted-foreground">
        <T>
          Messaging channels are available to the owner when bots are enabled on this environment.
        </T>
      </p>
    );
  return (
    <div className="space-y-6">
      <SettingsSection
        title={gt`Messaging channels`}
        description={gt`Connect a messaging account to a bot on this environment.`}
        headerAction={
          <Button size="sm" disabled={busy} onClick={() => setOpen(true)}>
            <T>Add channel</T>
          </Button>
        }
      >
        {!snapshot ? (
          <p className="p-4 text-sm text-muted-foreground">
            <T>Loading…</T>
          </p>
        ) : channels.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">
            <T>No messaging channels connected yet.</T>
          </p>
        ) : (
          channels.map((channel) => (
            <ChannelCard
              key={`${channel.id}:${channel.revision}:${JSON.stringify(snapshot.endpoints)}`}
              channel={channel}
              environmentId={environmentId}
              botName={
                botName ??
                bots.find((bot) => bot.id === channel.botId)?.displayName ??
                channel.botId
              }
              endpoints={snapshot.endpoints}
              busy={busy}
              run={run}
              openThread={() =>
                channel.threadId &&
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: { environmentId, threadId: channel.threadId },
                })
              }
            />
          ))
        )}
      </SettingsSection>
      {error ? (
        <p role="alert" className="px-4 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {verified ? (
        <p role="status" className="px-4 text-sm">
          <T>Account verified. Connection status is shown separately on the channel.</T>
        </p>
      ) : null}
      <Dialog
        open={open || !!setup}
        onOpenChange={(next) => {
          if (!next) close();
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <T>Connect a messaging channel</T>
            </DialogTitle>
            <DialogDescription>
              <T>Choose a bot, connect Feishu, then verify your account in a direct message.</T>
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 text-sm">
            <div className="rounded-lg border bg-muted/30 p-3 text-xs text-muted-foreground">
              <T>Environment</T>: {environmentName} · <T>Bot</T>:{" "}
              {currentBot?.displayName ?? (setup ? setup.botId : (botName ?? gt`Not selected`))}
              {setup && currentBot ? ` · ${setup.botId}` : null}
            </div>
            {!setup ? (
              <>
                <div className="grid grid-cols-3 gap-2">
                  <div className="rounded-lg border border-primary bg-accent p-3 font-medium">
                    <T>Feishu</T>
                  </div>
                  <div className="rounded-lg border p-3 text-muted-foreground">
                    <T>DingTalk</T>
                    <br />
                    <span className="text-xs">
                      <T>Unavailable</T>
                    </span>
                  </div>
                  <div className="rounded-lg border p-3 text-muted-foreground">
                    <T>Weixin</T>
                    <br />
                    <span className="text-xs">
                      <T>Unavailable</T>
                    </span>
                  </div>
                </div>
                {!botId ? (
                  <label className="block space-y-1">
                    <span>
                      <T>Bot</T>
                    </span>
                    <Select<BotId>
                      value={selectedBot || null}
                      items={bots.map((bot) => ({ value: bot.id, label: bot.displayName }))}
                      onValueChange={(value) => {
                        const bot = bots.find((item) => item.id === value);
                        if (bot) setSelectedBot(bot.id);
                      }}
                    >
                      <SelectTrigger>
                        <SelectValue placeholder={gt`Select a bot`} />
                      </SelectTrigger>
                      <SelectPopup>
                        {bots.map((bot) => (
                          <SelectItem key={bot.id} value={bot.id}>
                            {bot.displayName}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </label>
                ) : null}
                <label className="block space-y-1">
                  <span>
                    <T>Connection method</T>
                  </span>
                  <Select
                    value={method}
                    items={{
                      create: gt`Create with QR code`,
                      update: gt`Update an app with QR code`,
                      manual: gt`Enter app credentials`,
                    }}
                    onValueChange={(value) => {
                      if (value === "create" || value === "update" || value === "manual") {
                        setMethod(value);
                        setSecret("");
                      }
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="create">
                        <T>Create with QR code</T>
                      </SelectItem>
                      <SelectItem value="update">
                        <T>Update an app with QR code</T>
                      </SelectItem>
                      <SelectItem value="manual">
                        <T>Enter app credentials</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </label>
                {method !== "create" ? (
                  <label className="block space-y-1">
                    <span>
                      <T>App ID</T>
                    </span>
                    <Input value={appId} onChange={(event) => setAppId(event.target.value)} />
                  </label>
                ) : null}
                {method === "manual" ? (
                  <label className="block space-y-1">
                    <span>
                      <T>App secret</T>
                    </span>
                    <Input
                      type="password"
                      autoComplete="off"
                      value={secret}
                      onChange={(event) => setSecret(event.target.value)}
                    />
                  </label>
                ) : null}
                {!selectedBot ||
                (method !== "create" && !appId.trim()) ||
                (method === "manual" && !secret.trim()) ? (
                  <p className="text-xs text-muted-foreground">
                    <T>Choose a bot and fill in the required fields to continue.</T>
                  </p>
                ) : null}
                <Button
                  disabled={
                    busy ||
                    !selectedBot ||
                    (method !== "create" && !appId.trim()) ||
                    (method === "manual" && !secret.trim())
                  }
                  onClick={() => {
                    if (!selectedBot) return;
                    void run({
                      action: "begin",
                      platform: "feishu",
                      botId: selectedBot,
                      ...(method !== "create" ? { appId: appId.trim() } : {}),
                      ...(method === "manual" ? { secret: secret.trim() } : {}),
                    });
                  }}
                >
                  <T>Continue</T>
                </Button>
              </>
            ) : (
              <>
                <p>
                  <T>Setup status</T>: <SetupStatus status={setup.status} />
                </p>
                {setup.appId ? (
                  <p className="break-all">
                    <T>Feishu App ID</T>: {setup.appId}
                  </p>
                ) : null}
                {setup.url && setup.status === "authorizing" ? (
                  <div className="flex flex-wrap items-center gap-4 rounded-lg border p-3">
                    <QRCodeSvg
                      value={setup.url}
                      size={112}
                      marginSize={2}
                      title={gt`Feishu authorization QR code`}
                    />
                    <div>
                      <p className="font-medium">
                        <T>Scan to authorize</T>
                      </p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        <T>Use Feishu to scan this code and authorize the app.</T>
                      </p>
                      <a
                        className="mt-2 inline-block underline"
                        href={setup.url}
                        target="_blank"
                        rel="noreferrer"
                      >
                        <T>Open authorization</T>
                      </a>
                    </div>
                  </div>
                ) : null}
                {setup.status === "waiting" || setup.status === "confirm" ? (
                  <div className="space-y-3 rounded-lg border p-4">
                    {setup.status === "waiting" ? (
                      <>
                        <p>
                          <T>Send this exact text to the bot in a Feishu direct message:</T>
                        </p>
                        <code className="block rounded bg-muted p-3 break-all select-all">
                          {setup.challenge}
                        </code>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => copyToClipboard(setup.challenge, undefined)}
                        >
                          {isCopied ? <T>Copied</T> : <T>Copy text</T>}
                        </Button>
                      </>
                    ) : null}
                    {setup.sender ? (
                      <p>
                        <T>Account detected</T>: {setup.sender}
                      </p>
                    ) : (
                      <p className="text-muted-foreground">
                        <T>Waiting for your message.</T>
                      </p>
                    )}
                    {setup.status === "confirm" ? (
                      <>
                        <label className="block space-y-1">
                          <span>
                            <T>Enter the code from the bot's reply</T>
                          </span>
                          <Input
                            value={code}
                            onChange={(event) => setCode(event.target.value)}
                            autoComplete="off"
                          />
                        </label>
                        <div className="flex flex-wrap gap-2">
                          <Button
                            disabled={busy || !code.trim()}
                            onClick={() =>
                              void run({ action: "confirm", setupId: setup.id, code: code.trim() })
                            }
                          >
                            <T>Confirm account</T>
                          </Button>
                          <Button
                            variant="outline"
                            disabled={busy}
                            onClick={() => {
                              setCode("");
                              void run({ action: "reset", setupId: setup.id });
                            }}
                          >
                            <T>Wrong account? Start again</T>
                          </Button>
                        </div>
                      </>
                    ) : null}
                  </div>
                ) : null}
                {setup.status === "conflict" ? (
                  <p className="text-muted-foreground">
                    <T>This app is already connected. Manage its existing channel instead.</T>
                  </p>
                ) : setup.status === "expired" ? (
                  <p className="text-muted-foreground">
                    <T>This setup expired. Cancel and start again.</T>
                  </p>
                ) : setup.status === "failed" ? (
                  <div className="space-y-2">
                    <p className="text-muted-foreground">
                      <T>
                        Check that the Feishu app is published and has direct-message permissions,
                        then try again.
                      </T>
                    </p>
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => void run({ action: "reset", setupId: setup.id })}
                    >
                      <T>Try again</T>
                    </Button>
                  </div>
                ) : null}
                <Button variant="outline" disabled={busy} onClick={refresh}>
                  <T>Refresh status</T>
                </Button>
              </>
            )}
            {error ? (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            ) : null}
            <div className="flex justify-end">
              <Button variant="ghost" onClick={close}>
                <T>Cancel</T>
              </Button>
            </div>
          </div>
        </DialogPopup>
      </Dialog>
    </div>
  );
}

function SetupStatus({ status }: { status: NonNullable<BotMessagingSnapshot["setup"]>["status"] }) {
  switch (status) {
    case "authorizing":
      return <T>Waiting for authorization</T>;
    case "connecting":
      return <T>Connecting</T>;
    case "waiting":
      return <T>Waiting for a direct message</T>;
    case "confirm":
      return <T>Confirm your account</T>;
    case "expired":
      return <T>Expired</T>;
    case "conflict":
      return <T>Already connected</T>;
    case "failed":
      return <T>Failed</T>;
  }
}
function ChannelStatus({ status }: { status: BotMessagingChannel["status"] }) {
  switch (status) {
    case "connecting":
      return <T>Connecting</T>;
    case "online":
      return <T>Online</T>;
    case "failed":
      return <T>Connection failed</T>;
    case "disabled":
      return <T>Disabled</T>;
    case "paused":
      return <T>Paused</T>;
  }
}
function ActivityStatus({ state }: { state: BotMessagingChannel["activity"][number]["state"] }) {
  switch (state) {
    case "received":
      return <T>Received</T>;
    case "running":
      return <T>Running</T>;
    case "completed":
      return <T>Completed</T>;
    case "stopped":
      return <T>Stopped</T>;
    case "failed":
      return <T>Failed</T>;
    case "sent":
      return <T>Sent</T>;
    case "uncertain":
      return <T>Delivery uncertain</T>;
    case "expired":
      return <T>Expired</T>;
  }
}
function ChannelCard({
  channel,
  environmentId,
  botName,
  endpoints,
  busy,
  run,
  openThread,
}: {
  channel: BotMessagingChannel;
  environmentId: EnvironmentId;
  botName: string;
  endpoints: BotMessagingSnapshot["endpoints"];
  busy: boolean;
  run: (input: BotMessagingInput) => Promise<void>;
  openThread: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const [endpoint, setEndpoint] = useState<string>(channel.model?.instanceId ?? "");
  const [model, setModel] = useState(channel.model?.model ?? "");
  const [consent, setConsent] = useState<string | null>(null);
  const chosen = endpoints.find((item) => item.instanceId === endpoint);
  const consentKey = JSON.stringify([
    chosen?.instanceId,
    chosen?.baseUrl,
    chosen?.kind,
    model.trim(),
    channel.revision,
  ]);
  const target = { channelId: channel.id, revision: channel.revision };
  return (
    <div className="space-y-4 border-b p-4 last:border-0">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="font-medium">
            <T>Feishu</T> · {botName}
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">
            {channel.appId} · {channel.sender}
          </p>
        </div>
        <span className="rounded-full bg-muted px-2 py-1 text-xs font-medium">
          <T>Connection status</T>: <ChannelStatus status={channel.status} />
        </span>
      </div>
      <p className="text-xs text-muted-foreground">
        <T>Last verified</T>: {new Date(channel.verifiedAt).toLocaleString()}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() =>
            void run({ action: channel.status === "disabled" ? "enable" : "disable", ...target })
          }
        >
          {channel.status === "disabled" ? <T>Enable</T> : <T>Disable</T>}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || channel.status === "disabled"}
          onClick={() => void run({ action: "reconnect", ...target })}
        >
          <T>Reconnect</T>
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || channel.status === "disabled"}
          onClick={() => void run({ action: "test", ...target })}
        >
          <T>Test direct message</T>
        </Button>
        {channel.threadId ? (
          <Button size="sm" variant="outline" onClick={openThread}>
            <T>Open original thread</T>
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="destructive-outline"
          disabled={busy}
          onClick={async () => {
            if (
              await (requestConfirmDialog(gt`Remove this messaging channel?`, {
                variant: "destructive",
              }) ?? Promise.resolve(false))
            )
              await run({ action: "remove", ...target });
          }}
        >
          <T>Remove</T>
        </Button>
      </div>
      <details className="rounded-lg border p-3">
        <summary className="cursor-pointer font-medium">
          <T>AI replies</T> · {channel.model ? <T>On</T> : <T>Off</T>}
        </summary>
        <div className="mt-3 space-y-3">
          <p className="text-xs text-muted-foreground">
            <T>
              Direct message tests are free and do not use AI. AI replies send message text to the
              selected API and may cost money. The model cannot use tools.
            </T>
          </p>
          <label className="block space-y-1">
            <span className="text-xs">
              <T>Endpoint</T>
            </span>
            <Select
              value={endpoint || null}
              disabled={endpoints.length === 0}
              items={endpoints.map((item) => ({
                value: item.instanceId,
                label: `${item.instanceId} · ${item.baseUrl}`,
              }))}
              onValueChange={(value) => {
                setConsent(null);
                setEndpoint(value ?? "");
              }}
            >
              <SelectTrigger>
                <SelectValue placeholder={gt`Select an endpoint`} />
              </SelectTrigger>
              <SelectPopup>
                {endpoints.map((item) => (
                  <SelectItem key={item.instanceId} value={item.instanceId}>
                    {item.instanceId} · {item.baseUrl}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </label>
          {endpoints.length === 0 ? (
            <div role="status" className="space-y-2 text-xs text-muted-foreground">
              <p>
                <T>
                  No direct model provider is available. Configure a text generator in Providers
                  first.
                </T>
              </p>
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  void navigate({ to: "/settings/providers", search: { environmentId } })
                }
              >
                <T>Open Providers</T>
              </Button>
            </div>
          ) : null}
          <label className="block space-y-1">
            <span className="text-xs">
              <T>Model</T>
            </span>
            <Input
              value={model}
              onChange={(event) => {
                setConsent(null);
                setModel(event.target.value);
              }}
            />
          </label>
          <label className="flex items-start gap-2 text-xs">
            <Checkbox
              checked={consent === consentKey}
              disabled={!chosen || !model.trim()}
              onCheckedChange={(checked) => setConsent(checked === true ? consentKey : null)}
            />
            <span>
              <T>I agree to send message text to this API and understand that charges may apply.</T>
            </span>
          </label>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={busy || !chosen || !model.trim() || consent !== consentKey}
              onClick={() => {
                if (chosen)
                  void run({
                    action: "configure",
                    ...target,
                    model: { ...chosen, model: model.trim() },
                  });
              }}
            >
              <T>Enable AI replies</T>
            </Button>
            {channel.model ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void run({ action: "configure", ...target, model: null })}
              >
                <T>Turn off AI replies</T>
              </Button>
            ) : null}
          </div>
        </div>
      </details>
      {channel.activity.length ? (
        <details className="rounded-lg border p-3">
          <summary className="cursor-pointer font-medium">
            <T>Recent activity</T>
          </summary>
          <div className="mt-2 divide-y">
            {channel.activity.map((entry) => (
              <div
                key={entry.id}
                className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
              >
                <span>
                  {entry.direction === "in" ? <T>Incoming</T> : <T>Outgoing</T>} ·{" "}
                  <ActivityStatus state={entry.state} /> · {new Date(entry.at).toLocaleString()}
                </span>
                {entry.retryable ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void run({ action: "resend", ...target, deliveryId: entry.id })}
                  >
                    <T>Resend</T>
                  </Button>
                ) : null}
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}
