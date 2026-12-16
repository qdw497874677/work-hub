import type { BotPostId, BotRoomId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { TextInput } from "react-native";
import * as Dialog from "../../components/ui/Dialog";
import { StackActions, useNavigation } from "@react-navigation/native";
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

export function RoomDetail({
  environmentId,
  roomId,
  back,
  cache,
  openThread,
  bots,
  text,
  setText,
}: {
  readonly environmentId: EnvironmentId;
  readonly roomId: BotRoomId;
  readonly back: () => void;
  readonly cache: ReturnType<typeof createBotCommandIdCache>;
  readonly openThread: (id: ThreadId) => void;
  readonly bots: readonly import("@t3tools/contracts").BotProfile[];
  readonly text: string;
  readonly setText: (next: (current: string) => string) => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const [cursors, setCursors] = useState<readonly (BotPostId | null)[]>([null]);
  const cursor = cursors.at(-1) ?? null;
  const result = useAtomValue(
    queries.room({ environmentId, input: { roomId, ...(cursor ? { before: cursor } : {}) } }),
  );
  const rooms = useAtomValue(queries.rooms({ environmentId, input: {} }));
  const canPost = useAtomValue(commands.post.permissionAtom(environmentId));
  const canStop = useAtomValue(commands.stopRoom.permissionAtom(environmentId));
  const canResolve = useAtomValue(commands.resolveRoot.permissionAtom(environmentId));
  const post = useAtomCommand(commands.post, { reportFailure: false });
  const stop = useAtomCommand(commands.stopRoom, { reportFailure: false });
  const resolve = useAtomCommand(commands.resolveRoot, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const lock = useRef(false);
  const live = useLiveScreen();
  const members =
    AsyncResult.isSuccess(result) && AsyncResult.isSuccess(rooms)
      ? (rooms.value.groups.find((group) => group.id === result.value.room.groupId)?.botIds ?? [])
      : [];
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
          <Text className="text-xl font-t3-medium text-foreground">{result.value.room.name}</Text>
          <Button
            label={gt`Request stop for room`}
            disabled={!canStop || busy}
            onPress={() =>
              Dialog.alert(
                gt`Stop room?`,
                gt`This stops paused conversations and requests a stop for active work in this room.`,
                [
                  { text: gt`Cancel`, style: "cancel" },
                  {
                    text: gt`Request stop`,
                    style: "destructive",
                    onPress: () =>
                      void act(
                        async () =>
                          AsyncResult.isSuccess(await stop({ environmentId, input: { roomId } })),
                        gt`Stop requested`,
                      ),
                  },
                ],
              )
            }
          />
          {result.value.nextCursor ? (
            <Button
              label={gt`Earlier messages`}
              onPress={() => setCursors((current) => [...current, result.value.nextCursor!])}
            />
          ) : null}
          {cursors.length > 1 ? (
            <Button
              label={gt`Newer messages`}
              onPress={() => setCursors((current) => current.slice(0, -1))}
            />
          ) : null}
          {result.value.nextCursor ? (
            <Text className="text-foreground-muted">{gt`Earlier messages are not shown.`}</Text>
          ) : null}
          {result.value.posts.map((item) => (
            <View key={item.id} className="gap-1 rounded-xl bg-grouped-card p-4">
              <Text className="font-t3-medium text-foreground">
                {item.author.kind === "owner" ? gt`You` : item.author.name}
                {item.author.kind === "remote" ? ` · ${item.author.peerId}` : null}
              </Text>
              <Text className="text-foreground">{item.text}</Text>
              {item.attachments.map((attachment) => (
                <Button
                  key={attachment.id}
                  tone="text"
                  label={attachment.name}
                  onPress={() =>
                    navigation.dispatch(
                      StackActions.push("ThreadAttachment", {
                        environmentId: String(environmentId),
                        attachmentId: attachment.id,
                        name: attachment.name,
                        mimeType: attachment.mimeType,
                        sizeBytes: String(attachment.sizeBytes),
                      }),
                    )
                  }
                />
              ))}
              {item.unresolvedMentions.length ? (
                <Text className="text-danger-foreground">
                  {gt`Unresolved mentions`}: {item.unresolvedMentions.join(", ")}
                </Text>
              ) : null}
              {item.author.kind === "bot" ? (
                <Button
                  label={gt`Open thread`}
                  tone="text"
                  onPress={() => {
                    if (item.author.kind === "bot") openThread(item.author.threadId);
                  }}
                />
              ) : null}
            </View>
          ))}
          {result.value.pausedRoots
            .filter((root) => root.status === "paused")
            .map((root) => (
              <View key={root.id} className="gap-2 rounded-xl bg-grouped-card p-4">
                <Text className="text-foreground">{root.reason ?? gt`Paused`}</Text>
                <Button
                  label={gt`Continue`}
                  disabled={!canResolve || busy}
                  onPress={() =>
                    void act(
                      async () =>
                        AsyncResult.isSuccess(
                          await resolve({
                            environmentId,
                            input: { roomId, rootId: root.id, action: "continue" },
                          }),
                        ),
                      gt`Continue requested`,
                    )
                  }
                />
              </View>
            ))}
          <View className="flex-row flex-wrap gap-2">
            {bots
              .filter((bot) => members.includes(bot.id))
              .map((bot) => (
                <Button
                  key={bot.id}
                  size="compact"
                  label={`@${bot.handle}`}
                  onPress={() =>
                    setText(
                      (value) => `${value}${value && !/\s$/.test(value) ? " " : ""}@${bot.handle} `,
                    )
                  }
                />
              ))}
          </View>
          <TextInput
            accessibilityLabel={gt`Message`}
            value={text}
            onChangeText={(value) => setText(() => value)}
            multiline
            className="min-h-20 rounded-xl bg-grouped-card p-3 text-foreground"
            placeholder={gt`Message`}
            placeholderTextColorClassName="accent-foreground-muted"
          />
          <Button
            label={gt`Post`}
            tone="primary"
            disabled={!canPost || busy || !text.trim()}
            onPress={() => {
              const snapshot = text;
              const input = { roomId, text: snapshot.trim(), attachments: [] };
              void act(
                async () => {
                  const commandId = cache.forInput("post", { environmentId, ...input });
                  const r = await post({
                    environmentId,
                    input: {
                      ...input,
                      commandId,
                    },
                  });
                  if (AsyncResult.isSuccess(r)) {
                    if (!live.current) return true;
                    cache.clear("post", commandId);
                    setText((current) => (current === snapshot ? "" : current));
                  }
                  return AsyncResult.isSuccess(r);
                },
                gt`Posted`,
              );
            }}
          />
          {notice ? <Text className="text-foreground-muted">{notice}</Text> : null}
        </>
      ) : (
        <Text className="text-foreground-muted">
          {AsyncResult.isFailure(result) ? gt`Could not load room.` : gt`Loading…`}
        </Text>
      )}
    </>
  );
}
