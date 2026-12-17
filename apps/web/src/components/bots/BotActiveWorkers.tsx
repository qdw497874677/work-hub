import {
  CommandId,
  type BotActiveWorker,
  type BotId,
  type BotWorkId,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T } from "gt-react";
import { useEffect, useState } from "react";
import { randomUUID } from "~/lib/utils";
import { Button } from "../ui/button";
import { useBotCommands } from "./botCommands";

export function BotActiveWorkers({
  environmentId,
  botId,
  workId,
  initialWorkers,
  verified = true,
  onOpenThread,
}: {
  environmentId: EnvironmentId;
  botId: BotId;
  workId?: BotWorkId;
  initialWorkers?: readonly BotActiveWorker[];
  verified?: boolean;
  onOpenThread?: (threadId: ThreadId) => void;
}) {
  const commands = useBotCommands(environmentId),
    navigate = useNavigate();
  const [workers, setWorkers] = useState<readonly BotActiveWorker[] | null>(null);
  const [error, setError] = useState<string | null>(null),
    [busy, setBusy] = useState(false);
  const [stopRequested, setStopRequested] = useState<ReadonlySet<string>>(new Set());
  const suppliedWorkers = initialWorkers !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep active run impact synced to server revisions
  useEffect(() => {
    if (suppliedWorkers) return;
    let active = true,
      sequence = 0;
    const load = () => {
      sequence = sequence + 1;
      const n = sequence;
      void commands
        .activeWorkers({ botId })
        .then((v) => {
          if (active && n === sequence) setWorkers(v);
        })
        .catch((e: unknown) => {
          if (active && n === sequence) {
            setWorkers(null);
            setError(e instanceof Error ? e.message : String(e));
          }
        });
    };
    const unsubscribe = commands.watch(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [commands, botId, suppliedWorkers]);
  const visible =
    (initialWorkers ?? workers)?.filter((worker) => !workId || worker.workId === workId) ?? null;
  if (suppliedWorkers && visible?.length === 0 && !error) return null;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-medium">
          <T>Active workers</T>
        </h4>
        {!initialWorkers ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setError(null);
              void commands
                .activeWorkers({ botId })
                .then(setWorkers)
                .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
                .finally(() => setBusy(false));
            }}
          >
            <T>Refresh</T>
          </Button>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">
        <T>
          Revoking access or pausing the bot does not stop running work. Stop workers separately.
        </T>
      </p>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {visible === null ? (
        <p className="text-sm text-muted-foreground">
          <T>Loading…</T>
        </p>
      ) : visible.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No active workers.</T>
        </p>
      ) : (
        visible.map((worker, i) => (
          <div
            key={`${worker.threadId}:${worker.runId ?? i}`}
            className="flex flex-wrap items-center gap-2 text-sm"
          >
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                if (onOpenThread) onOpenThread(worker.threadId);
                else
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: { environmentId, threadId: worker.threadId },
                  });
              }}
            >
              <T>Open worker</T>
            </Button>
            {worker.runId ? (
              <Button
                variant="destructive-outline"
                size="sm"
                disabled={!verified || !commands.canWrite || busy}
                onClick={() => {
                  setBusy(true);
                  setError(null);
                  void commands
                    .stopWork({
                      commandId: CommandId.make(randomUUID()),
                      workId: worker.workId,
                      threadId: worker.threadId,
                      runId: worker.runId!,
                    })
                    .then(async () => {
                      setStopRequested((previous) => new Set(previous).add(worker.runId!));
                      if (!initialWorkers) setWorkers(await commands.activeWorkers({ botId }));
                    })
                    .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
                    .finally(() => setBusy(false));
                }}
              >
                {stopRequested.has(worker.runId) ? <T>Request stop again</T> : <T>Request stop</T>}
              </Button>
            ) : (
              <span className="text-muted-foreground">
                <T>Starting; open the worker for details.</T>
              </span>
            )}
            {worker.runId && stopRequested.has(worker.runId) ? (
              <span role="status" className="text-xs text-muted-foreground">
                <T>
                  Stop requested; the worker may still be running. Check the worker for its final
                  state.
                </T>
              </span>
            ) : null}
          </div>
        ))
      )}
    </div>
  );
}
