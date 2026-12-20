import type {
  BotId,
  BotMessagingChannel,
  BotMessagingAccess,
  BotMessagingInput,
  BotMessagingSnapshot,
  BotProfile,
  EnvironmentId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { requestConfirmDialog } from "../../confirmDialog";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironments } from "../../state/environments";
import { useSettingsScope } from "../settings/SettingsScopeContext";
import { SettingsPageContainer, SettingsSection } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { QRCodeSvg } from "../ui/qr-code";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useBotCommands } from "./botCommands";
import { BotMessagingOwnerPanel, type HandoffDrafts } from "./BotMessagingOwnerPanel";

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
  const [method, setMethod] = useState<"quick" | "manual">("quick");
  const [platform, setPlatform] = useState<"feishu" | "dingtalk">("feishu");
  const [appId, setAppId] = useState("");
  const [secret, setSecret] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [verified, setVerified] = useState(false);
  const [reactionStarting, setReactionStarting] = useState(false);
  const [reactionFinished, setReactionFinished] = useState<string | null>(null);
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
  const quickAttempt = useRef<{ botId: BotId; existing: Set<string> } | null>(null);
  const reactionAttempt = useRef<string | null>(null);
  const allowed = commands.canMessaging && settings.botsEnabled;
  const setup =
    snapshot?.setup && (!botId || snapshot.setup.botId === botId) ? snapshot.setup : null;

  const acceptSnapshot = useStableCallback((next: BotMessagingSnapshot) => {
    if (next.setup?.reactionsOnly && next.setup.channelId) {
      reactionAttempt.current = next.setup.channelId;
    } else if (!next.setup && reactionAttempt.current) {
      setReactionFinished(reactionAttempt.current);
      reactionAttempt.current = null;
      setReactionStarting(false);
      setOpen(false);
      setVerified(false);
    } else if (next.setup && !next.setup.reactionsOnly) {
      reactionAttempt.current = null;
      setReactionStarting(false);
    }
    const attempt = quickAttempt.current;
    if (
      attempt &&
      !next.setup &&
      next.channels.some(
        (channel) =>
          channel.platform === "feishu" &&
          channel.botId === attempt.botId &&
          !attempt.existing.has(channel.id),
      )
    ) {
      quickAttempt.current = null;
      setupRef.current = null;
      setOpen(false);
      setVerified(false);
    }
    setSnapshot(next);
  });
  const refresh = useStableCallback(() => {
    if (busyRef.current) return;
    const current = ++sequence.current;
    void Promise.all([command({ action: "read" }), list()]).then(
      ([next, nextBots]) => {
        if (current !== sequence.current) return;
        if (busyRef.current) return;
        setupRef.current =
          next.setup && (!botId || next.setup.botId === botId) ? next.setup.id : null;
        acceptSnapshot(next);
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
      quickAttempt.current = null;
      reactionAttempt.current = null;
      const id = setupRef.current;
      setupRef.current = null;
      if (id) void command({ action: "cancel", setupId: id }).catch(() => {});
    },
    [command],
  );

  async function run(input: BotMessagingInput) {
    if (busyRef.current) return false;
    const generation = setupGeneration.current;
    if (
      input.action === "begin" ||
      input.action === "test" ||
      input.action === "authorize-reactions"
    )
      setVerified(false);
    busyRef.current = true;
    ++sequence.current;
    setBusy(true);
    setError(null);
    return (async () => {
      try {
        const next = await command(input);
        if (generation !== setupGeneration.current) {
          if (
            (input.action === "begin" ||
              input.action === "test" ||
              input.action === "authorize-reactions") &&
            next.setup &&
            (input.action === "begin"
              ? next.setup.botId === input.botId
              : next.setup.channelId === input.channelId)
          ) {
            void command({ action: "cancel", setupId: next.setup.id }).then(refresh, refresh);
          }
          return false;
        }
        setupRef.current =
          next.setup && (!botId || next.setup.botId === botId) ? next.setup.id : null;
        acceptSnapshot(next);
        if (input.action === "confirm" && !next.setup) {
          setupRef.current = null;
          setOpen(false);
          setCode("");
          setVerified(true);
        }
        if (input.action === "cancel") setupRef.current = null;
        return true;
      } catch (cause) {
        if (generation !== setupGeneration.current) return false;
        if (input.action === "begin") quickAttempt.current = null;
        if (input.action === "authorize-reactions") {
          reactionAttempt.current = null;
          setReactionStarting(false);
          setOpen(false);
        }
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
        return false;
      }
    })().finally(() => {
      if (input.action === "begin") setSecret("");
      busyRef.current = false;
      setBusy(false);
      if (generation === setupGeneration.current) refresh();
    });
  }
  function close() {
    setupGeneration.current++;
    quickAttempt.current = null;
    reactionAttempt.current = null;
    setReactionStarting(false);
    setVerified(false);
    setOpen(false);
    setSecret("");
    setCode("");
    const setupId = setupRef.current;
    if (setupId) {
      setupRef.current = null;
      setSnapshot((current) =>
        current?.setup?.id === setupId ? { ...current, setup: null } : current,
      );
      void command({ action: "cancel", setupId }).then(refresh, refresh);
    }
  }
  const channels = snapshot?.channels.filter((channel) => !botId || channel.botId === botId) ?? [];
  const activeBots = bots.filter((bot) => !bot.paused && !bot.archivedAt);
  const effectiveBot = botId
    ? selectedBot
    : activeBots.some((bot) => bot.id === selectedBot)
      ? selectedBot
      : activeBots.length === 1
        ? (activeBots[0]?.id ?? "")
        : "";
  const currentBot = bots.find((bot) => bot.id === (setup?.botId ?? effectiveBot));
  const reactionSetup = reactionStarting || setup?.reactionsOnly === true;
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
          <Button
            size="sm"
            disabled={busy}
            onClick={() => {
              setPlatform("feishu");
              setMethod("quick");
              setAppId("");
              setSecret("");
              setCode("");
              setError(null);
              setVerified(false);
              setOpen(true);
            }}
          >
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
            <ChannelCardWithDrafts
              key={JSON.stringify([
                environmentId,
                channel.id,
                channel.botId,
                channel.platform,
                channel.appId,
                channel.sender,
              ])}
              channel={channel}
              environmentId={environmentId}
              botName={
                botName ??
                bots.find((bot) => bot.id === channel.botId)?.displayName ??
                channel.botId
              }
              endpoints={snapshot.endpoints}
              bots={bots}
              commands={commands}
              busy={busy}
              setupPending={!!snapshot.setup}
              reactionFinished={reactionFinished === channel.id}
              authorizeReactions={() => {
                if (busyRef.current || snapshot.setup) return;
                reactionAttempt.current = channel.id;
                setReactionFinished(null);
                setReactionStarting(true);
                setOpen(true);
                void run({
                  action: "authorize-reactions",
                  channelId: channel.id,
                  revision: channel.revision,
                });
              }}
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
              {reactionSetup ? (
                <T>Authorize Feishu reactions</T>
              ) : (
                <T>Connect a messaging channel</T>
              )}
            </DialogTitle>
            <DialogDescription>
              {reactionSetup ? (
                <T>
                  Update the original app’s reaction permission. Send your next direct message to
                  test.
                </T>
              ) : (
                <T>Choose a bot and channel to get started.</T>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-4 text-sm">
              {!(reactionStarting && !setup) ? (
                <div className="rounded-lg border bg-muted/30 p-3 text-xs text-muted-foreground">
                  <T>Environment</T>: {environmentName} · <T>Bot</T>:{" "}
                  {currentBot?.displayName ?? botName ?? gt`Not selected`}
                </div>
              ) : null}
              {!setup && reactionSetup ? (
                <p>
                  <T>Loading…</T>
                </p>
              ) : !setup ? (
                <>
                  <div className="grid grid-cols-3 gap-2">
                    <button
                      type="button"
                      aria-pressed={platform === "feishu"}
                      className={`rounded-lg border p-3 text-left font-medium ${platform === "feishu" ? "border-primary bg-accent" : "hover:bg-accent"}`}
                      onClick={() => {
                        setPlatform("feishu");
                        setMethod("quick");
                        setAppId("");
                        setSecret("");
                      }}
                    >
                      <T>Feishu</T>
                    </button>
                    <button
                      type="button"
                      aria-pressed={platform === "dingtalk"}
                      className={`rounded-lg border p-3 text-left font-medium ${platform === "dingtalk" ? "border-primary bg-accent" : "hover:bg-accent"}`}
                      onClick={() => {
                        setPlatform("dingtalk");
                        setMethod("manual");
                        setAppId("");
                        setSecret("");
                      }}
                    >
                      <T>DingTalk</T>
                    </button>
                    <div className="rounded-lg border p-3 text-muted-foreground">
                      <T>Weixin</T>
                      <br />
                      <span className="text-xs">
                        <T>Unavailable</T>
                      </span>
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Personal Weixin is unavailable because independent access is not established.
                    </T>
                  </p>
                  {!botId ? (
                    <label className="block space-y-1">
                      <span>
                        <T>Bot</T>
                      </span>
                      <Select<BotId>
                        value={effectiveBot || null}
                        items={activeBots.map((bot) => ({ value: bot.id, label: bot.displayName }))}
                        onValueChange={(value) => {
                          const bot = activeBots.find((item) => item.id === value);
                          if (bot) setSelectedBot(bot.id);
                        }}
                      >
                        <SelectTrigger>
                          <SelectValue placeholder={gt`Select a bot`} />
                        </SelectTrigger>
                        <SelectPopup>
                          {activeBots.map((bot) => (
                            <SelectItem key={bot.id} value={bot.id}>
                              {bot.displayName}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </label>
                  ) : null}
                  {platform === "feishu" ? (
                    <div className="space-y-2 text-xs text-muted-foreground">
                      {method === "quick" ? (
                        <p>
                          <T>
                            Scan in Feishu to choose an existing app or create a new one.
                            Permissions may change. Work Hub will send a welcome message to you.
                          </T>
                        </p>
                      ) : null}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => {
                          setMethod(method === "quick" ? "manual" : "quick");
                          setAppId("");
                          setSecret("");
                        }}
                      >
                        {method === "quick" ? (
                          <T>Enter app credentials</T>
                        ) : (
                          <T>Scan to authorize</T>
                        )}
                      </Button>
                    </div>
                  ) : (
                    <div className="space-y-1 text-xs text-muted-foreground">
                      <p>
                        <T>
                          Use a published internal DingTalk app with Stream mode enabled. Enter its
                          Client ID and Client Secret.
                        </T>
                      </p>
                      <a
                        className="inline-block underline"
                        href="https://open-dev.dingtalk.com/"
                        target="_blank"
                        rel="noreferrer"
                      >
                        <T>Open DingTalk developer platform</T>
                      </a>
                    </div>
                  )}
                  {method === "manual" ? (
                    <label className="block space-y-1">
                      <span>{platform === "feishu" ? <T>App ID</T> : <T>Client ID</T>}</span>
                      <Input value={appId} onChange={(event) => setAppId(event.target.value)} />
                    </label>
                  ) : null}
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Your direct messages share the bot’s Home Chat history. Groups and other
                      members are separate. The agent can use tools and may incur charges. Approvals
                      happen in Work Hub.
                    </T>
                  </p>
                  {method === "manual" ? (
                    <label className="block space-y-1">
                      <span>
                        {platform === "feishu" ? <T>App secret</T> : <T>Client Secret</T>}
                      </span>
                      <Input
                        type="password"
                        autoComplete="off"
                        value={secret}
                        onChange={(event) => setSecret(event.target.value)}
                      />
                    </label>
                  ) : null}
                  {!effectiveBot ||
                  (method === "manual" && !appId.trim()) ||
                  (method === "manual" && !secret.trim()) ? (
                    <p className="text-xs text-muted-foreground">
                      <T>Choose a bot and fill in the required fields to continue.</T>
                    </p>
                  ) : null}
                  <Button
                    disabled={
                      busy ||
                      !effectiveBot ||
                      (method === "manual" && !appId.trim()) ||
                      (method === "manual" && !secret.trim())
                    }
                    onClick={() => {
                      if (!effectiveBot) return;
                      if (platform === "feishu" && method === "quick") {
                        quickAttempt.current = {
                          botId: effectiveBot,
                          existing: new Set(snapshot?.channels.map((channel) => channel.id) ?? []),
                        };
                      }
                      void run({
                        action: "begin",
                        platform,
                        botId: effectiveBot,
                        ownerAgent: true,
                        ...(platform === "feishu" && method === "quick"
                          ? { quickConnect: true }
                          : {}),
                        ...(method === "manual" ? { appId: appId.trim() } : {}),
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
                      {setup.platform === "dingtalk" ? (
                        <T>DingTalk Client ID</T>
                      ) : (
                        <T>Feishu App ID</T>
                      )}
                      : {setup.appId}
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
                  {!setup.reactionsOnly &&
                  (setup.status === "waiting" || setup.status === "confirm") ? (
                    <div className="space-y-3 rounded-lg border p-4">
                      {setup.status === "waiting" ? (
                        <>
                          <p>
                            {setup.platform === "dingtalk" ? (
                              <T>Send this exact text to the bot in a DingTalk direct message:</T>
                            ) : (
                              <T>Send this exact text to the bot in a Feishu direct message:</T>
                            )}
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
                                void run({
                                  action: "confirm",
                                  setupId: setup.id,
                                  code: code.trim(),
                                })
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
                      {setup.reactionsOnly ? (
                        <T>This setup expired. Cancel and start again.</T>
                      ) : setup.platform === "feishu" ? (
                        <T>
                          This setup expired. Cancel and scan again to choose an existing app or
                          create one.
                        </T>
                      ) : (
                        <T>This setup expired. Cancel and start again.</T>
                      )}
                    </p>
                  ) : setup.status === "failed" ? (
                    <div className="space-y-2">
                      <p className="text-muted-foreground">
                        {setup.reactionsOnly ? (
                          <T>The request could not be completed. Please try again.</T>
                        ) : setup.platform === "dingtalk" ? (
                          <T>
                            Check that the DingTalk internal app is published and Stream mode is
                            enabled, then try again.
                          </T>
                        ) : (
                          <T>
                            Check that the Feishu app is published and has direct-message
                            permissions, then try again.
                          </T>
                        )}
                      </p>
                      {!setup.reactionsOnly ? (
                        <Button
                          variant="outline"
                          disabled={busy}
                          onClick={() => void run({ action: "reset", setupId: setup.id })}
                        >
                          <T>Try again</T>
                        </Button>
                      ) : null}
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
          </DialogPanel>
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
function ChannelCardWithDrafts(
  props: Omit<
    ComponentProps<typeof ChannelCard>,
    "drafts" | "setDrafts" | "invalidateWriteAttempt"
  >,
) {
  const [drafts, setDrafts] = useState<HandoffDrafts>({ note: "", reply: "" });
  const attempts = useRef<
    Partial<Record<"note" | "reply", { text: string; commandId: string; revision: number }>>
  >({});

  async function run(input: BotMessagingInput) {
    const submitted = input.action === "write" ? drafts[input.kind] : null;
    if (input.action === "write" && attempts.current[input.kind]?.text !== input.text) {
      delete attempts.current[input.kind];
    }
    let attempt = null;
    if (input.action === "write") {
      attempt = attempts.current[input.kind] ?? {
        text: input.text,
        commandId: input.commandId,
        revision: input.revision,
      };
      attempts.current[input.kind] = attempt;
    }
    const saved = await props.run(
      input.action === "write" && attempt
        ? { ...input, commandId: attempt.commandId, revision: attempt.revision }
        : input,
    );
    if (saved && input.action === "write" && attempts.current[input.kind] === attempt) {
      delete attempts.current[input.kind];
      setDrafts((current) =>
        current[input.kind] === submitted ? { ...current, [input.kind]: "" } : current,
      );
    }
    return saved;
  }

  return (
    <ChannelCard
      key={JSON.stringify([props.channel.revision, props.channel.modelRevision, props.endpoints])}
      {...props}
      run={run}
      drafts={drafts}
      setDrafts={setDrafts}
      invalidateWriteAttempt={(kind) => {
        delete attempts.current[kind];
      }}
    />
  );
}

function ChannelCard({
  channel,
  environmentId,
  botName,
  endpoints,
  bots,
  commands,
  busy,
  setupPending,
  reactionFinished,
  authorizeReactions,
  run,
  openThread,
  drafts,
  setDrafts,
  invalidateWriteAttempt,
}: {
  channel: BotMessagingChannel;
  environmentId: EnvironmentId;
  botName: string;
  endpoints: BotMessagingSnapshot["endpoints"];
  bots: readonly BotProfile[];
  commands: ReturnType<typeof useBotCommands>;
  busy: boolean;
  setupPending: boolean;
  reactionFinished: boolean;
  authorizeReactions: () => void;
  run: (input: BotMessagingInput) => Promise<boolean>;
  openThread: () => void;
  drafts: HandoffDrafts;
  setDrafts: ComponentProps<typeof BotMessagingOwnerPanel>["setDrafts"];
  invalidateWriteAttempt: ComponentProps<typeof BotMessagingOwnerPanel>["invalidateWriteAttempt"];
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
    channel.modelRevision ?? 0,
  ]);
  const target = { channelId: channel.id, revision: channel.revision };
  return (
    <div className="space-y-4 border-b p-4 last:border-0">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="font-medium">
            {channel.platform === "dingtalk" ? (
              <T>DingTalk</T>
            ) : channel.platform === "feishu" ? (
              <T>Feishu</T>
            ) : (
              <T>Weixin</T>
            )}{" "}
            · {botName}
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">
            {channel.appId} · {channel.sender}
          </p>
        </div>
        <span className="rounded-full bg-muted px-2 py-1 text-xs font-medium">
          <T>Connection status</T>: <ChannelStatus status={channel.status} />
        </span>
      </div>
      {channel.awaitingFirstMessage ? (
        channel.status === "disabled" ? null : (
          <p className="text-sm">
            <T>Welcome message sent. Reply in Feishu to test receiving messages.</T>
          </p>
        )
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>Last verified</T>: {new Date(channel.verifiedAt).toLocaleString()}
        </p>
      )}
      {!channel.awaitingFirstMessage && channel.ownerAgent ? (
        <p className="text-sm">
          <T>
            Your direct messages use this bot’s Home Chat. Messages sent from Work Hub are not
            automatically forwarded here.
          </T>
        </p>
      ) : null}
      {channel.platform === "feishu" && channel.reactionPermissionMissing ? (
        <p role="status" className="text-sm text-muted-foreground">
          <T>Feishu needs permission for reactions. Text messages are unaffected.</T>
        </p>
      ) : null}
      {reactionFinished ? (
        <p role="status" className="text-sm text-muted-foreground">
          <T>Send your next direct message to test reactions.</T>
        </p>
      ) : null}
      {!channel.awaitingFirstMessage && channel.ownerAgent ? (
        channel.threadId ? (
          <Button size="sm" onClick={openThread}>
            <T>Open Home Chat</T>
          </Button>
        ) : (
          <p className="text-xs text-muted-foreground">
            <T>Home Chat will be available after your first message.</T>
          </p>
        )
      ) : null}
      {channel.platform === "feishu" &&
      channel.reactionPermissionMissing &&
      channel.ownerAgent &&
      !channel.awaitingFirstMessage &&
      channel.status !== "disabled" &&
      channel.status !== "paused" ? (
        <Button
          size="sm"
          variant="outline"
          disabled={busy || setupPending}
          onClick={authorizeReactions}
        >
          <T>Authorize Feishu reactions</T>
        </Button>
      ) : null}
      {!channel.awaitingFirstMessage && channel.access.some((item) => item.state === "pending") ? (
        <AccessSection channel={channel} environmentId={environmentId} busy={busy} run={run} />
      ) : null}
      <details className="rounded-lg border p-3">
        <summary className="cursor-pointer font-medium">
          <T>Manage channel</T>
          {channel.owner.deviceRequest ? (
            <>
              {" "}
              · <T>Device request</T>
            </>
          ) : null}
          {channel.owner.draft ? (
            <>
              {" "}
              · <T>Review bot draft</T>
            </>
          ) : null}
        </summary>
        <div className="mt-3 space-y-4">
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void run({
                  action: channel.status === "disabled" ? "enable" : "disable",
                  ...target,
                })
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
            {!channel.awaitingFirstMessage ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || channel.status === "disabled"}
                onClick={() => void run({ action: "test", ...target })}
              >
                <T>Test direct message</T>
              </Button>
            ) : null}
            {!channel.awaitingFirstMessage && !channel.ownerAgent && channel.threadId ? (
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
          {!channel.awaitingFirstMessage ? (
            <>
              <div className="space-y-2 rounded-lg border p-3">
                <label className="flex items-start gap-2">
                  <Checkbox
                    checked={channel.ownerAgent === true}
                    disabled={
                      busy ||
                      channel.owner.human ||
                      channel.status === "disabled" ||
                      channel.status === "paused"
                    }
                    onCheckedChange={(checked) =>
                      void run({
                        action: "owner-agent",
                        ...target,
                        ownerRevision: channel.owner.revision,
                        enabled: checked === true,
                      })
                    }
                  />
                  <span className="font-medium">
                    <T>Use the bot’s agent for my direct messages</T>
                  </span>
                </label>
                <p className="text-xs text-muted-foreground">
                  {channel.model ? (
                    <>
                      <T>When off, your direct messages use the configured text-only API.</T>{" "}
                      {channel.model.instanceId} · {channel.model.model}
                    </>
                  ) : (
                    <T>When off, there are no replies unless a text-only API is configured.</T>
                  )}
                </p>
                {channel.owner.human ? (
                  <p className="text-xs text-muted-foreground">
                    <T>Resume the bot to change this setting.</T>
                  </p>
                ) : null}
              </div>
              <details className="rounded-lg border p-3">
                <summary className="cursor-pointer font-medium">
                  <T>Owner direct messages</T>
                  {channel.owner.deviceRequest ? (
                    <>
                      {" "}
                      · <T>Device request</T>
                    </>
                  ) : null}
                  {channel.owner.draft ? (
                    <>
                      {" "}
                      · <T>Review bot draft</T>
                    </>
                  ) : null}
                </summary>
                <BotMessagingOwnerPanel
                  key={`${channel.id}:${channel.revision}:${channel.owner.revision}`}
                  channel={channel}
                  environmentId={environmentId}
                  bots={bots}
                  commands={commands}
                  busy={busy}
                  run={run}
                  drafts={drafts}
                  setDrafts={setDrafts}
                  invalidateWriteAttempt={invalidateWriteAttempt}
                />
              </details>
              {!channel.access.some((item) => item.state === "pending") ? (
                <details>
                  <summary className="cursor-pointer font-medium">
                    <T>Access requests</T>
                  </summary>
                  <div className="mt-2">
                    <AccessSection
                      channel={channel}
                      environmentId={environmentId}
                      busy={busy}
                      run={run}
                    />
                  </div>
                </details>
              ) : null}
              {channel.ownerAgent ? (
                <p className="text-xs text-muted-foreground">
                  <T>Files are not supported in agent mode.</T>
                </p>
              ) : channel.platform === "feishu" ? (
                <div className="space-y-2 rounded-lg border p-3 text-xs">
                  <label className="flex items-start gap-2">
                    <Checkbox
                      checked={channel.media}
                      disabled={busy}
                      onCheckedChange={(checked) =>
                        void run({
                          action: "media",
                          ...target,
                          expectedEnabled: channel.media,
                          enabled: checked === true,
                        })
                      }
                    />
                    <span>
                      <T>Allow private Feishu images and files</T>
                    </span>
                  </label>
                  <p className="text-muted-foreground">
                    <T>
                      Off by default. An administrator must grant im:message:readonly for media.
                      Images and files up to 2 MiB appear in the thread only. Audio is not
                      processed; send text instead.
                    </T>
                  </p>
                </div>
              ) : null}
              <details className="rounded-lg border p-3">
                <summary className="cursor-pointer font-medium">
                  <T>Text-only replies</T> · {channel.model ? <T>On</T> : <T>Off</T>}
                </summary>
                <div className="mt-3 space-y-3">
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Text-only replies are for authorized members and assistants, and for your
                      direct messages when the bot’s agent is off. Text is sent to the selected API
                      and may cost money. This model cannot use tools.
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
                        <T>No text-only API is configured.</T>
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
                      onCheckedChange={(checked) =>
                        setConsent(checked === true ? consentKey : null)
                      }
                    />
                    <span>
                      <T>
                        I agree to send message text to this API and understand that charges may
                        apply.
                      </T>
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
                            modelRevision: channel.modelRevision ?? 0,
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
                        onClick={() =>
                          void run({
                            action: "configure",
                            ...target,
                            modelRevision: channel.modelRevision ?? 0,
                            model: null,
                          })
                        }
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
                          <ActivityStatus state={entry.state} /> ·{" "}
                          {new Date(entry.at).toLocaleString()}
                        </span>
                        {entry.retryable ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() =>
                              void run({ action: "resend", ...target, deliveryId: entry.id })
                            }
                          >
                            <T>Resend</T>
                          </Button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </details>
              ) : null}
            </>
          ) : null}
        </div>
      </details>
    </div>
  );
}

function AccessSection({
  channel,
  environmentId,
  busy,
  run,
}: {
  channel: BotMessagingChannel;
  environmentId: EnvironmentId;
  busy: boolean;
  run: (input: BotMessagingInput) => Promise<boolean>;
}) {
  const rows = [...channel.access].sort(
    (a, b) => Number(b.kind === "group") - Number(a.kind === "group"),
  );
  const pending = rows.filter((item) => item.state === "pending");
  const other = rows.filter((item) => item.state !== "pending");
  const renderRow = (item: BotMessagingAccess) => (
    <AccessRow
      key={`${item.id}:${item.revision}`}
      item={item}
      channel={channel}
      environmentId={environmentId}
      busy={busy}
      run={run}
      groupAllowed={
        item.kind !== "member" ||
        channel.access.some(
          (group) =>
            group.kind === "group" && group.chatId === item.chatId && group.state === "allowed",
        )
      }
    />
  );
  return (
    <div className="space-y-3 rounded-lg border p-3">
      <div>
        <h4 className="font-medium">
          <T>Access requests</T> ·{" "}
          {channel.access.filter((item) => item.state === "pending").length}
        </h4>
        <p className="mt-1 text-xs text-muted-foreground">
          <T>
            Approve a group first, then each member. Non-owners must mention the bot in a group or
            send /request in a direct message. Replies are text-only, without tools. High-risk
            approvals cannot be made through messaging.
          </T>
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          <T>
            These are platform IDs; names are not verified. Confirm identities independently before
            granting access.
          </T>
        </p>
        {channel.platform === "feishu" ? (
          <p className="mt-1 text-xs text-muted-foreground">
            <T>For group mentions, an administrator must grant im:message.group_at_msg:readonly.</T>
          </p>
        ) : null}
      </div>
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No access requests.</T>
        </p>
      ) : (
        <>
          <div className="divide-y">{pending.map(renderRow)}</div>
          {other.length ? (
            <details>
              <summary className="cursor-pointer text-xs font-medium">
                <T>Other access</T> · {other.length}
              </summary>
              <div className="mt-2 divide-y">{other.map(renderRow)}</div>
            </details>
          ) : null}
        </>
      )}
    </div>
  );
}

function AccessRow({
  item,
  channel,
  environmentId,
  busy,
  run,
  groupAllowed,
}: {
  item: BotMessagingAccess;
  channel: BotMessagingChannel;
  environmentId: EnvironmentId;
  busy: boolean;
  run: (input: BotMessagingInput) => Promise<boolean>;
  groupAllowed: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const [duration, setDuration] = useState<"once" | "day" | "week" | "always">("once");
  const [limit, setLimit] = useState("1");
  const dailyLimit = Number(limit);
  const validLimit = Number.isInteger(dailyLimit) && dailyLimit >= 1 && dailyLimit <= 100;
  function decide(decision: "once" | "day" | "week" | "always" | "deny" | "block" | "unblock") {
    void run({
      action: "access",
      channelId: channel.id,
      revision: channel.revision,
      accessId: item.id,
      accessRevision: item.revision,
      decision,
      dailyLimit: decision === "once" ? 1 : validLimit ? dailyLimit : 1,
    });
  }
  return (
    <div className="space-y-2 py-3 text-xs first:pt-0 last:pb-0">
      <div className="flex flex-wrap justify-between gap-2 font-medium">
        <span>
          {item.kind === "group" ? (
            <T>Group</T>
          ) : item.kind === "member" ? (
            <T>Group member</T>
          ) : (
            <T>Direct message</T>
          )}{" "}
          · <AccessState state={item.state} />
        </span>
        {item.state === "allowed" && item.kind !== "group" ? (
          <span>
            {item.duration === "once" ? (
              <T>Requests remaining</T>
            ) : (
              <T>Requests remaining today (UTC)</T>
            )}
            : {item.remaining}
          </span>
        ) : null}
      </div>
      <p className="break-all text-muted-foreground">
        <T>Chat ID</T>: {item.chatId}
        {item.senderId ? (
          <>
            {" "}
            · <T>Sender ID</T>: {item.senderId}
          </>
        ) : null}
      </p>
      {item.state === "allowed" && item.duration ? (
        <p className="text-muted-foreground">
          <T>Access duration</T>: <AccessDuration duration={item.duration} />
        </p>
      ) : null}
      {!groupAllowed && item.state !== "blocked" ? (
        <p className="text-muted-foreground">
          <T>Approve this group before its members.</T>
        </p>
      ) : null}
      {item.state !== "blocked" && item.state !== "allowed" ? (
        item.kind === "group" ? (
          <div className="space-y-2">
            <p className="text-muted-foreground">
              <T>
                Group access is always on until revoked. Each member must be approved separately.
                Revoking the group resets member access and stops their existing work.
              </T>
            </p>
            <Button size="sm" disabled={busy} onClick={() => decide("always")}>
              <T>Approve group</T>
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap items-end gap-2">
            <label className="space-y-1">
              <span className="block">
                <T>Access duration</T>
              </span>
              <Select
                value={duration}
                items={{
                  once: gt`One request`,
                  day: gt`One day`,
                  week: gt`One week`,
                  always: gt`Always`,
                }}
                onValueChange={(value) => {
                  if (value === "once" || value === "day" || value === "week" || value === "always")
                    setDuration(value);
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="once">
                    <T>One request</T>
                  </SelectItem>
                  <SelectItem value="day">
                    <T>One day</T>
                  </SelectItem>
                  <SelectItem value="week">
                    <T>One week</T>
                  </SelectItem>
                  <SelectItem value="always">
                    <T>Always</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            </label>
            {duration !== "once" ? (
              <label className="w-36 space-y-1">
                <span className="block">
                  <T>Requests per UTC day</T>
                </span>
                <Input
                  type="number"
                  min={1}
                  max={100}
                  value={limit}
                  onChange={(event) => setLimit(event.target.value)}
                />
              </label>
            ) : null}
            <Button
              size="sm"
              disabled={busy || !groupAllowed || (duration !== "once" && !validLimit)}
              onClick={() => decide(duration)}
            >
              <T>Approve</T>
            </Button>
          </div>
        )
      ) : null}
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
        {item.state === "allowed" ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => decide("deny")}>
            <T>Revoke</T>
          </Button>
        ) : item.state === "pending" ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => decide("deny")}>
            <T>Deny</T>
          </Button>
        ) : null}
        {item.kind !== "group" ? (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => decide(item.state === "blocked" ? "unblock" : "block")}
          >
            {item.state === "blocked" ? <T>Unblock</T> : <T>Block</T>}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function AccessState({ state }: { state: BotMessagingAccess["state"] }) {
  switch (state) {
    case "pending":
      return <T>Pending</T>;
    case "allowed":
      return <T>Allowed</T>;
    case "denied":
      return <T>Denied</T>;
    case "blocked":
      return <T>Blocked</T>;
    case "expired":
      return <T>Expired</T>;
  }
}
function AccessDuration({ duration }: { duration: NonNullable<BotMessagingAccess["duration"]> }) {
  switch (duration) {
    case "once":
      return <T>One request</T>;
    case "day":
      return <T>One day</T>;
    case "week":
      return <T>One week</T>;
    case "always":
      return <T>Always</T>;
  }
}
