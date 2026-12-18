import type { BotId, BotWorkId, EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { TextInput } from "react-native";
import { useAtomValue } from "@effect/atom-react";
import { createBotCommandIdCache } from "@t3tools/client-runtime/state/bots";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { botEnvironment } from "../../state/bots";
import { useAtomCommand } from "../../state/use-atom-command";
import { useLiveScreen } from "./useLiveScreen";
const { commands, queries } = botEnvironment;

export function WorkDetail({
  environmentId,
  workId,
  back,
  cache,
  openThread,
  texts,
  setTexts,
}: {
  readonly environmentId: EnvironmentId;
  readonly workId: BotWorkId;
  readonly back: () => void;
  readonly cache: ReturnType<typeof createBotCommandIdCache>;
  readonly openThread: (id: ThreadId) => void;
  readonly texts: Record<string, string>;
  readonly setTexts: (next: (current: Record<string, string>) => Record<string, string>) => void;
}) {
  const gt = useGT();
  const result = useAtomValue(queries.getWork({ environmentId, input: { workId } }));
  const canAccept = useAtomValue(commands.acceptWork.permissionAtom(environmentId));
  const canStop = useAtomValue(commands.stopWork.permissionAtom(environmentId));
  const canInstruct = useAtomValue(commands.instructWork.permissionAtom(environmentId));
  const accept = useAtomCommand(commands.acceptWork, { reportFailure: false });
  const stop = useAtomCommand(commands.stopWork, { reportFailure: false });
  const instruct = useAtomCommand(commands.instructWork, { reportFailure: false });
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const live = useLiveScreen();
  async function act(action: () => Promise<boolean>, success: string) {
    if (!live.current || lock.current) return;
    lock.current = true;
    setBusy(true);
    setNotice(null);
    const ok = await action();
    if (!live.current) return;
    setNotice(ok ? success : gt`The action could not be completed. Try again.`);
    lock.current = false;
    setBusy(false);
  }
  return (
    <>
      <Button label={gt`Back`} tone="text" onPress={back} />
      {AsyncResult.isSuccess(result) ? (
        <>
          <Text className="text-xl font-t3-medium text-foreground">{result.value.work.title}</Text>
          <Text className="text-foreground-muted">
            {result.value.work.status} · {result.value.work.waitingReason}
          </Text>
          <Text className="text-foreground">{result.value.work.acceptance}</Text>
          {result.value.review ? (
            <View className="gap-2 rounded-xl bg-grouped-card p-4">
              <Text className="font-t3-medium text-foreground">{gt`Result to review`}</Text>
              <Text className="text-foreground">{result.value.review.result}</Text>
              <Button
                label={gt`Open result`}
                onPress={() => openThread(result.value.review!.proof.threadId)}
              />
              <Button
                label={gt`Accept result`}
                disabled={!canAccept || busy}
                onPress={() => {
                  const proof = result.value.review!.proof;
                  const input = { workId, proof, comment: "" };
                  void act(
                    async () => {
                      const commandId = cache.forInput("accept", { environmentId, ...input });
                      const r = await accept({
                        environmentId,
                        input: {
                          ...input,
                          commandId,
                        },
                      });
                      if (AsyncResult.isSuccess(r) && live.current)
                        cache.clear("accept", commandId);
                      return AsyncResult.isSuccess(r);
                    },
                    gt`Accepted`,
                  );
                }}
              />
            </View>
          ) : null}
          {result.value.work.source?.kind === "thread" ? (
            <Button
              label={gt`Open source`}
              onPress={() => {
                const source = result.value.work.source;
                if (source?.kind === "thread") openThread(source.threadId);
              }}
            />
          ) : null}
          {result.value.workers.map((worker) => (
            <View key={worker.threadId} className="gap-2 rounded-xl bg-grouped-card p-4">
              <Text className="font-t3-medium text-foreground">
                {worker.resultInvalidated ? gt`Result authorization expired` : worker.state}
              </Text>
              {worker.result ? <Text className="text-foreground">{worker.result}</Text> : null}
              {worker.deliveryError && !worker.resultInvalidated ? (
                <Text className="text-danger-foreground">{worker.deliveryError}</Text>
              ) : null}
              <Button label={gt`Open thread`} onPress={() => openThread(worker.threadId)} />
              <ActiveWorkerStops
                environmentId={environmentId}
                botId={result.value.work.botId}
                workId={workId}
                threadId={worker.threadId}
                disabled={!canStop || busy}
                onStop={(runId) => {
                  const input = { workId, threadId: worker.threadId, runId };
                  void act(
                    async () => {
                      const commandId = cache.forInput("stop", { environmentId, ...input });
                      const r = await stop({ environmentId, input: { ...input, commandId } });
                      if (AsyncResult.isSuccess(r) && live.current) cache.clear("stop", commandId);
                      return AsyncResult.isSuccess(r);
                    },
                    gt`Stop requested`,
                  );
                }}
              />
              <TextInput
                accessibilityLabel={gt`Instructions`}
                value={texts[worker.threadId] ?? ""}
                onChangeText={(value) =>
                  setTexts((current) => ({ ...current, [worker.threadId]: value }))
                }
                multiline
                className="min-h-12 rounded-lg bg-screen px-3 text-foreground"
                placeholder={gt`Instructions`}
                placeholderTextColorClassName="accent-foreground-muted"
              />
              <Button
                label={gt`Send instructions`}
                disabled={!canInstruct || busy || !(texts[worker.threadId] ?? "").trim()}
                onPress={() => {
                  const snapshot = texts[worker.threadId] ?? "";
                  const input = {
                    workId,
                    threadId: worker.threadId,
                    text: snapshot.trim(),
                  };
                  void act(
                    async () => {
                      const commandId = cache.forInput("instruct", { environmentId, ...input });
                      const r = await instruct({
                        environmentId,
                        input: {
                          ...input,
                          commandId,
                        },
                      });
                      if (AsyncResult.isSuccess(r)) {
                        if (!live.current) return true;
                        cache.clear("instruct", commandId);
                        setTexts((current) =>
                          current[worker.threadId] === snapshot
                            ? { ...current, [worker.threadId]: "" }
                            : current,
                        );
                      }
                      return AsyncResult.isSuccess(r);
                    },
                    gt`Sent`,
                  );
                }}
              />
            </View>
          ))}
          {notice ? <Text className="text-foreground-muted">{notice}</Text> : null}
        </>
      ) : (
        <Text className="text-foreground-muted">
          {AsyncResult.isFailure(result) ? gt`Could not load work.` : gt`Loading…`}
        </Text>
      )}
    </>
  );
}

function ActiveWorkerStops({
  environmentId,
  botId,
  workId,
  threadId,
  disabled,
  onStop,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly workId: BotWorkId;
  readonly threadId: ThreadId;
  readonly disabled: boolean;
  readonly onStop: (runId: RunId) => void;
}) {
  const gt = useGT();
  const result = useAtomValue(queries.activeWorkers({ environmentId, input: { botId } }));
  if (AsyncResult.isFailure(result))
    return <Text className="text-danger-foreground">{gt`Could not load active work.`}</Text>;
  if (!AsyncResult.isSuccess(result)) return null;
  const runs = result.value.filter(
    (worker) => worker.workId === workId && worker.threadId === threadId && worker.runId !== null,
  );
  return (
    <>
      {runs.map((worker) =>
        worker.runId === null ? null : (
          <Button
            key={worker.runId}
            label={runs.length > 1 ? `${gt`Request stop`} · ${worker.runId}` : gt`Request stop`}
            disabled={disabled}
            onPress={() => {
              if (worker.runId !== null) onStop(worker.runId);
            }}
          />
        ),
      )}
    </>
  );
}
