import { useAtomValue } from "@effect/atom-react";
import { createBotCommandIdCache } from "@t3tools/client-runtime/state/bots";
import {
  runAtomCommand,
  type AtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationReadScope,
  CommandId,
  managedRuntimeModeDenial,
  type BotId,
  type BotPostId,
  type BotRoomId,
  type BotWorkId,
  type ChatAttachment,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { buildModelOptions, findModelOption } from "../modelPicker/modelOptions.ts";
import { openUrl, randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { bots } from "../../state/bots.ts";
import { useAssetUrl } from "../../state/assets.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { commandError } from "../../state/forge.ts";
import { defaultNewThreadModel } from "../../state/newChat.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";

function Line({ text, muted = false }: { readonly text: string; readonly muted?: boolean }) {
  const theme = useTheme();
  return (
    <Text fontSize={14} color={muted ? theme.muted : theme.foreground}>
      {text}
    </Text>
  );
}
function Field(props: {
  readonly value: string;
  readonly onChange: (text: string) => void;
  readonly placeholder: string;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{ paddingLeft: 12, paddingRight: 12, borderWidth: 1 }}
      style={{
        background: theme.inputBackground,
        borderColor: theme.inputBorder,
        cornerRadius: 12,
      }}
    >
      <TextInput
        defaultValue={props.value}
        placeholder={props.placeholder}
        onTextChanged={(event) => props.onChange(event.text)}
        layout={{ minHeight: 44 }}
      />
    </View>
  );
}
function ResultMessage({ failure }: { readonly failure: boolean }) {
  const m = useMessages();
  return <Line muted text={failure ? m(msg("Could not load. Try again.")) : m(msg("Loading…"))} />;
}
function RoomAttachment({
  environmentId,
  attachment,
}: {
  readonly environmentId: EnvironmentId;
  readonly attachment: ChatAttachment;
}) {
  const url = useAssetUrl(environmentId, { _tag: "attachment", attachmentId: attachment.id });
  return url === null ? (
    <Line muted text={attachment.name} />
  ) : (
    <Button compact tone="text" label={attachment.name} onPress={() => openUrl(url)} />
  );
}
function useThreadOpener(environmentId: EnvironmentId) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const m = useMessages();
  const projects = useAtomValue(environmentProjects.projectsAtom);
  return (threadId: ThreadId) => {
    const shell = appAtomRegistry.get(
      environmentThreadShells.threadShellAtom({ environmentId, threadId }),
    );
    navigation.push("Thread", {
      environmentId,
      threadId,
      title: shell?.title ?? m(msg("Thread")),
      subtitle:
        projects.find(
          (project) => project.environmentId === environmentId && project.id === shell?.projectId,
        )?.title ?? "",
    });
  };
}

type Page =
  | { readonly kind: "overview" }
  | { readonly kind: "bot"; readonly botId: BotId }
  | { readonly kind: "room"; readonly roomId: BotRoomId }
  | { readonly kind: "create" }
  | { readonly kind: "work"; readonly workId: BotWorkId };

const creatingHosts = new Set<EnvironmentId>();
const uncertainCreates = new Set<EnvironmentId>();

export function BotsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const configs = useAtomValue(environmentPresentations.serverConfigsAtom);
  const [selected, setSelected] = useState<EnvironmentId | null>(null);
  const entries = [...presentations.values()].filter(
    (entry) => entry.entry.target._tag !== "PersonalClusterConnectionTarget",
  );
  const chosen = entries.find((entry) => entry.entry.target.environmentId === selected);
  const canRead = useEnvironmentScope(selected, AuthOrchestrationReadScope);
  const usable =
    chosen?.connection.phase === "connected" &&
    selected !== null &&
    configs.get(selected)?.settings.botsEnabled === true &&
    canRead;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("My Bots")) }} />
      {selected === null ? (
        <ScrollPage gap={12} paddingHorizontal={20} paddingTop={20}>
          <Line text={m(msg("Choose an environment"))} />
          {entries.length === 0 ? (
            <Line muted text={m(msg("No environment connected"))} />
          ) : (
            entries.map((entry) => (
              <Button
                key={entry.entry.target.environmentId}
                fullWidth
                label={entry.entry.target.label}
                onPress={() => setSelected(entry.entry.target.environmentId)}
              />
            ))
          )}
        </ScrollPage>
      ) : !usable ? (
        <ScrollPage gap={12} paddingHorizontal={20} paddingTop={20}>
          <Line
            text={m(
              msg(
                "Bots are unavailable on this environment. Check its connection, permissions and Bot settings.",
              ),
            )}
          />
          <Button label={m(msg("Choose environment"))} onPress={() => setSelected(null)} />
        </ScrollPage>
      ) : (
        <BotWorkspace
          key={selected}
          environmentId={selected}
          label={chosen.entry.target.label}
          onChangeHost={() => setSelected(null)}
        />
      )}
    </View>
  );
}

function BotWorkspace({
  environmentId,
  label,
  onChangeHost,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly onChangeHost: () => void;
}) {
  const m = useMessages();
  const [pages, setPages] = useState<ReadonlyArray<Page>>([{ kind: "overview" }]);
  const page = pages[pages.length - 1]!;
  const pageRevision = useRef(0);
  const setPage = (next: Page) => {
    if (acting.current) return;
    pageRevision.current += 1;
    setPages((current) => [...current, next]);
  };
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const draftRef = useRef<Readonly<Record<string, string>>>({});
  const draftRevisions = useRef<Record<string, number>>({});
  const setDraft = (key: string, value: string) => {
    draftRevisions.current[key] = (draftRevisions.current[key] ?? 0) + 1;
    draftRef.current = { ...draftRef.current, [key]: value };
    setDrafts(draftRef.current);
  };
  const draftRevision = (key: string) => draftRevisions.current[key] ?? 0;
  const clearDraftIfUnchanged = (key: string, snapshot: string, revision: number) => {
    if ((draftRef.current[key] ?? "") !== snapshot || draftRevision(key) !== revision) return false;
    setDraft(key, "");
    return true;
  };
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const acting = useRef(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      if (creatingHosts.has(environmentId)) uncertainCreates.add(environmentId);
    };
  }, [environmentId]);
  const [ids] = useState(() => createBotCommandIdCache(() => CommandId.make(randomUUID())));
  const pushThread = useThreadOpener(environmentId);
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  useEffect(
    () =>
      navigation.addListener("blur", () => {
        pageRevision.current += 1;
        if (creatingHosts.has(environmentId)) uncertainCreates.add(environmentId);
      }),
    [navigation, environmentId],
  );
  const openThread = (threadId: ThreadId) => {
    if (acting.current) return;
    pageRevision.current += 1;
    pushThread(threadId);
  };
  const run = async <I, A, E>(
    command: AtomCommand<{ readonly environmentId: EnvironmentId; readonly input: I }, A, E>,
    input: I,
    action?: string,
  ): Promise<A | null> => {
    if (acting.current) return null;
    if (action === "create" && creatingHosts.has(environmentId)) return null;
    const current = appAtomRegistry
      .get(environmentPresentations.presentationsAtom)
      .get(environmentId);
    const config = appAtomRegistry
      .get(environmentPresentations.serverConfigsAtom)
      .get(environmentId);
    if (
      !active.current ||
      current?.connection.phase !== "connected" ||
      current.entry.target._tag === "PersonalClusterConnectionTarget" ||
      config?.settings.botsEnabled !== true ||
      !readEnvironmentScope(environmentId, AuthOrchestrationReadScope)
    )
      return null;
    acting.current = true;
    if (action === "create") creatingHosts.add(environmentId);
    if (action === "create") uncertainCreates.add(environmentId);
    const revision = pageRevision.current;
    setBusy(true);
    setError(null);
    try {
      const result: AtomCommandResult<A, E> = await runAtomCommand(
        appAtomRegistry,
        command,
        { environmentId, input },
        { reportFailure: false },
      );
      const current = appAtomRegistry
        .get(environmentPresentations.presentationsAtom)
        .get(environmentId);
      const config = appAtomRegistry
        .get(environmentPresentations.serverConfigsAtom)
        .get(environmentId);
      const available =
        current?.connection.phase === "connected" &&
        current.entry.target._tag !== "PersonalClusterConnectionTarget" &&
        config?.settings.botsEnabled === true &&
        readEnvironmentScope(environmentId, AuthOrchestrationReadScope);
      if (action === "create") {
        if (
          result._tag === "Failure" ||
          !active.current ||
          revision !== pageRevision.current ||
          !available
        )
          uncertainCreates.add(environmentId);
        else uncertainCreates.delete(environmentId);
      }
      if (!active.current || revision !== pageRevision.current) return null;
      if (result._tag === "Failure") {
        setError(commandError(result));
        return null;
      }
      if (!available) return null;
      if (
        action !== undefined &&
        typeof input === "object" &&
        input !== null &&
        "commandId" in input &&
        typeof input.commandId === "string"
      )
        ids.clear(action, input.commandId);
      return result.value;
    } finally {
      acting.current = false;
      if (action === "create") creatingHosts.delete(environmentId);
      if (active.current) setBusy(false);
    }
  };
  const props = {
    environmentId,
    busy,
    ids,
    run,
    openThread,
    setPage,
    drafts,
    setDraft,
    clearDraftIfUnchanged,
    draftRevision,
  };
  return (
    <ScrollPage gap={12} paddingHorizontal={16} paddingTop={12} paddingBottom={32}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Line muted text={label} />
        <Button
          compact
          tone="text"
          disabled={busy}
          label={m(msg("Change"))}
          onPress={() => {
            if (acting.current) return;
            pageRevision.current += 1;
            onChangeHost();
          }}
        />
      </View>
      {page.kind !== "overview" ? (
        <Button
          compact
          tone="text"
          disabled={busy}
          label={m(msg("Back"))}
          onPress={() => {
            if (acting.current) return;
            pageRevision.current += 1;
            setPages((current) => current.slice(0, -1));
          }}
        />
      ) : null}
      {error === null ? null : <Line text={error} />}
      {page.kind === "overview" ? (
        <Overview {...props} />
      ) : page.kind === "bot" ? (
        <BotDetail {...props} botId={page.botId} />
      ) : page.kind === "room" ? (
        <Room {...props} roomId={page.roomId} />
      ) : page.kind === "create" ? (
        <CreateBot {...props} />
      ) : (
        <Work {...props} workId={page.workId} />
      )}
    </ScrollPage>
  );
}
type WorkspaceProps = {
  readonly environmentId: EnvironmentId;
  readonly busy: boolean;
  readonly ids: ReturnType<typeof createBotCommandIdCache>;
  readonly run: <I, A, E>(
    command: AtomCommand<{ readonly environmentId: EnvironmentId; readonly input: I }, A, E>,
    input: I,
    action?: string,
  ) => Promise<A | null>;
  readonly openThread: (threadId: ThreadId) => void;
  readonly setPage: (page: Page) => void;
  readonly drafts: Readonly<Record<string, string>>;
  readonly setDraft: (key: string, value: string) => void;
  readonly draftRevision: (key: string) => number;
  readonly clearDraftIfUnchanged: (key: string, snapshot: string, revision: number) => boolean;
};
function Overview(props: WorkspaceProps) {
  const m = useMessages();
  const uncertain =
    uncertainCreates.has(props.environmentId) || creatingHosts.has(props.environmentId);
  const shells = useAtomValue(environmentThreadShells.threadShellsAtom);
  const pending = shells.filter(
    (thread) =>
      thread.environmentId === props.environmentId &&
      (thread.hasPendingApprovals || thread.hasPendingUserInput),
  );
  const list = useAtomValue(bots.queries.list({ environmentId: props.environmentId, input: {} }));
  const rooms = useAtomValue(bots.queries.rooms({ environmentId: props.environmentId, input: {} }));
  const attention = useAtomValue(
    bots.queries.attentionFailures({ environmentId: props.environmentId, input: {} }),
  );
  return (
    <View layout={{ gap: 12 }}>
      {uncertain ? (
        <Line text={m(msg("The result is unknown. Check the Bot list before creating again."))} />
      ) : null}
      <Text fontSize={18} fontWeight="bold">
        {m(msg("Needs you"))}
      </Text>
      {pending.length > 0 ? (
        <Line muted text={m(msg("Pending requests on this environment"))} />
      ) : null}
      {pending.map((thread) => (
        <Button key={thread.id} label={thread.title} onPress={() => props.openThread(thread.id)} />
      ))}
      {AsyncResult.isSuccess(attention) ? (
        <>
          {attention.value.waitingItems.map((item) => (
            <Button
              key={item.id}
              fullWidth
              label={item.title}
              onPress={() => props.setPage({ kind: "work", workId: item.id })}
            />
          ))}
          {(attention.value.reviews ?? []).map((item) => (
            <Button
              key={item.workId}
              fullWidth
              label={item.title}
              onPress={() => props.setPage({ kind: "work", workId: item.workId })}
            />
          ))}
          {attention.value.pausedRoots.map((root) => (
            <Button
              key={root.id}
              fullWidth
              label={root.roomName}
              onPress={() => props.setPage({ kind: "room", roomId: root.roomId })}
            />
          ))}
          {(attention.value.offers ?? []).map((offer) => (
            <Offer key={offer.receipt} {...props} offer={offer} />
          ))}
          {(attention.value.scheduleReviews ?? []).map((review) => (
            <ScheduleReview key={review.receipt} {...props} review={review} />
          ))}
          {attention.value.failures.map((failure) => (
            <Line
              key={JSON.stringify(failure)}
              text={
                failure.kind === "action" || failure.kind === "answer"
                  ? failure.detail
                  : failure.reason
              }
            />
          ))}
        </>
      ) : (
        <ResultMessage failure={attention._tag === "Failure"} />
      )}
      <Text fontSize={18} fontWeight="bold">
        {m(msg("My Bots"))}
      </Text>
      <Button label={m(msg("Create bot"))} onPress={() => props.setPage({ kind: "create" })} />
      {AsyncResult.isSuccess(list) ? (
        list.value.map((bot) => (
          <Button
            key={bot.id}
            fullWidth
            label={bot.displayName}
            onPress={() => props.setPage({ kind: "bot", botId: bot.id })}
          />
        ))
      ) : (
        <ResultMessage failure={list._tag === "Failure"} />
      )}
      <Text fontSize={18} fontWeight="bold">
        {m(msg("Group chats"))}
      </Text>
      {AsyncResult.isSuccess(rooms) ? (
        rooms.value.rooms.map((room) => (
          <Button
            key={room.id}
            fullWidth
            label={room.name}
            onPress={() => props.setPage({ kind: "room", roomId: room.id })}
          />
        ))
      ) : (
        <ResultMessage failure={rooms._tag === "Failure"} />
      )}
    </View>
  );
}

function CreateBot(props: WorkspaceProps) {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const canCreate = useAtomValue(bots.commands.create.permissionAtom(props.environmentId));
  const [name, setName] = useState("");
  const [handle, setHandle] = useState("");
  const [purpose, setPurpose] = useState("");
  const [created, setCreated] = useState<BotId | null>(null);
  const [priorUncertain] = useState(
    () => uncertainCreates.has(props.environmentId) || creatingHosts.has(props.environmentId),
  );
  const [uncertain, setUncertain] = useState(
    () => uncertainCreates.has(props.environmentId) || creatingHosts.has(props.environmentId),
  );
  const selection = defaultNewThreadModel(config, null);
  const provider = config?.providers.find((entry) => entry.instanceId === selection?.instanceId);
  const usableModel = findModelOption(config, buildModelOptions(config, null, null), selection);
  const modes = ["full-access", "auto", "auto-accept-edits", "approval-required"] as const;
  const mode = modes.find(
    (candidate) =>
      (provider?.supportedRuntimeModes == null ||
        provider.supportedRuntimeModes.length === 0 ||
        provider.supportedRuntimeModes.includes(candidate)) &&
      managedRuntimeModeDenial(config?.managedPolicy, candidate) === undefined,
  );
  const valid =
    name.trim().length > 0 &&
    /^[a-z][a-z0-9_-]{1,31}$/.test(handle.trim()) &&
    handle.trim() !== "everyone" &&
    selection !== null &&
    usableModel !== null &&
    provider !== undefined &&
    provider.availability !== "unavailable" &&
    mode !== undefined;
  const create = async () => {
    if (
      !valid ||
      props.busy ||
      creatingHosts.has(props.environmentId) ||
      selection === null ||
      mode === undefined
    )
      return;
    const input = {
      displayName: name.trim(),
      handle: handle.trim(),
      purpose: purpose.trim(),
      avatar: "",
      modelSelection: selection,
      runtimeMode: mode,
    };
    const result = await props.run(
      bots.commands.create,
      {
        ...input,
        commandId: props.ids.forInput("create", { environmentId: props.environmentId, ...input }),
      },
      "create",
    );
    if (result !== null) setCreated(result.id);
    else setUncertain(uncertainCreates.has(props.environmentId));
  };
  if (created !== null)
    return (
      <View layout={{ gap: 8 }}>
        <Line text={m(msg("Bot created."))} />
        <Button
          label={m(msg("Open bot"))}
          onPress={() => props.setPage({ kind: "bot", botId: created })}
        />
      </View>
    );
  return (
    <View layout={{ gap: 12 }}>
      <Text fontSize={18} fontWeight="bold">
        {m(msg("Create bot"))}
      </Text>
      <Field value={name} onChange={setName} placeholder={m(msg("Name"))} />
      <Field value={handle} onChange={setHandle} placeholder={m(msg("Handle"))} />
      <Field value={purpose} onChange={setPurpose} placeholder={m(msg("Purpose"))} />
      {uncertain ? (
        <Line
          text={
            priorUncertain
              ? m(msg("The result is unknown. Check the Bot list before creating again."))
              : m(
                  msg(
                    "The result is unknown. Check the Bot list before creating again; retrying the same details is safe while this screen remains open.",
                  ),
                )
          }
        />
      ) : null}
      {selection === null ||
      usableModel === null ||
      provider === undefined ||
      provider.availability === "unavailable" ||
      mode === undefined ? (
        <Line text={m(msg("No usable model and permission are available on this environment."))} />
      ) : (
        <>
          <Line text={`${provider.displayName ?? provider.instanceId} · ${selection.model}`} />
          <Line text={m(msg`Permission: ${{ mode }}`)} />
        </>
      )}
      <Button
        tone="primary"
        disabled={!valid || !canCreate || props.busy}
        label={m(msg("Create bot"))}
        onPress={() => void create()}
      />
    </View>
  );
}

function BotDetail(props: WorkspaceProps & { readonly botId: BotId }) {
  const m = useMessages();
  const detail = useAtomValue(
    bots.queries.detail({ environmentId: props.environmentId, input: { botId: props.botId } }),
  );
  const work = useAtomValue(
    bots.queries.listWork({ environmentId: props.environmentId, input: { botId: props.botId } }),
  );
  const canChat = useAtomValue(bots.commands.chat.permissionAtom(props.environmentId));
  if (!AsyncResult.isSuccess(detail)) return <ResultMessage failure={detail._tag === "Failure"} />;
  const { bot, chats } = detail.value;
  const chat = async (target: "home" | "new-chat") => {
    const input = { botId: bot.id, target };
    const action = `chat:${target}`;
    const result = await props.run(
      bots.commands.chat,
      {
        ...input,
        commandId: props.ids.forInput(action, { environmentId: props.environmentId, ...input }),
      },
      action,
    );
    if (result !== null) props.openThread(result.threadId);
  };
  return (
    <View layout={{ gap: 12 }}>
      <Text fontSize={20} fontWeight="bold">
        {bot.displayName}
      </Text>
      <Line muted text={`@${bot.handle}`} />
      <Line text={bot.purpose} />
      {bot.homeThreadId === null ? (
        <Button
          disabled={!canChat || props.busy}
          label={m(msg("Start home"))}
          onPress={() => void chat("home")}
        />
      ) : (
        <Button label={m(msg("Open home"))} onPress={() => props.openThread(bot.homeThreadId!)} />
      )}
      <Button
        disabled={!canChat || props.busy}
        label={m(msg("New chat"))}
        onPress={() => void chat("new-chat")}
      />
      <Text fontSize={17} fontWeight="bold">
        {m(msg("Chats"))}
      </Text>
      {chats.map((item) => (
        <Button
          key={item.threadId}
          tone="text"
          label={item.kind === "home" ? m(msg("Home")) : m(msg("Open thread"))}
          onPress={() => props.openThread(item.threadId)}
        />
      ))}
      <Text fontSize={17} fontWeight="bold">
        {m(msg("Work"))}
      </Text>
      {AsyncResult.isSuccess(work) ? (
        work.value.map((item) => (
          <Button
            key={item.id}
            fullWidth
            label={`${item.title} · ${item.status}`}
            onPress={() => props.setPage({ kind: "work", workId: item.id })}
          />
        ))
      ) : (
        <ResultMessage failure={work._tag === "Failure"} />
      )}
    </View>
  );
}
function Room(props: WorkspaceProps & { readonly roomId: BotRoomId }) {
  const m = useMessages();
  const [cursors, setCursors] = useState<ReadonlyArray<BotPostId>>([]);
  const before = cursors.at(-1);
  const detail = useAtomValue(
    bots.queries.room({
      environmentId: props.environmentId,
      input: { roomId: props.roomId, ...(before === undefined ? {} : { before }) },
    }),
  );
  const rooms = useAtomValue(bots.queries.rooms({ environmentId: props.environmentId, input: {} }));
  const botsList = useAtomValue(
    bots.queries.list({ environmentId: props.environmentId, input: {} }),
  );
  const canPost = useAtomValue(bots.commands.post.permissionAtom(props.environmentId));
  const canStop = useAtomValue(bots.commands.stopRoom.permissionAtom(props.environmentId));
  const canResolve = useAtomValue(bots.commands.resolveRoot.permissionAtom(props.environmentId));
  const draftKey = `room:${props.roomId}`;
  const text = props.drafts[draftKey] ?? "";
  const setText = (value: string) => props.setDraft(draftKey, value);
  const [fieldKey, setFieldKey] = useState(0);
  if (!AsyncResult.isSuccess(detail)) return <ResultMessage failure={detail._tag === "Failure"} />;
  const group = AsyncResult.isSuccess(rooms)
    ? rooms.value.groups.find((entry) => entry.id === detail.value.room.groupId)
    : null;
  const members = AsyncResult.isSuccess(botsList)
    ? botsList.value.filter((bot) => group?.botIds.includes(bot.id))
    : [];
  const post = async () => {
    if (!text.trim()) return;
    const revision = props.draftRevision(draftKey);
    const input = { roomId: props.roomId, text, attachments: [] };
    const result = await props.run(
      bots.commands.post,
      {
        ...input,
        commandId: props.ids.forInput("post", { environmentId: props.environmentId, ...input }),
      },
      "post",
    );
    if (result !== null && props.clearDraftIfUnchanged(draftKey, text, revision)) {
      setFieldKey((key) => key + 1);
    }
  };
  return (
    <View layout={{ gap: 12 }}>
      <Text fontSize={20} fontWeight="bold">
        {detail.value.room.name}
      </Text>
      {detail.value.nextCursor !== null ? (
        <Button
          label={m(msg("Older messages"))}
          onPress={() => {
            if (detail.value.nextCursor !== null)
              setCursors((current) => [...current, detail.value.nextCursor!]);
          }}
        />
      ) : null}
      {before !== undefined ? (
        <Button
          label={m(msg("Newer messages"))}
          onPress={() => setCursors((current) => current.slice(0, -1))}
        />
      ) : null}
      {detail.value.posts.map((item) => (
        <View key={item.id} layout={{ gap: 4, paddingTop: 6, paddingBottom: 6 }}>
          <Line
            muted
            text={
              item.author.kind === "owner"
                ? m(msg("You"))
                : item.author.kind === "remote"
                  ? `${item.author.name} · ${item.author.peerId}`
                  : item.author.name
            }
          />
          <Line text={item.text} />
          {item.attachments.map((attachment) => (
            <RoomAttachment
              key={attachment.id}
              environmentId={props.environmentId}
              attachment={attachment}
            />
          ))}
          {item.unresolvedMentions.length ? (
            <Line
              text={`${m(msg("Could not deliver to:"))} ${item.unresolvedMentions.join(", ")}`}
            />
          ) : null}
          {item.author.kind === "bot" ? (
            <Button
              compact
              tone="text"
              label={m(msg("Open thread"))}
              onPress={() => item.author.kind === "bot" && props.openThread(item.author.threadId)}
            />
          ) : null}
        </View>
      ))}
      {detail.value.pausedRoots.map((root) => (
        <View key={root.id} layout={{ gap: 4 }}>
          <Line text={root.reason ?? m(msg("Paused"))} />
          <Button
            disabled={!canResolve || props.busy}
            label={m(msg("Continue"))}
            onPress={() =>
              void props.run(bots.commands.resolveRoot, {
                roomId: props.roomId,
                rootId: root.id,
                action: "continue",
              })
            }
          />
          <Button
            disabled={!canResolve || props.busy}
            label={m(msg("End"))}
            onPress={() =>
              void props.run(bots.commands.resolveRoot, {
                roomId: props.roomId,
                rootId: root.id,
                action: "end",
              })
            }
          />
        </View>
      ))}
      <Button
        tone="danger"
        disabled={!canStop || props.busy}
        label={m(msg("Stop room"))}
        onPress={() =>
          void (async () => {
            const choice = await showAlert(
              m(msg("Stop room?")),
              m(
                msg(
                  "This stops paused conversations and requests a stop for active work in this room.",
                ),
              ),
              [
                { title: m(msg("Cancel")), style: "cancel" },
                { title: m(msg("Stop room")), style: "destructive" },
              ],
            );
            if (choice === 1) {
              await props.run(bots.commands.stopRoom, { roomId: props.roomId });
            }
          })()
        }
      />
      {members.map((bot) => (
        <Button
          key={bot.id}
          compact
          tone="text"
          label={`@${bot.handle}`}
          onPress={() => {
            setText(`${text}${text && !text.endsWith(" ") ? " " : ""}@${bot.handle} `);
            setFieldKey((key) => key + 1);
          }}
        />
      ))}
      <Field key={fieldKey} value={text} onChange={setText} placeholder={m(msg("Message"))} />
      <Button
        disabled={!canPost || props.busy || !text.trim()}
        label={m(msg("Send"))}
        tone="primary"
        onPress={() => void post()}
      />
    </View>
  );
}
function Work(props: WorkspaceProps & { readonly workId: BotWorkId }) {
  const m = useMessages();
  const detail = useAtomValue(
    bots.queries.getWork({ environmentId: props.environmentId, input: { workId: props.workId } }),
  );
  const canAccept = useAtomValue(bots.commands.acceptWork.permissionAtom(props.environmentId));
  const canInstruct = useAtomValue(bots.commands.instructWork.permissionAtom(props.environmentId));
  const [acceptedProof, setAcceptedProof] = useState<string | null>(null);
  if (!AsyncResult.isSuccess(detail)) return <ResultMessage failure={detail._tag === "Failure"} />;
  const { work, review, workers, events } = detail.value;
  return (
    <View layout={{ gap: 12 }}>
      <Text fontSize={20} fontWeight="bold">
        {work.title}
      </Text>
      <Line muted text={work.status} />
      <Line text={work.acceptance} />
      {work.waitingReason ? <Line text={work.waitingReason} /> : null}
      {work.source?.kind === "thread" ? (
        <Button
          label={m(msg("Open source"))}
          onPress={() => work.source?.kind === "thread" && props.openThread(work.source.threadId)}
        />
      ) : null}
      {events.map((event) => (
        <Line key={event.commandId} text={event.text} />
      ))}
      {review ? (
        <View layout={{ gap: 8 }}>
          <Text fontSize={17} fontWeight="bold">
            {m(msg("Review"))}
          </Text>
          <Line text={review.result} />
          <Button
            label={m(msg("Open thread"))}
            onPress={() => props.openThread(review.proof.threadId)}
          />
          <Button
            disabled={!canAccept || props.busy || acceptedProof === JSON.stringify(review.proof)}
            label={m(msg("Accept"))}
            onPress={() => {
              const input = { workId: work.id, proof: review.proof, comment: "" };
              void props
                .run(
                  bots.commands.acceptWork,
                  {
                    ...input,
                    commandId: props.ids.forInput("accept", {
                      environmentId: props.environmentId,
                      ...input,
                    }),
                  },
                  "accept",
                )
                .then((result) => {
                  if (result !== null) setAcceptedProof(JSON.stringify(review.proof));
                });
            }}
          />
        </View>
      ) : null}
      {workers.map((worker) => (
        <View key={worker.threadId} layout={{ gap: 8 }}>
          <Line
            muted
            text={worker.resultInvalidated ? m(msg("Result authorization expired")) : worker.state}
          />
          {worker.result ? <Line text={worker.result} /> : null}
          {worker.deliveryError && !worker.resultInvalidated ? (
            <Line text={worker.deliveryError} />
          ) : null}
          {worker.pullRequests.map((pr) => (
            <Line
              key={`${pr.host}:${pr.repository}:${pr.number}`}
              text={`${pr.repository} #${pr.number}`}
            />
          ))}
          <Button label={m(msg("Open thread"))} onPress={() => props.openThread(worker.threadId)} />
          <ActiveWorkerStops
            {...props}
            botId={work.botId}
            workId={work.id}
            threadId={worker.threadId}
          />
          <WorkerInstruction
            {...props}
            workId={work.id}
            threadId={worker.threadId}
            canInstruct={canInstruct}
          />
        </View>
      ))}
    </View>
  );
}

function ActiveWorkerStops(
  props: WorkspaceProps & {
    readonly botId: BotId;
    readonly workId: BotWorkId;
    readonly threadId: ThreadId;
  },
) {
  const m = useMessages();
  const result = useAtomValue(
    bots.queries.activeWorkers({
      environmentId: props.environmentId,
      input: { botId: props.botId },
    }),
  );
  const canStop = useAtomValue(bots.commands.stopWork.permissionAtom(props.environmentId));
  const [requested, setRequested] = useState<ReadonlyArray<string>>([]);
  if (!AsyncResult.isSuccess(result)) return <ResultMessage failure={result._tag === "Failure"} />;
  return (
    <View layout={{ gap: 8 }}>
      {result.value
        .filter(
          (worker) =>
            worker.workId === props.workId &&
            worker.threadId === props.threadId &&
            worker.runId !== null,
        )
        .map((worker) => {
          if (worker.runId === null) return null;
          const input = { workId: worker.workId, threadId: worker.threadId, runId: worker.runId };
          const key = `${input.threadId}:${input.runId}`;
          return (
            <Button
              key={key}
              tone="danger"
              disabled={!canStop || props.busy || requested.includes(key)}
              label={requested.includes(key) ? m(msg("Stop requested")) : m(msg("Request stop"))}
              onPress={() =>
                void props
                  .run(
                    bots.commands.stopWork,
                    {
                      ...input,
                      commandId: props.ids.forInput("stop", {
                        environmentId: props.environmentId,
                        ...input,
                      }),
                    },
                    "stop",
                  )
                  .then((value) => {
                    if (value !== null) setRequested((current) => [...current, key]);
                  })
              }
            />
          );
        })}
    </View>
  );
}

function WorkerInstruction(
  props: WorkspaceProps & {
    readonly workId: BotWorkId;
    readonly threadId: ThreadId;
    readonly canInstruct: boolean;
  },
) {
  const m = useMessages();
  const draftKey = `instruction:${props.workId}:${props.threadId}`;
  const instruction = props.drafts[draftKey] ?? "";
  const setInstruction = (value: string) => props.setDraft(draftKey, value);
  const [fieldKey, setFieldKey] = useState(0);
  return (
    <View layout={{ gap: 8 }}>
      <Field
        key={fieldKey}
        value={instruction}
        onChange={setInstruction}
        placeholder={m(msg("Instructions"))}
      />
      <Button
        disabled={!props.canInstruct || props.busy || !instruction.trim()}
        label={m(msg("Send instructions"))}
        onPress={() =>
          void (async () => {
            const revision = props.draftRevision(draftKey);
            const input = {
              workId: props.workId,
              threadId: props.threadId,
              text: instruction.trim(),
            };
            const result = await props.run(
              bots.commands.instructWork,
              {
                ...input,
                commandId: props.ids.forInput("instruct", {
                  environmentId: props.environmentId,
                  ...input,
                }),
              },
              "instruct",
            );
            if (result !== null && props.clearDraftIfUnchanged(draftKey, instruction, revision)) {
              setFieldKey((key) => key + 1);
            }
          })()
        }
      />
    </View>
  );
}

function Offer(props: WorkspaceProps & { readonly offer: import("@t3tools/contracts").BotOffer }) {
  const m = useMessages();
  const canDecide = useAtomValue(bots.commands.decideOffer.permissionAtom(props.environmentId));
  const { offer } = props;
  const base = { receipt: offer.receipt, sourceThreadId: offer.sourceThreadId };
  return (
    <View layout={{ gap: 6, paddingTop: 8, paddingBottom: 8 }}>
      <Line
        text={
          offer.type === "ask_bot"
            ? `@${offer.handle}\n${offer.text}`
            : offer.type === "propose_memory"
              ? `@${offer.handle}\n${offer.text}`
              : offer.type === "propose_bot"
                ? `${offer.displayName} · ${offer.purpose}`
                : `${offer.title}\n@${offer.handle}\n${offer.prompt}`
        }
      />
      <Button
        compact
        label={m(msg("Open source"))}
        onPress={() => props.openThread(offer.sourceThreadId)}
      />
      {offer.type === "propose_bot" || offer.type === "create_schedule" ? (
        <Line muted text={m(msg("Review this on desktop."))} />
      ) : (
        <Button
          compact
          disabled={!canDecide || props.busy}
          label={offer.type === "ask_bot" ? m(msg("Send")) : m(msg("Save"))}
          onPress={() =>
            void props.run(bots.commands.decideOffer, {
              ...base,
              decision: offer.type === "ask_bot" ? "send" : "remember",
              botId: offer.botId,
            })
          }
        />
      )}
      <Button
        compact
        disabled={!canDecide || props.busy}
        label={m(msg("Reject"))}
        onPress={() => void props.run(bots.commands.decideOffer, { ...base, decision: "reject" })}
      />
    </View>
  );
}
function ScheduleReview(
  props: WorkspaceProps & { readonly review: import("@t3tools/contracts").BotScheduleReview },
) {
  const m = useMessages();
  const canDecide = useAtomValue(bots.commands.decideOffer.permissionAtom(props.environmentId));
  const { review } = props;
  const base = {
    receipt: review.receipt,
    sourceThreadId: review.sourceThreadId,
    botId: review.botId,
  };
  return (
    <View layout={{ gap: 8, paddingTop: 8, paddingBottom: 8 }}>
      <Text fontSize={16} fontWeight="medium">
        {review.title}
      </Text>
      <Line
        text={
          review.type === "missed_run"
            ? `${review.slotAt}\n${review.prompt}${review.action ? `\n${review.action}` : ""}`
            : review.text
        }
      />
      <Button
        label={m(msg("Open source"))}
        onPress={() => props.openThread(review.sourceThreadId)}
      />
      {review.type === "missed_run" && review.resultThreadId !== null ? (
        <Button
          label={m(msg("Open result"))}
          onPress={() =>
            review.type === "missed_run" &&
            review.resultThreadId !== null &&
            props.openThread(review.resultThreadId)
          }
        />
      ) : null}
      <Button
        disabled={!canDecide || props.busy}
        label={review.type === "missed_run" ? m(msg("Run now")) : m(msg("Save"))}
        onPress={() =>
          void props.run(bots.commands.decideOffer, {
            ...base,
            decision: review.type === "missed_run" ? "run_missed" : "save_draft",
          })
        }
      />
      <Button
        disabled={!canDecide || props.busy}
        label={review.type === "missed_run" ? m(msg("Skip")) : m(msg("Discard"))}
        onPress={() =>
          void props.run(bots.commands.decideOffer, {
            ...base,
            decision: review.type === "missed_run" ? "skip_missed" : "discard_draft",
          })
        }
      />
    </View>
  );
}
