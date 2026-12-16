import { useAtomValue } from "@effect/atom-react";
import {
  StackActions,
  useFocusEffect,
  useNavigation,
  usePreventRemove,
} from "@react-navigation/native";
import { createBotCommandIdCache } from "@t3tools/client-runtime/state/bots";
import {
  CommandId,
  AuthOrchestrationReadScope,
  type BotId,
  type BotRoomId,
  type BotWorkId,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useCallback, useState } from "react";
import { BackHandler, Platform, View } from "react-native";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { uuidv4 } from "../../lib/uuid";
import { botEnvironment } from "../../state/bots";
import { useEnvironments } from "../../state/environments";
import { useThreadShells } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { BotDetail } from "./BotDetail";
import { WorkDetail } from "./WorkDetail";
import { RoomDetail } from "./RoomDetail";
import { Attention } from "./Attention";
import { CreateBot } from "./CreateBot";

const { queries } = botEnvironment;

type Page =
  | { kind: "create" }
  | { kind: "overview" }
  | { kind: "bot"; botId: BotId }
  | { kind: "room"; roomId: BotRoomId }
  | { kind: "work"; workId: BotWorkId; fromBot?: BotId };

export function BotsRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const { environments } = useEnvironments();
  const [selected, setSelected] = useState<EnvironmentId | null>(null);
  const [page, setPage] = useState<Page>({ kind: "overview" });
  const [creating, setCreating] = useState(false);
  const environment = environments.find((entry) => entry.environmentId === selected);
  const canRead = useEnvironmentScope(selected, AuthOrchestrationReadScope);
  const available =
    environment?.entry.target._tag !== "PersonalClusterConnectionTarget" &&
    environment?.connection.phase === "connected" &&
    environment?.serverConfig?.settings.botsEnabled === true &&
    canRead;
  const back = useCallback(() => {
    if (creating && available && page.kind === "create") return;
    if (page.kind === "work" && page.fromBot) setPage({ kind: "bot", botId: page.fromBot });
    else if (page.kind !== "overview") setPage({ kind: "overview" });
    else if (navigation.canGoBack()) navigation.goBack();
  }, [available, creating, navigation, page]);
  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== "android") return;
      const sub = BackHandler.addEventListener("hardwareBackPress", () => {
        back();
        return true;
      });
      return () => sub.remove();
    }, [back]),
  );
  usePreventRemove(creating && available && page.kind === "create", () => {});
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`My Bots`}
        onBack={back}
        guardBack={creating && available && page.kind === "create"}
      />
      <ScreenScrollView contentContainerStyle={{ padding: 16, gap: 16 }}>
        <ListSection title={gt`Environment`}>
          {environments
            .filter((entry) => entry.entry.target._tag !== "PersonalClusterConnectionTarget")
            .map((entry) => (
              <ListActionRow
                key={entry.environmentId}
                label={entry.label}
                disabled={creating && available && page.kind === "create"}
                detail={selected === entry.environmentId ? gt`Selected` : undefined}
                onPress={() => {
                  setSelected(entry.environmentId);
                  setPage({ kind: "overview" });
                }}
              />
            ))}
        </ListSection>
        {selected === null ? (
          <Text className="text-foreground-muted">{gt`Choose an environment.`}</Text>
        ) : !available ? (
          <Text className="text-foreground-muted">{gt`Bots are unavailable on this environment. Check its connection, permissions, and Bot settings.`}</Text>
        ) : (
          <BotWorkspace
            key={selected}
            environmentId={selected}
            page={page}
            setPage={setPage}
            setCreating={setCreating}
          />
        )}
      </ScreenScrollView>
    </View>
  );
}

function BotWorkspace({
  environmentId,
  page,
  setPage,
  setCreating,
}: {
  readonly environmentId: EnvironmentId;
  readonly page: Page;
  readonly setPage: (page: Page) => void;
  readonly setCreating: (busy: boolean) => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const [roomDrafts, setRoomDrafts] = useState<Record<string, string>>({});
  const [workDrafts, setWorkDrafts] = useState<Record<string, Record<string, string>>>({});
  const [createCache] = useState(() => createBotCommandIdCache(() => CommandId.make(uuidv4())));
  const list = useAtomValue(queries.list({ environmentId, input: {} }));
  const rooms = useAtomValue(queries.rooms({ environmentId, input: {} }));
  const attention = useAtomValue(queries.attentionFailures({ environmentId, input: {} }));
  const pendingThreads = useThreadShells().filter(
    (thread) =>
      thread.environmentId === environmentId &&
      (thread.hasPendingApprovals ||
        thread.hasPendingUserInput ||
        thread.pendingSubagentRequest === "approval" ||
        thread.pendingSubagentRequest === "user_input"),
  );
  const openThread = (threadId: ThreadId) =>
    navigation.dispatch(StackActions.push("Thread", { environmentId, threadId }));
  if (page.kind === "create")
    return (
      <CreateBot
        environmentId={environmentId}
        back={() => setPage({ kind: "overview" })}
        created={(botId) => setPage({ kind: "bot", botId })}
        onBusy={setCreating}
        cache={createCache}
      />
    );
  if (page.kind === "bot")
    return (
      <BotDetail
        key={page.botId}
        environmentId={environmentId}
        botId={page.botId}
        cache={createCache}
        back={() => setPage({ kind: "overview" })}
        openThread={openThread}
        openWork={(workId) => setPage({ kind: "work", workId, fromBot: page.botId })}
      />
    );
  if (page.kind === "work")
    return (
      <WorkDetail
        key={page.workId}
        environmentId={environmentId}
        workId={page.workId}
        cache={createCache}
        back={() =>
          setPage(page.fromBot ? { kind: "bot", botId: page.fromBot } : { kind: "overview" })
        }
        openThread={openThread}
        texts={workDrafts[page.workId] ?? {}}
        setTexts={(next) =>
          setWorkDrafts((current) => ({
            ...current,
            [page.workId]: next(current[page.workId] ?? {}),
          }))
        }
      />
    );
  if (page.kind === "room")
    return (
      <RoomDetail
        key={page.roomId}
        environmentId={environmentId}
        roomId={page.roomId}
        cache={createCache}
        back={() => setPage({ kind: "overview" })}
        openThread={openThread}
        bots={AsyncResult.isSuccess(list) ? list.value : []}
        text={roomDrafts[page.roomId] ?? ""}
        setText={(next) =>
          setRoomDrafts((current) => ({
            ...current,
            [page.roomId]: next(current[page.roomId] ?? ""),
          }))
        }
      />
    );
  return (
    <>
      {AsyncResult.isFailure(list) ||
      AsyncResult.isFailure(rooms) ||
      AsyncResult.isFailure(attention) ? (
        <Text className="text-danger-foreground">{gt`Could not load Bots. Check the connection and try again.`}</Text>
      ) : null}
      <ListSection title={gt`My Bots`}>
        <ListActionRow label={gt`Create Bot`} onPress={() => setPage({ kind: "create" })} />
        {AsyncResult.isSuccess(list) ? (
          list.value.length ? (
            list.value.map((bot) => (
              <ListActionRow
                key={bot.id}
                label={bot.displayName}
                description={`@${bot.handle}`}
                onPress={() => setPage({ kind: "bot", botId: bot.id })}
              />
            ))
          ) : (
            <Text className="p-4 text-foreground-muted">{gt`No Bots yet.`}</Text>
          )
        ) : (
          <Text className="p-4 text-foreground-muted">{gt`Loading…`}</Text>
        )}
      </ListSection>
      <ListSection title={gt`Rooms`}>
        {AsyncResult.isSuccess(rooms) ? (
          rooms.value.rooms.length ? (
            rooms.value.rooms.map((room) => (
              <ListActionRow
                key={room.id}
                label={room.name}
                onPress={() => setPage({ kind: "room", roomId: room.id })}
              />
            ))
          ) : (
            <Text className="p-4 text-foreground-muted">{gt`No rooms yet.`}</Text>
          )
        ) : (
          <Text className="p-4 text-foreground-muted">{gt`Loading…`}</Text>
        )}
      </ListSection>
      {pendingThreads.length ? (
        <ListSection title={gt`Pending on this environment`}>
          {pendingThreads.map((thread) => (
            <ListActionRow
              key={thread.id}
              label={thread.title}
              description={
                thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval"
                  ? gt`Approval needed`
                  : gt`Question`
              }
              onPress={() => openThread(thread.id)}
            />
          ))}
        </ListSection>
      ) : null}
      {AsyncResult.isSuccess(attention) ? (
        <Attention
          environmentId={environmentId}
          snapshot={attention.value}
          openThread={openThread}
          openWork={(workId) => setPage({ kind: "work", workId })}
          openRoom={(roomId) => setPage({ kind: "room", roomId })}
        />
      ) : null}
    </>
  );
}
