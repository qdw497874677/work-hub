import {
  BotId,
  ProjectId,
  type BotDetail,
  type BotProfile,
  type BotRemoteAction,
  type BotRemoteIncoming,
  type BotRemoteSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";
import { requestConfirmDialog } from "../../confirmDialog";
import { SettingsGroup } from "../settings/SettingsGroup";
import { SettingsSection } from "../settings/settingsLayout";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { createRetryableItemCommand } from "./retryableItemCommand";

type Project = { id: ProjectId; title: string };
type Act = (action: BotRemoteAction) => Promise<void>;

function shortId(id: string) {
  return id.length > 12 ? id.slice(-12) : id;
}

function botLabel(label: string, id: string) {
  return `${shortId(id)} · ${label}`;
}

function remoteLabel(label: string, botId: string, publicationId: string) {
  return `${shortId(botId)} / ${shortId(publicationId)} · ${label}`;
}

async function confirm(prompt: string) {
  return (await requestConfirmDialog(prompt)) ?? window.confirm(prompt);
}

export function BotRemotePanel({
  snapshot,
  bots,
  projects,
  canRemote,
  act,
  openThread,
  localThreads,
}: {
  snapshot: BotRemoteSnapshot;
  bots: readonly BotProfile[];
  projects: readonly Project[];
  canRemote: boolean;
  act: Act;
  openThread: (threadId: ThreadId) => void;
  localThreads: readonly ThreadId[];
}) {
  const gt = useGT();
  const [peerKey, setPeerKey] = useState("");
  const [sharingPeerKey, setSharingPeerKey] = useState("");
  const [source, setSource] = useState("");
  const [publishBot, setPublishBot] = useState("");
  const [target, setTarget] = useState("");
  const [project, setProject] = useState("");
  const [operation, setOperation] = useState<"consult" | "delegate">("consult");
  const [text, setText] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [queue, setQueue] = useState(false);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<"requests" | "sharing">("requests");
  const [error, setError] = useState<string | null>(null);
  const [sendCommand] = useState(createRetryableItemCommand);
  const peer = snapshot.peers.find((p) => JSON.stringify([p.peerId, p.authority]) === peerKey);
  const sharingPeer = snapshot.peers.find(
    (p) => JSON.stringify([p.peerId, p.authority]) === sharingPeerKey,
  );
  const targets = snapshot.directory.filter(
    (p) => p.peerId === peer?.peerId && p.authority === peer.authority,
  );
  const listing = targets.find((p) => p.publicationId === target);
  const activeBots = bots.filter((bot) => !bot.paused && !bot.archivedAt);
  const sourceBot = activeBots.find((bot) => bot.id === source);
  const destination = activeBots.find((bot) => bot.id === publishBot);
  const selectedProject = projects.find((p) => p.id === project);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setBusy(false);
  }
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant={view === "requests" ? "default" : "outline"}
          onClick={() => setView("requests")}
        >
          <T>Requests</T>
        </Button>
        <Button
          size="sm"
          variant={view === "sharing" ? "default" : "outline"}
          onClick={() => setView("sharing")}
        >
          <T>Sharing settings</T>
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {view === "requests" ? (
        <>
          <SettingsSection
            title={gt`Send a request`}
            description={gt`Send only the text below. A question does not authorize further delegation. Remote work does not appear in your local chat.`}
          >
            <div className="space-y-4 p-4">
              <div className="grid grid-cols-[minmax(0,1fr)] gap-3 sm:grid-cols-2">
                <label className="min-w-0 space-y-1 text-sm">
                  <span>
                    <T>Device</T>
                  </span>
                  <Select
                    value={peerKey}
                    onValueChange={(v) => {
                      setPeerKey(v ?? "");
                      setTarget("");
                      setQueue(false);
                    }}
                  >
                    <SelectTrigger className="min-w-0">
                      <SelectValue placeholder={gt`Choose a device`}>
                        {peer
                          ? `${peer.peerId} · ${peer.connected ? gt`Connected` : gt`Offline`}`
                          : null}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup className="max-w-[calc(100vw-2rem)] break-all">
                      {snapshot.peers.map((p) => (
                        <SelectItem
                          key={JSON.stringify([p.peerId, p.authority])}
                          value={JSON.stringify([p.peerId, p.authority])}
                        >
                          {p.peerId} · {p.connected ? <T>Connected</T> : <T>Offline</T>}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  {peer ? (
                    <span className="block break-all text-xs text-muted-foreground">
                      {peer.peerId}
                    </span>
                  ) : null}
                </label>
                <div className="flex min-w-0 items-end">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!canRemote || !peer || !peer.connected || busy}
                    onClick={() =>
                      peer &&
                      void run(() =>
                        act({ type: "refresh", peerId: peer.peerId, authority: peer.authority }),
                      )
                    }
                  >
                    <T>Refresh available bots</T>
                  </Button>
                </div>
                <label className="min-w-0 space-y-1 text-sm">
                  <span>
                    <T>From bot</T>
                  </span>
                  <Select value={source} onValueChange={(v) => setSource(v ?? "")}>
                    <SelectTrigger className="min-w-0">
                      <SelectValue placeholder={gt`Choose your bot`}>
                        {sourceBot ? botLabel(sourceBot.displayName, sourceBot.id) : null}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup className="max-w-[calc(100vw-2rem)] break-all">
                      {activeBots.map((b) => (
                        <SelectItem key={b.id} value={b.id}>
                          {botLabel(b.displayName, b.id)} ({b.id})
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  {sourceBot ? (
                    <span className="block break-all text-xs text-muted-foreground">
                      {sourceBot.id}
                    </span>
                  ) : null}
                </label>
                <label className="min-w-0 space-y-1 text-sm">
                  <span>
                    <T>To bot</T>
                  </span>
                  <Select
                    value={listing ? target : ""}
                    onValueChange={(v) => setTarget(v ?? "")}
                    disabled={!peer || targets.length === 0}
                  >
                    <SelectTrigger className="min-w-0">
                      <SelectValue placeholder={gt`Choose a published bot`}>
                        {listing
                          ? remoteLabel(listing.label, listing.botId, listing.publicationId)
                          : null}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup className="max-w-[calc(100vw-2rem)] break-all">
                      {targets.map((b) => (
                        <SelectItem key={b.publicationId} value={b.publicationId}>
                          {remoteLabel(b.label, b.botId, b.publicationId)} ({b.botId} /{" "}
                          {b.publicationId})
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  {listing ? (
                    <span className="block break-all text-xs text-muted-foreground">
                      {listing.botId} / {listing.publicationId}
                    </span>
                  ) : null}
                </label>
                <label className="min-w-0 space-y-1 text-sm">
                  <span>
                    <T>Request type</T>
                  </span>
                  <Select
                    value={operation}
                    onValueChange={(v) => {
                      if (v === "consult" || v === "delegate") setOperation(v);
                    }}
                  >
                    <SelectTrigger className="min-w-0">
                      <SelectValue>
                        {operation === "consult" ? gt`Ask a question` : gt`Delegate work`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="consult">
                        <T>Ask a question</T>
                      </SelectItem>
                      <SelectItem value="delegate">
                        <T>Delegate work</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </label>
              </div>
              <label className="block space-y-1 text-sm">
                <span>
                  <T>Request</T>
                </span>
                <Textarea value={text} maxLength={2000} onChange={(e) => setText(e.target.value)} />
              </label>
              {operation === "delegate" ? (
                <label className="block space-y-1 text-sm">
                  <span>
                    <T>Acceptance criteria</T>
                  </span>
                  <Textarea
                    value={acceptance}
                    maxLength={500}
                    onChange={(e) => setAcceptance(e.target.value)}
                  />
                </label>
              ) : null}
              {peer && !peer.connected ? (
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox checked={queue} onCheckedChange={setQueue} />
                  <T>Send when this device reconnects</T>
                </label>
              ) : null}
              <Button
                size="sm"
                disabled={
                  !canRemote ||
                  busy ||
                  !peer ||
                  !sourceBot ||
                  !listing ||
                  !text.trim() ||
                  (operation === "delegate" && !acceptance.trim()) ||
                  (!peer.connected && !queue)
                }
                onClick={() => {
                  if (!peer || !sourceBot || !listing) return;
                  void run(async () => {
                    if (
                      !(await confirm(
                        gt`Send this text to ${{ bot: remoteLabel(listing.label, listing.botId, listing.publicationId) }} on device ${{ device: peer.peerId }}?` +
                          `\n${listing.botId} / ${listing.publicationId}`,
                      ))
                    )
                      return;
                    await sendCommand.run(
                      {
                        type: "send" as const,
                        peerId: peer.peerId,
                        authority: peer.authority,
                        sourceBotId: sourceBot.id,
                        publicationId: listing.publicationId,
                        operation,
                        text: text.trim(),
                        acceptance: operation === "delegate" ? acceptance.trim() : null,
                        queueIfOffline: queue,
                      },
                      act,
                    );
                    setText("");
                    setAcceptance("");
                    setQueue(false);
                  });
                }}
              >
                <T>Send request</T>
              </Button>
            </div>
          </SettingsSection>
          <SettingsSection title={gt`Sent requests`}>
            {snapshot.outgoing.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">
                <T>No requests sent yet.</T>
              </p>
            ) : (
              snapshot.outgoing.map((entry) => (
                <div
                  key={JSON.stringify([entry.requestId, entry.digest])}
                  className="space-y-2 p-4"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 break-all text-sm font-medium">
                      {botLabel(entry.sourceLabel, entry.sourceBotId)} →{" "}
                      {remoteLabel(entry.targetLabel, entry.targetBotId, entry.publicationId)}
                    </span>
                    <Badge variant="outline" size="sm">
                      <RemoteState state={entry.state} />
                    </Badge>
                  </div>
                  <p className="break-all text-xs text-muted-foreground">
                    {entry.sourceBotId} → {entry.targetBotId} / {entry.publicationId}
                  </p>
                  <p className="break-all text-xs text-muted-foreground">{entry.peerId}</p>
                  <p className="whitespace-pre-wrap break-words text-sm">{entry.text}</p>
                  {entry.reply ? (
                    <div className="space-y-1">
                      <p className="text-xs font-medium">
                        <T>Returned summary</T>
                      </p>
                      <p className="whitespace-pre-wrap break-words text-sm">{entry.reply}</p>
                      <p className="text-xs text-muted-foreground">
                        <T>A returned summary is not acceptance.</T>
                      </p>
                    </div>
                  ) : null}
                  <div className="flex flex-wrap gap-2">
                    {entry.state === "completed" && entry.reply ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!canRemote || busy}
                        onClick={() =>
                          void run(async () => {
                            if (await confirm(gt`Accept this result?`))
                              await act({
                                type: "accept",
                                requestId: entry.requestId,
                                digest: entry.digest,
                              });
                          })
                        }
                      >
                        <T>Accept result</T>
                      </Button>
                    ) : null}
                    {entry.state === "uncertain" && entry.canRetry ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!canRemote || busy}
                        onClick={() =>
                          void run(async () => {
                            if (
                              await confirm(
                                gt`Retry the same request? Its delivery could not be confirmed.`,
                              )
                            )
                              await act({
                                type: "retry",
                                requestId: entry.requestId,
                                digest: entry.digest,
                              });
                          })
                        }
                      >
                        <T>Retry same request</T>
                      </Button>
                    ) : null}
                    {["queued", "uncertain", "pending", "running", "revoked-running"].includes(
                      entry.state,
                    ) ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!canRemote || busy}
                        onClick={() =>
                          void run(async () => {
                            if (
                              await confirm(
                                gt`Request to stop this work? A stop is not confirmed until the device responds.`,
                              )
                            )
                              await act({
                                type: "stop",
                                requestId: entry.requestId,
                                digest: entry.digest,
                              });
                          })
                        }
                      >
                        <T>Stop request</T>
                      </Button>
                    ) : null}
                  </div>
                  {entry.state === "uncertain" && entry.canRetry ? (
                    <p className="text-xs text-muted-foreground">
                      <T>
                        Delivery is unconfirmed. Retry is available only if the destination reports
                        the request is missing.
                      </T>
                    </p>
                  ) : null}
                </div>
              ))
            )}
          </SettingsSection>
          <SettingsSection title={gt`Received requests`}>
            {snapshot.incoming.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">
                <T>No requests received yet.</T>
              </p>
            ) : (
              snapshot.incoming.map((entry) => (
                <div
                  key={JSON.stringify([entry.peerId, entry.authority, entry.requestId])}
                  className="space-y-2 p-4"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 break-all text-sm font-medium">
                      {botLabel(entry.sourceLabel, entry.sourceBotId)} →{" "}
                      {remoteLabel(entry.targetLabel, entry.targetBotId, entry.publicationId)}
                    </span>
                    <Badge variant="outline" size="sm">
                      <RemoteState state={entry.state} />
                    </Badge>
                  </div>
                  <p className="break-all text-xs text-muted-foreground">
                    {entry.sourceBotId} → {entry.targetBotId} / {entry.publicationId}
                  </p>
                  <p className="break-all text-xs text-muted-foreground">{entry.peerId}</p>
                  <p className="whitespace-pre-wrap break-words text-sm">{entry.text}</p>
                  {entry.reply ? (
                    <div>
                      <p className="text-xs font-medium">
                        <T>Returned summary</T>
                      </p>
                      <p className="whitespace-pre-wrap break-words text-sm">{entry.reply}</p>
                    </div>
                  ) : null}
                  {entry.threadId && localThreads.includes(entry.threadId) ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => entry.threadId && openThread(entry.threadId)}
                    >
                      <T>Open conversation on this device</T>
                    </Button>
                  ) : null}
                </div>
              ))
            )}
          </SettingsSection>
        </>
      ) : (
        <SettingsSection
          title={gt`Sharing settings`}
          description={gt`Publish a bot to one device and project. Publication allows requests, not execution.`}
        >
          <div className="space-y-3 p-4">
            <div className="grid grid-cols-[minmax(0,1fr)] gap-3 sm:grid-cols-2">
              <label className="min-w-0 space-y-1 text-sm">
                <span>
                  <T>Device</T>
                </span>
                <Select value={sharingPeerKey} onValueChange={(v) => setSharingPeerKey(v ?? "")}>
                  <SelectTrigger className="min-w-0">
                    <SelectValue placeholder={gt`Choose a device`}>
                      {sharingPeer?.peerId}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup className="max-w-[calc(100vw-2rem)] break-all">
                    {snapshot.peers.map((p) => (
                      <SelectItem
                        key={JSON.stringify([p.peerId, p.authority])}
                        value={JSON.stringify([p.peerId, p.authority])}
                      >
                        {p.peerId} · {p.connected ? <T>Connected</T> : <T>Offline</T>}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                {sharingPeer ? (
                  <span className="block break-all text-xs text-muted-foreground">
                    {sharingPeer.peerId}
                  </span>
                ) : null}
              </label>
              <label className="min-w-0 space-y-1 text-sm">
                <span>
                  <T>Bot to publish</T>
                </span>
                <Select value={publishBot} onValueChange={(v) => setPublishBot(v ?? "")}>
                  <SelectTrigger className="min-w-0">
                    <SelectValue placeholder={gt`Choose your bot`}>
                      {destination ? botLabel(destination.displayName, destination.id) : null}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup className="max-w-[calc(100vw-2rem)] break-all">
                    {activeBots.map((b) => (
                      <SelectItem key={b.id} value={b.id}>
                        {botLabel(b.displayName, b.id)} ({b.id})
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                {destination ? (
                  <span className="block break-all text-xs text-muted-foreground">
                    {destination.id}
                  </span>
                ) : null}
              </label>
              <label className="min-w-0 space-y-1 text-sm">
                <span>
                  <T>Project</T>
                </span>
                <Select value={project} onValueChange={(v) => setProject(v ?? "")}>
                  <SelectTrigger className="min-w-0">
                    <SelectValue placeholder={gt`Choose a project`}>
                      {selectedProject ? botLabel(selectedProject.title, selectedProject.id) : null}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup className="max-w-[calc(100vw-2rem)] break-all">
                    {projects.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {botLabel(p.title, p.id)} ({p.id})
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                {selectedProject ? (
                  <span className="block break-all text-xs text-muted-foreground">
                    {selectedProject.id}
                  </span>
                ) : null}
              </label>
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={
                !canRemote ||
                busy ||
                !sharingPeer ||
                !destination ||
                !projects.some((p) => p.id === project)
              }
              onClick={() => {
                if (!sharingPeer || !destination) return;
                void run(async () => {
                  if (
                    await confirm(
                      gt`Publish ${{ bot: botLabel(destination.displayName, destination.id) }} to device ${{ device: sharingPeer.peerId }} for this project?` +
                        `\n${destination.id}\n${selectedProject?.title ?? project} (${project})`,
                    )
                  )
                    await act({
                      type: "publish",
                      peerId: sharingPeer.peerId,
                      authority: sharingPeer.authority,
                      botId: destination.id,
                      projectId: ProjectId.make(project),
                    });
                });
              }}
            >
              <T>Publish bot</T>
            </Button>
          </div>
          {snapshot.publications.map((p) => (
            <div
              key={p.publicationId}
              className="flex flex-wrap items-center justify-between gap-2 px-4 py-3"
            >
              <div className="min-w-0 text-sm">
                <p className="break-all">
                  {remoteLabel(p.label, p.botId, p.publicationId)} ·{" "}
                  {botLabel(
                    projects.find((project) => project.id === p.projectId)?.title ?? p.projectId,
                    p.projectId,
                  )}
                </p>
                <p className="break-all text-xs text-muted-foreground">
                  {p.botId} / {p.publicationId} / {p.projectId}
                </p>
                <p className="break-all text-xs text-muted-foreground">{p.peerId}</p>
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={!canRemote || busy}
                onClick={() =>
                  void run(async () => {
                    if (await confirm(gt`Unpublish this bot? Existing running work may continue.`))
                      await act({ type: "unpublish", publicationId: p.publicationId });
                  })
                }
              >
                <T>Unpublish</T>
              </Button>
            </div>
          ))}
          {snapshot.grants.map((g) => (
            <div
              key={g.grantId}
              className="flex flex-wrap items-center justify-between gap-2 px-4 py-3"
            >
              <div className="min-w-0 text-sm">
                <p className="break-all">
                  <T>Always allowed:</T> {botLabel(g.sourceLabel, g.sourceBotId)} ·{" "}
                  {(() => {
                    const publication = snapshot.publications.find(
                      (p) => p.publicationId === g.publicationId,
                    );
                    if (!publication) return g.publicationId;
                    const project = projects.find((p) => p.id === publication.projectId);
                    return `${remoteLabel(publication.label, publication.botId, publication.publicationId)} · ${botLabel(project?.title ?? publication.projectId, publication.projectId)}`;
                  })()}{" "}
                  · {g.operation === "consult" ? <T>Ask a question</T> : <T>Delegate work</T>}
                </p>
                <p className="break-all text-xs text-muted-foreground">
                  {g.sourceBotId} / {g.publicationId}
                </p>
                <p className="break-all text-xs text-muted-foreground">{g.peerId}</p>
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={!canRemote || busy}
                onClick={() =>
                  void run(async () => {
                    if (await confirm(gt`Revoke this permission? Running work may continue.`))
                      await act({ type: "revoke", grantId: g.grantId });
                  })
                }
              >
                <T>Revoke</T>
              </Button>
            </div>
          ))}
        </SettingsSection>
      )}
    </div>
  );
}

function RemoteState({ state }: { state: BotRemoteSnapshot["outgoing"][number]["state"] }) {
  switch (state) {
    case "queued":
      return <T>Queued for reconnect</T>;
    case "uncertain":
      return <T>Delivery unconfirmed</T>;
    case "stopping":
      return <T>Stop awaiting confirmation</T>;
    case "pending":
      return <T>Waiting for owner approval</T>;
    case "running":
      return <T>Running</T>;
    case "completed":
      return <T>Result ready for review</T>;
    case "accepted":
      return <T>Accepted</T>;
    case "stopped":
      return <T>Stopped</T>;
    case "failed":
      return <T>Failed</T>;
    case "denied":
      return <T>Denied</T>;
    case "revoked":
      return <T>Permission revoked</T>;
    case "revoked-running":
      return (
        <>
          <T>Permission revoked</T> · <T>Running</T>
        </>
      );
  }
}

export function BotRemoteApprovals({
  incoming,
  bots,
  projects,
  canRemote,
  act,
  detail,
}: {
  incoming: readonly BotRemoteIncoming[];
  bots: readonly BotProfile[];
  projects: readonly Project[];
  canRemote: boolean;
  act: Act;
  detail: (botId: BotId) => Promise<BotDetail>;
}) {
  const gt = useGT();
  if (incoming.length === 0) return null;
  return (
    <SettingsSection title={gt`Remote requests`} variant="plain">
      <div className="space-y-3">
        {incoming.map((entry) => (
          <BotRemoteApproval
            key={JSON.stringify([entry.peerId, entry.authority, entry.requestId])}
            entry={entry}
            bot={bots.find((b) => b.id === entry.targetBotId)}
            project={projects.find((p) => p.id === entry.projectId)}
            canRemote={canRemote}
            act={act}
            detail={detail}
          />
        ))}
      </div>
    </SettingsSection>
  );
}

function BotRemoteApproval({
  entry,
  bot,
  project,
  canRemote,
  act,
  detail,
}: {
  entry: BotRemoteIncoming;
  bot: BotProfile | undefined;
  project: Project | undefined;
  canRemote: boolean;
  act: Act;
  detail: (botId: BotId) => Promise<BotDetail>;
}) {
  const gt = useGT();
  const [profile, setProfile] = useState<BotDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- load current local project permission for owner review
  useEffect(() => {
    let active = true;
    void detail(entry.targetBotId)
      .then((d) => {
        if (active) setProfile(d);
      })
      .catch((e: unknown) => {
        if (active) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [detail, entry.targetBotId]);
  const grant = profile?.grants.find((g) => g.projectId === entry.projectId);
  async function decide(decision: "deny" | "once" | "always") {
    setBusy(true);
    setError(null);
    try {
      if (
        decision !== "always" ||
        (await confirm(
          gt`Always allow this bot on this device to make this type of request for this project? You can revoke this permission later.`,
        ))
      )
        await act({
          type: "decide",
          peerId: entry.peerId,
          authority: entry.authority,
          requestId: entry.requestId,
          digest: entry.digest,
          decision,
        });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setBusy(false);
  }
  return (
    <SettingsGroup divided={false}>
      <div className="space-y-3 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="min-w-0 break-all text-sm font-semibold">
            {botLabel(entry.sourceLabel, entry.sourceBotId)} →{" "}
            {remoteLabel(entry.targetLabel, entry.targetBotId, entry.publicationId)}
          </h3>
          <Badge variant="warning" size="sm">
            <T>Owner approval required</T>
          </Badge>
        </div>
        <p className="break-all text-xs text-muted-foreground">
          {entry.sourceBotId} → {entry.targetBotId} / {entry.publicationId}
        </p>
        <dl className="grid grid-cols-[minmax(0,1fr)] gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
          <dt className="text-muted-foreground">
            <T>Device ID</T>
          </dt>
          <dd className="break-all">{entry.peerId}</dd>
          <dt className="text-muted-foreground">
            <T>Project</T>
          </dt>
          <dd className="break-all">
            {project?.title ?? entry.projectId} ({entry.projectId})
          </dd>
          <dt className="text-muted-foreground">
            <T>Source bot ID</T>
          </dt>
          <dd className="break-all">{entry.sourceBotId}</dd>
          <dt className="text-muted-foreground">
            <T>Target bot ID</T>
          </dt>
          <dd className="break-all">{entry.targetBotId}</dd>
          <dt className="text-muted-foreground">
            <T>Request type</T>
          </dt>
          <dd>{entry.operation === "consult" ? <T>Ask a question</T> : <T>Delegate work</T>}</dd>
          <dt className="text-muted-foreground">
            <T>Model</T>
          </dt>
          <dd className="break-all">
            {
              (
                profile?.bot.policy?.workerModel ??
                profile?.bot.modelSelection ??
                bot?.modelSelection
              )?.instanceId
            }{" "}
            ·{" "}
            {profile?.bot.policy?.workerModel?.model ??
              profile?.bot.modelSelection.model ??
              bot?.modelSelection.model ??
              gt`Unavailable`}
          </dd>
          <dt className="text-muted-foreground">
            <T>Mode and project access</T>
          </dt>
          <dd>
            {profile ? (
              <>
                {profile.bot.runtimeMode} · {grant?.mode ?? gt`No access`}
              </>
            ) : (
              <T>Loading…</T>
            )}
          </dd>
        </dl>
        <div>
          <p className="text-xs font-medium">
            <T>Request</T>
          </p>
          <p className="whitespace-pre-wrap break-words text-sm">{entry.text}</p>
        </div>
        {entry.acceptance ? (
          <div>
            <p className="text-xs font-medium">
              <T>Acceptance criteria</T>
            </p>
            <p className="whitespace-pre-wrap break-words text-sm">{entry.acceptance}</p>
          </div>
        ) : null}
        <p className="text-xs text-muted-foreground">
          <T>
            Only a result summary is returned to the other device. Always allow applies to this
            device, source bot, project and request type; it can be revoked in sharing settings.
          </T>
        </p>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!canRemote || busy}
            onClick={() => void decide("deny")}
          >
            <T>Deny</T>
          </Button>
          <Button
            size="sm"
            disabled={!canRemote || busy || !profile || !grant}
            onClick={() => void decide("once")}
          >
            <T>Allow once</T>
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!canRemote || busy || !profile || !grant}
            onClick={() => void decide("always")}
          >
            <T>Always allow</T>
          </Button>
        </div>
      </div>
    </SettingsGroup>
  );
}
