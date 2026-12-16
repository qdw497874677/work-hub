import type { BotId, BotWorkId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { ListSection } from "../../components/ui/ListSection";
import { ListActionRow } from "../../components/ui/ListActionRow";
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

export function BotDetail({
  environmentId,
  botId,
  back,
  cache,
  openThread,
  openWork,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
  readonly back: () => void;
  readonly cache: ReturnType<typeof createBotCommandIdCache>;
  readonly openThread: (id: ThreadId) => void;
  readonly openWork: (id: BotWorkId) => void;
}) {
  const gt = useGT();
  const detail = useAtomValue(queries.detail({ environmentId, input: { botId } }));
  const work = useAtomValue(queries.listWork({ environmentId, input: { botId } }));
  const canChat = useAtomValue(commands.chat.permissionAtom(environmentId));
  const chat = useAtomCommand(commands.chat, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const live = useLiveScreen();
  const [error, setError] = useState(false);
  async function start(target: "home" | "new-chat") {
    if (!live.current || lock.current || !canChat) return;
    lock.current = true;
    setBusy(true);
    setError(false);
    const input = { botId, target };
    const commandId = cache.forInput("chat", { environmentId, ...input });
    const result = await chat({
      environmentId,
      input: { ...input, commandId },
    });
    if (!live.current) return;
    if (AsyncResult.isSuccess(result)) {
      cache.clear("chat", commandId);
      openThread(result.value.threadId);
    } else setError(true);
    lock.current = false;
    setBusy(false);
  }
  return (
    <>
      <Button label={gt`Back`} onPress={back} tone="text" />
      {AsyncResult.isSuccess(detail) ? (
        <>
          <Text className="text-xl font-t3-medium text-foreground">
            {detail.value.bot.displayName}
          </Text>
          <Text className="text-foreground-muted">{detail.value.bot.purpose}</Text>
          <View className="flex-row flex-wrap gap-2">
            {detail.value.bot.homeThreadId ? (
              <Button
                label={gt`Open home`}
                onPress={() => openThread(detail.value.bot.homeThreadId!)}
              />
            ) : (
              <Button
                label={gt`Start home`}
                disabled={!canChat || busy}
                onPress={() => void start("home")}
              />
            )}
            <Button
              label={gt`New chat`}
              disabled={!canChat || busy}
              onPress={() => void start("new-chat")}
            />
          </View>
          {error ? (
            <Text className="text-danger-foreground">{gt`Could not open chat. Try again.`}</Text>
          ) : null}
          <ListSection title={gt`Chats`}>
            {detail.value.chats.map((item) => (
              <ListActionRow
                key={item.threadId}
                label={item.kind === "home" ? gt`Home` : gt`Chat`}
                description={item.createdAt}
                onPress={() => openThread(item.threadId)}
              />
            ))}
          </ListSection>
        </>
      ) : (
        <Text className="text-foreground-muted">
          {AsyncResult.isFailure(detail) ? gt`Could not load Bot.` : gt`Loading…`}
        </Text>
      )}
      <ListSection title={gt`Work`}>
        {AsyncResult.isSuccess(work) ? (
          work.value.map((item) => (
            <ListActionRow
              key={item.id}
              label={item.title}
              description={item.waitingReason ?? item.status}
              onPress={() => openWork(item.id)}
            />
          ))
        ) : (
          <Text className="p-4 text-foreground-muted">
            {AsyncResult.isFailure(work) ? gt`Could not load work.` : gt`Loading…`}
          </Text>
        )}
      </ListSection>
    </>
  );
}
