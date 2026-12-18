import type {
  BotCoordination,
  BotId,
  BotProfile,
  BotRemoteOutgoing,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { BotIcon, ChevronRightIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useBotCommands } from "./botCommands";
import { BotHandoff } from "./BotHandoff";
import { createRetryableItemCommand } from "./retryableItemCommand";

type Snapshot = {
  coordination: BotCoordination;
  bots: readonly BotProfile[];
  outgoing: readonly BotRemoteOutgoing[] | null;
};

export function BotCoordinator({
  environmentId,
  threadId,
  projectId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  projectId: ProjectId;
}) {
  const commands = useBotCommands(environmentId);
  const navigate = useNavigate();
  const gt = useGT();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [editRevision, setEditRevision] = useState<BotCoordination["revision"] | null>(null);
  const [selected, setSelected] = useState<BotId | null>(null);
  const [busy, setBusy] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffSource, setHandoffSource] = useState<BotId | null>(null);
  const [handoffCommand] = useState(createRetryableItemCommand);
  const [reload, setReload] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- load only while the user is choosing a coordinator and follow revisions while the dialog is open
  useEffect(() => {
    if (!open) return;
    let active = true;
    let sequence = reload;
    const load = () => {
      sequence = sequence + 1;
      const request = sequence;
      void Promise.all([
        commands.coordination({ threadId }),
        commands.list(),
        commands.threadBindings({ threadIds: [threadId] }),
        commands.canRemote
          ? commands.remote({ type: "read" }).catch(() => null)
          : Promise.resolve(null),
      ]).then(
        ([coordination, bots, bindings, remote]) => {
          if (!active || request !== sequence) return;
          if (bindings.some((binding) => binding.role !== "coordinator")) {
            setSnapshot(null);
            setError(gt`This conversation cannot be handed off to a bot.`);
            return;
          }
          setSnapshot({ coordination, bots, outgoing: remote?.outgoing ?? null });
          setEditRevision((value) => value ?? coordination.revision);
        },
        (reason: unknown) => {
          if (!active || request !== sequence) return;
          setSnapshot(null);
          setError(reason instanceof Error ? reason.message : gt`Could not load bot coordination.`);
        },
      );
    };
    const unsubscribe = commands.watch(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [commands, threadId, reload, open, gt]);

  const eligible = snapshot?.coordination.eligibleBotIds;
  const available = eligible
    ? (snapshot?.bots.filter(
        (bot) => !bot.paused && bot.archivedAt === undefined && eligible.includes(bot.id),
      ) ?? [])
    : [];
  const ungranted = eligible
    ? (snapshot?.bots.filter(
        (bot) => !bot.paused && bot.archivedAt === undefined && !eligible.includes(bot.id),
      ) ?? [])
    : [];
  const current = available.find((bot) => bot.id === snapshot?.coordination.botId);
  const chosen = available.find((bot) => bot.id === selected);
  const stale = snapshot !== null && editRevision !== snapshot.coordination.revision;
  const pendingOffers =
    snapshot?.outgoing?.filter(
      (entry) =>
        entry.originThreadId === threadId &&
        ["queued", "uncertain", "pending", "stopping"].includes(entry.state),
    ) ?? [];
  const blockingOffers = pendingOffers.some((entry) => entry.state !== "stopping");

  async function apply(botId: BotId | null) {
    if (
      !snapshot ||
      busy ||
      !commands.canCoordinate ||
      editRevision === null ||
      stale ||
      (botId !== null && chosen?.id !== botId)
    )
      return;
    setBusy(true);
    setError(null);
    try {
      await commands.coordinate({ threadId, botId, expectedRevision: editRevision });
      setOpen(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : gt`Could not update bot coordination.`);
      setReload((value) => value + 1);
    }
    setBusy(false);
  }

  return (
    <div data-thread-details-block>
      <ThreadDetailsSection
        headingId="bot-coordinator-heading"
        title={gt`Coordinator`}
        separated={false}
      >
        <div>
          <ThreadDetailsControl
            part="row"
            disabled={!commands.canCoordinate}
            onClick={() => {
              setSnapshot(null);
              setError(null);
              setEditRevision(null);
              setSelected(null);
              setHandoffOpen(false);
              setHandoffSource(null);
              setOpen(true);
            }}
          >
            <BotIcon />
            <span className="flex-1 text-left">
              <T>Hand off to bot</T>
            </span>
            <ChevronRightIcon />
          </ThreadDetailsControl>
        </div>
      </ThreadDetailsSection>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) setOpen(next);
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              {handoffOpen ? <T>Hand off to another device</T> : <T>Hand off to bot</T>}
            </DialogTitle>
            <DialogDescription>
              {handoffOpen ? (
                <T>
                  The other owner can consent to this offer. No conversation history is sent, and
                  consent does not start a worker. Coordination transfers only after this device
                  confirms the change.
                </T>
              ) : (
                <T>
                  Choose a bot to coordinate this conversation. The original conversation and its
                  history stay here. This will not send a message or stop any running work.
                </T>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3">
              {snapshot?.coordination.botId ? (
                <p className="text-sm text-muted-foreground">
                  {current ? (
                    <T>
                      Coordinated by <Var>{current.displayName}</Var>
                    </T>
                  ) : (
                    <T>Coordinator unavailable</T>
                  )}
                </p>
              ) : null}
              {snapshot?.coordination.remote ? (
                <p className="break-all text-sm text-muted-foreground">
                  <T>
                    Coordination transferred to <Var>{snapshot.coordination.remote.label}</Var> on
                    device <Var>{snapshot.coordination.remote.peerId}</Var>.
                  </T>{" "}
                  ({snapshot.coordination.remote.botId} /{" "}
                  {snapshot.coordination.remote.publicationId})
                </p>
              ) : null}
              {pendingOffers.map((entry) => (
                <p key={entry.requestId} className="break-all text-sm text-muted-foreground">
                  {entry.state === "stopping" ? (
                    <>
                      <T>Stop awaiting confirmation</T> · {entry.targetLabel} · {entry.peerId}
                    </>
                  ) : (
                    <T>
                      Handoff offered to <Var>{entry.targetLabel}</Var> on device{" "}
                      <Var>{entry.peerId}</Var>. Coordination has not transferred; check remote
                      requests for status.
                    </T>
                  )}
                </p>
              ))}
              {handoffOpen && handoffSource && editRevision !== null ? (
                <BotHandoff
                  key={`${threadId}:${editRevision}`}
                  commands={commands}
                  command={handoffCommand}
                  threadId={threadId}
                  projectId={projectId}
                  sourceBotId={handoffSource}
                  revision={editRevision}
                  disabled={
                    busy ||
                    stale ||
                    current?.id !== handoffSource ||
                    !commands.canRemote ||
                    !commands.canCoordinate ||
                    !snapshot?.outgoing ||
                    blockingOffers
                  }
                />
              ) : !handoffOpen &&
                current &&
                editRevision !== null &&
                commands.canRemote &&
                !stale ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={
                    busy || !commands.canCoordinate || !snapshot?.outgoing || blockingOffers
                  }
                  onClick={() => {
                    setHandoffSource(current.id);
                    setHandoffOpen(true);
                  }}
                >
                  <T>Hand off to another device</T>
                </Button>
              ) : null}
              {current && commands.canRemote && snapshot?.outgoing === null ? (
                <p role="status" className="text-sm text-muted-foreground">
                  <T>Remote request status is unavailable. Reopen this dialog to try again.</T>
                </p>
              ) : null}
              {!handoffOpen ? (
                <>
                  <p className="text-sm text-muted-foreground">
                    <T>
                      The bot needs access to this project. Only active bots with project access can
                      be selected.
                    </T>
                  </p>
                  {snapshot && !eligible ? (
                    <p role="status" className="text-sm text-muted-foreground">
                      <T>
                        Project access information is unavailable. Update the server before choosing
                        a bot.
                      </T>
                    </p>
                  ) : null}
                  {snapshot && eligible ? (
                    <>
                      <Select value={selected} onValueChange={setSelected}>
                        <SelectTrigger size="sm" aria-label={gt`Choose a bot`}>
                          <SelectValue placeholder={gt`Choose a bot`}>
                            {chosen?.displayName ?? null}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {available.map((bot) => (
                            <SelectItem key={bot.id} value={bot.id}>
                              {bot.displayName}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                      {available.length === 0 ? (
                        <p className="text-sm text-muted-foreground">
                          <T>No active bots have access to this project.</T>
                        </p>
                      ) : null}
                      {ungranted.map((bot) => (
                        <ThreadDetailsControl
                          key={bot.id}
                          part="row"
                          onClick={() =>
                            void navigate({
                              to: "/bots",
                              search: {
                                env: environmentId,
                                section: "settings",
                                panel: "access",
                                bot: bot.id,
                              },
                            })
                          }
                        >
                          <span className="flex-1 text-left">
                            <T>
                              Set project access for <Var>{bot.displayName}</Var>
                            </T>
                          </span>
                          <ChevronRightIcon />
                        </ThreadDetailsControl>
                      ))}
                    </>
                  ) : null}
                </>
              ) : null}
              {!snapshot && !error ? (
                <p role="status" className="text-sm text-muted-foreground">
                  <T>Loading bot coordination…</T>
                </p>
              ) : null}
              {error ? (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              ) : null}
              {stale ? (
                <p role="alert" className="text-sm text-destructive">
                  <T>
                    Coordination changed. Close and reopen this dialog to review the latest state.
                  </T>
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            {!handoffOpen && (snapshot?.coordination.botId || snapshot?.coordination.remote) ? (
              <Button
                variant="outline"
                size="sm"
                disabled={busy || stale || !commands.canCoordinate}
                onClick={() => void apply(null)}
              >
                <T>Take back</T>
              </Button>
            ) : null}
            {handoffOpen ? (
              <Button variant="outline" size="sm" onClick={() => setHandoffOpen(false)}>
                <T>Back</T>
              </Button>
            ) : null}
            <DialogClose render={<Button variant="outline" size="sm" disabled={busy} />}>
              <T>Cancel</T>
            </DialogClose>
            {!handoffOpen ? (
              <Button
                size="sm"
                disabled={
                  busy ||
                  stale ||
                  !commands.canCoordinate ||
                  !chosen ||
                  chosen.id === snapshot?.coordination.botId
                }
                onClick={() => {
                  if (chosen) void apply(chosen.id);
                }}
              >
                <T>Confirm handoff</T>
              </Button>
            ) : null}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
