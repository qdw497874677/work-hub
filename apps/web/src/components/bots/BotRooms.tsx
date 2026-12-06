import { useAtomValue } from "@effect/atom-react";
import {
  BotGroupId,
  BotRoomId,
  CommandId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ChatAttachment,
  type BotGroup,
  type BotId,
  type BotProfile,
  type BotRoomDetail,
  type BotRoomsSnapshot,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { useAssetUrls } from "~/assets/assetUrls";
import type { ComposerFileAttachment, ComposerImageAttachment } from "~/composerDraftStore";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  refreshExpiredAttachmentUploads,
  releaseDraftAttachments,
  retryAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "~/lib/attachmentUploadQueue";
import { attachmentUploadFailureText } from "~/lib/attachmentUploadState";
import { m } from "~/i18n/messages";
import { prepareImageForAttachment } from "~/lib/imageCompression";
import { randomUUID } from "~/lib/utils";
import { environmentServerConfigsAtom } from "~/state/server";
import { AttachmentImage } from "../media/AttachmentImage";
import {
  classifyComposerAttachmentFile,
  composerFileAttachmentMimeType,
  fileAttachmentCapabilityBlockReason,
  normalizeComposerImageFileMimeType,
} from "../chat/composerAttachmentFiles";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { useBotCommands } from "./botCommands";

export function BotRooms({
  environmentId,
  bots,
  initialRoomId = null,
}: {
  environmentId: EnvironmentId;
  bots: readonly BotProfile[];
  initialRoomId?: BotRoomId | null;
}) {
  const commands = useBotCommands(environmentId);
  const gt = useGT();
  const navigate = useNavigate();
  const [snapshot, setSnapshot] = useState<BotRoomsSnapshot | null>(null);
  const [selected, setSelected] = useState<BotRoomId | null>(initialRoomId);
  const selectedRef = useRef<BotRoomId | null>(initialRoomId);
  const [detail, setDetail] = useState<BotRoomDetail | null>(null);
  const [editing, setEditing] = useState<BotGroup | "new" | null>(null);
  const [roomName, setRoomName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function refresh() {
    setSnapshot(await commands.rooms());
  }
  async function openRoom(roomId: BotRoomId) {
    selectedRef.current = roomId;
    setSelected(roomId);
    if (roomId !== selected) setDetail(null);
    try {
      const next = await commands.room({ roomId });
      if (selectedRef.current === roomId) setDetail(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }
  async function act(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setBusy(false);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe to room revisions from the server
  useEffect(() => {
    let active = true;
    let sequence = 0;
    const load = () => {
      sequence = sequence + 1;
      const current = sequence;
      void commands
        .rooms()
        .then((next) => {
          if (active && current === sequence) setSnapshot(next);
        })
        .catch((e: unknown) => {
          if (active) setError(e instanceof Error ? e.message : String(e));
        });
      if (selected)
        void commands
          .room({ roomId: selected })
          .then((next) => {
            if (active && current === sequence && selectedRef.current === selected) setDetail(next);
          })
          .catch((e: unknown) => {
            if (active) setError(e instanceof Error ? e.message : String(e));
          });
    };
    load();
    const unsubscribe = commands.watch(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [commands, selected, selectedRef]);
  const group = snapshot?.groups.find((g) => g.id === detail?.room.groupId);
  return (
    <div className="grid min-h-0 gap-6 md:grid-cols-[15rem_minmax(0,1fr)]">
      <aside className="space-y-5">
        <div className="flex items-center justify-between">
          <h2 className="font-semibold">
            <T>Groups</T>
          </h2>
          <Button
            size="sm"
            variant="outline"
            disabled={!commands.canWrite}
            onClick={() => setEditing("new")}
          >
            <T>New group</T>
          </Button>
        </div>
        {snapshot?.groups.map((g) => (
          <section key={g.id} className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-sm font-medium">{g.name}</span>
              <Button
                size="xs"
                variant="ghost"
                disabled={!commands.canWrite}
                onClick={() => setEditing(g)}
              >
                <T>Edit</T>
              </Button>
            </div>
            {snapshot.rooms
              .filter((r) => r.groupId === g.id)
              .map((r) => (
                <Button
                  key={r.id}
                  size="sm"
                  variant={selected === r.id ? "secondary" : "ghost"}
                  onClick={() => void openRoom(r.id)}
                >
                  {r.name}
                </Button>
              ))}
            <form
              className="flex gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                void act(async () => {
                  const room = await commands.createRoom({
                    groupId: g.id,
                    name: roomName,
                    commandId: CommandId.make(randomUUID()),
                  });
                  setRoomName("");
                  await refresh();
                  await openRoom(room.id);
                });
              }}
            >
              <Input
                aria-label={gt`New room name`}
                value={roomName}
                onChange={(e) => setRoomName(e.target.value)}
              />
              <Button
                size="sm"
                type="submit"
                disabled={!commands.canWrite || busy || !roomName.trim()}
              >
                <T>Add</T>
              </Button>
            </form>
          </section>
        ))}
      </aside>
      <div className="min-w-0 space-y-5">
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        {editing ? (
          <GroupForm
            key={editing === "new" ? "new" : editing.id}
            {...(editing === "new" ? {} : { group: editing })}
            bots={bots}
            canWrite={commands.canWrite}
            onCancel={() => setEditing(null)}
            onSave={async (input) => {
              await commands.saveGroup(input);
              setEditing(null);
              await refresh();
            }}
          />
        ) : detail ? (
          <>
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-lg font-semibold">{detail.room.name}</h2>
                <p className="text-sm text-muted-foreground">{group?.name}</p>
              </div>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={() => void openRoom(detail.room.id)}>
                  <T>Refresh</T>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!commands.canWrite || busy}
                  onClick={() =>
                    void act(async () => {
                      await commands.stopRoom({ roomId: detail.room.id });
                      await openRoom(detail.room.id);
                    })
                  }
                >
                  <T>Stop discussion</T>
                </Button>
              </div>
            </div>
            <div className="space-y-4">
              {detail.posts.map((item) => {
                const root = detail.roots.find((r) => r.id === item.rootId);
                return (
                  <article key={item.id} className="border-b border-border pb-4">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <strong>{item.author.kind === "owner" ? gt`You` : item.author.name}</strong>
                      <time className="text-muted-foreground">
                        {new Date(item.createdAt).toLocaleString()}
                      </time>
                      {item.author.kind === "bot" ? (
                        <Button
                          variant="link"
                          size="xs"
                          onClick={() =>
                            void navigate({
                              to: "/$environmentId/$threadId",
                              params: {
                                environmentId,
                                threadId: item.author.kind === "bot" ? item.author.threadId : "",
                              },
                            })
                          }
                        >
                          <T>Open thread</T>
                        </Button>
                      ) : null}
                    </div>
                    <p className="mt-2 whitespace-pre-wrap text-sm">{item.text}</p>
                    <RoomPostAttachments
                      environmentId={environmentId}
                      attachments={item.attachments}
                    />
                    {item.unresolvedMentions.length ? (
                      <p className="mt-2 text-xs text-destructive">
                        <T>Could not deliver to:</T> {item.unresolvedMentions.join(", ")}
                      </p>
                    ) : null}
                    {root?.id === item.id && root.status === "paused" ? (
                      <div className="mt-3 space-y-2">
                        <p className="text-sm text-muted-foreground">{root.reason}</p>
                        <div className="flex gap-2">
                          <Button
                            size="sm"
                            disabled={!commands.canWrite || busy}
                            onClick={() =>
                              void act(async () => {
                                await commands.resolveRoot({
                                  roomId: detail.room.id,
                                  rootId: root.id,
                                  action: "continue",
                                });
                                await openRoom(detail.room.id);
                              })
                            }
                          >
                            <T>Continue</T>
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!commands.canWrite || busy}
                            onClick={() =>
                              void act(async () => {
                                await commands.resolveRoot({
                                  roomId: detail.room.id,
                                  rootId: root.id,
                                  action: "end",
                                });
                                await openRoom(detail.room.id);
                              })
                            }
                          >
                            <T>End</T>
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
            <RoomComposer
              key={`${environmentId}:${detail.room.id}`}
              environmentId={environmentId}
              roomId={detail.room.id}
              commands={commands}
              onAccepted={async () => {
                const next = await commands.room({ roomId: detail.room.id });
                if (selectedRef.current === detail.room.id) setDetail(next);
              }}
            />
          </>
        ) : (
          <p className="text-sm text-muted-foreground">
            <T>Choose a room or create a group to start a discussion.</T>
          </p>
        )}
      </div>
    </div>
  );
}

type RoomAttachment = ComposerImageAttachment | ComposerFileAttachment;

function RoomPostAttachments({
  environmentId,
  attachments,
}: {
  environmentId: EnvironmentId;
  attachments: readonly ChatAttachment[];
}) {
  const urls = useAssetUrls(
    environmentId,
    attachments.map((attachment) => ({ _tag: "attachment" as const, attachmentId: attachment.id })),
  );
  if (!attachments.length) return null;
  return (
    <div className="mt-3 flex flex-wrap gap-2">
      {attachments.map((attachment, index) => {
        const url = urls[index];
        return url ? (
          <a
            key={attachment.id}
            href={url}
            target="_blank"
            rel="noreferrer"
            className="max-w-52 overflow-hidden rounded-md border border-border text-sm hover:underline"
          >
            {attachment.type === "image" ? (
              <AttachmentImage
                name={attachment.name}
                mimeType={attachment.mimeType}
                src={url}
                alt={attachment.name}
                className="h-28 w-40 object-cover"
              />
            ) : null}
            <span className="block truncate px-2 py-1">{attachment.name}</span>
          </a>
        ) : (
          <span
            key={attachment.id}
            className="rounded-md border border-border px-2 py-1 text-sm text-muted-foreground"
          >
            {attachment.name}
          </span>
        );
      })}
    </div>
  );
}

function RoomComposer({
  environmentId,
  roomId,
  commands,
  onAccepted,
}: {
  environmentId: EnvironmentId;
  roomId: BotRoomId;
  commands: ReturnType<typeof useBotCommands>;
  onAccepted: () => Promise<void>;
}) {
  const gt = useGT();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const uploads = useAttachmentUploadStore((state) => state.uploadsByImageId);
  const config = configs.get(environmentId);
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<RoomAttachment[]>([]);
  const attachmentsRef = useRef<RoomAttachment[]>([]);
  const alive = useRef(true);
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const updateAttachments = (next: RoomAttachment[]) => {
    attachmentsRef.current = next;
    setAttachments(next);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release this room's pending uploads and local previews on navigation
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (!sending.current) {
        releaseDraftAttachments(attachmentsRef.current);
        for (const attachment of attachmentsRef.current)
          if (attachment.type === "image") URL.revokeObjectURL(attachment.previewUrl);
        attachmentsRef.current = [];
      }
    };
  }, [attachmentsRef, alive, sending]);
  async function addFiles(files: File[]) {
    setBusy(true);
    setError(null);
    try {
      if (attachmentsRef.current.length + files.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        setError(gt`Too many attachments.`);
      } else
        for (const source of files) {
          const kind = classifyComposerAttachmentFile(source);
          if (!source.size || kind === "unsupported-image") {
            setError(gt`This attachment could not be added.`);
            break;
          }
          let attachment: RoomAttachment;
          if (kind === "image") {
            const result = await prepareImageForAttachment(
              normalizeComposerImageFileMimeType(source),
              PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
            );
            if (!alive.current) return;
            if (!result.ok) {
              setError(gt`This image could not be added.`);
              break;
            }
            const file = result.file;
            attachment = {
              type: "image",
              id: randomUUID(),
              name: file.name || "image",
              mimeType: file.type,
              sizeBytes: file.size,
              file,
              previewUrl: URL.createObjectURL(file),
            };
          } else {
            const reason = fileAttachmentCapabilityBlockReason({
              files: [{ name: source.name, sizeBytes: source.size }],
              attachmentUploadsCapabilityKnown: config !== undefined,
              supportsAttachmentUploads: config !== undefined,
              maxFileAttachmentBytes:
                config?.environment.capabilities.fileAttachments?.maxUploadBytes ?? null,
            });
            if (reason) {
              setError(reason);
              break;
            }
            const mimeType = composerFileAttachmentMimeType(source);
            const file =
              source.type === mimeType
                ? source
                : new File([source], source.name, {
                    type: mimeType,
                    lastModified: source.lastModified,
                  });
            attachment = {
              type: "file",
              id: randomUUID(),
              name: file.name || "file",
              mimeType,
              sizeBytes: file.size,
              file,
            };
          }
          if (!alive.current) return;
          updateAttachments([...attachmentsRef.current, attachment]);
          startAttachmentUpload({ environmentId, image: attachment });
        }
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : String(cause));
    }
    if (alive.current) setBusy(false);
  }
  async function post(staged: readonly RoomAttachment[]) {
    for (const image of staged) startAttachmentUpload({ environmentId, image });
    await awaitAttachmentUploads(staged.map((item) => item.id));
    await refreshExpiredAttachmentUploads({ environmentId, images: staged });
    if (!alive.current) return;
    const uploaded = getUploadedAttachments({ environmentId, images: staged });
    if (!uploaded) {
      setError(gt`Retry or remove failed uploads before sending.`);
      return;
    }
    await commands.post({
      roomId,
      commandId: CommandId.make(randomUUID()),
      text,
      attachments: uploaded,
    });
    releaseDraftAttachments(staged);
    for (const attachment of staged)
      if (attachment.type === "image") URL.revokeObjectURL(attachment.previewUrl);
    attachmentsRef.current = [];
    if (alive.current) {
      setAttachments([]);
      setText("");
      await onAccepted();
    }
  }
  async function send() {
    if (sending.current) return;
    setBusy(true);
    setError(null);
    sending.current = true;
    await post(attachmentsRef.current).catch((cause: unknown) => {
      if (alive.current) setError(cause instanceof Error ? cause.message : String(cause));
    });
    sending.current = false;
    if (!alive.current) {
      releaseDraftAttachments(attachmentsRef.current);
      for (const attachment of attachmentsRef.current)
        if (attachment.type === "image") URL.revokeObjectURL(attachment.previewUrl);
      attachmentsRef.current = [];
    } else setBusy(false);
  }
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <Textarea
        aria-label={gt`Message`}
        placeholder={gt`Write a message. Use @handle or @everyone to choose recipients.`}
        value={text}
        disabled={busy || !commands.canWrite}
        onChange={(event) => setText(event.target.value)}
      />
      {attachments.length ? (
        <div className="flex flex-wrap gap-2">
          {attachments.map((attachment) => {
            const upload = uploads[attachment.id];
            return (
              <div
                key={attachment.id}
                className="flex max-w-64 items-center gap-2 rounded-md border border-border p-2 text-sm"
              >
                {attachment.type === "image" ? (
                  <AttachmentImage
                    name={attachment.name}
                    mimeType={attachment.mimeType}
                    src={attachment.previewUrl}
                    alt={attachment.name}
                    className="size-10 rounded object-cover"
                  />
                ) : null}
                <span className="truncate">{attachment.name}</span>
                {upload?.status === "uploading" ? (
                  <span className="text-muted-foreground">
                    <T>Uploading…</T>
                  </span>
                ) : null}
                {upload?.status === "failed" ? (
                  <>
                    <span role="alert" className="text-destructive">
                      {attachmentUploadFailureText(upload, m)}
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => retryAttachmentUpload({ environmentId, image: attachment })}
                    >
                      <T>Retry</T>
                    </Button>
                  </>
                ) : null}
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    releaseDraftAttachments([attachment]);
                    if (attachment.type === "image") URL.revokeObjectURL(attachment.previewUrl);
                    updateAttachments(
                      attachmentsRef.current.filter((item) => item.id !== attachment.id),
                    );
                  }}
                >
                  <T>Remove</T>
                </Button>
              </div>
            );
          })}
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-sm">
          <span className="sr-only">
            <T>Add attachments</T>
          </span>
          <input
            type="file"
            multiple
            disabled={busy || !commands.canWrite}
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = "";
              if (files.length) void addFiles(files);
            }}
          />
        </label>
        <Button
          type="submit"
          disabled={!commands.canWrite || busy || (!text.trim() && !attachments.length)}
        >
          <T>Send</T>
        </Button>
      </div>
    </form>
  );
}

function GroupForm({
  group,
  bots,
  canWrite,
  onSave,
  onCancel,
}: {
  group?: BotGroup;
  bots: readonly BotProfile[];
  canWrite: boolean;
  onSave: (input: import("@t3tools/contracts").BotGroupSaveInput) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(group?.name ?? "");
  const [botIds, setBotIds] = useState<readonly BotId[]>(group?.botIds ?? []);
  const [reply, setReply] = useState(group?.defaultReply.mode ?? "mention-only");
  const [designated, setDesignated] = useState<BotId | null>(
    group?.defaultReply.mode === "designated" ? group.defaultReply.botId : null,
  );
  const [rounds, setRounds] = useState(group?.maxRounds ?? 3);
  const [replies, setReplies] = useState(group?.maxReplies ?? 10);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function save() {
    setBusy(true);
    setError(null);
    try {
      await onSave({
        commandId: CommandId.make(randomUUID()),
        ...(group ? { groupId: BotGroupId.make(group.id) } : {}),
        name,
        botIds,
        defaultReply:
          reply === "designated" && designated
            ? { mode: "designated", botId: designated }
            : reply === "everyone"
              ? { mode: "everyone" }
              : { mode: "mention-only" },
        maxRounds: rounds,
        maxReplies: replies,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setBusy(false);
  }
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h2 className="text-lg font-semibold">{group ? <T>Edit group</T> : <T>New group</T>}</h2>
      <label className="block space-y-1 text-sm">
        <span>
          <T>Name</T>
        </span>
        <Input required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">
          <T>Members</T>
        </legend>
        {bots.map((bot) => (
          <label key={bot.id} className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={botIds.includes(bot.id)}
              onChange={(e) =>
                setBotIds(
                  e.target.checked ? [...botIds, bot.id] : botIds.filter((id) => id !== bot.id),
                )
              }
            />
            {bot.displayName} <span className="text-muted-foreground">@{bot.handle}</span>
          </label>
        ))}
      </fieldset>
      <label className="block space-y-1 text-sm">
        <span>
          <T>Default recipients</T>
        </span>
        <Select
          value={reply}
          onValueChange={(value) => {
            if (value) setReply(value);
          }}
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="mention-only">
              <T>Only mentioned members</T>
            </SelectItem>
            <SelectItem value="everyone">
              <T>All members</T>
            </SelectItem>
            <SelectItem value="designated">
              <T>One member</T>
            </SelectItem>
          </SelectPopup>
        </Select>
      </label>
      {reply === "designated" ? (
        <label className="block space-y-1 text-sm">
          <span>
            <T>Default member</T>
          </span>
          <Select value={designated} onValueChange={setDesignated}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {bots
                .filter((b) => botIds.includes(b.id))
                .map((b) => (
                  <SelectItem key={b.id} value={b.id}>
                    {b.displayName}
                  </SelectItem>
                ))}
            </SelectPopup>
          </Select>
        </label>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-sm">
          <span>
            <T>Maximum rounds</T>
          </span>
          <Input
            type="number"
            min={1}
            max={5}
            value={rounds}
            onChange={(e) => setRounds(Number(e.target.value))}
          />
        </label>
        <label className="space-y-1 text-sm">
          <span>
            <T>Maximum replies</T>
          </span>
          <Input
            type="number"
            min={1}
            max={20}
            value={replies}
            onChange={(e) => setReplies(Number(e.target.value))}
          />
        </label>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex gap-2">
        <Button
          type="submit"
          disabled={
            !canWrite ||
            busy ||
            (reply === "designated" && (!designated || !botIds.includes(designated)))
          }
        >
          <T>Save</T>
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
      </div>
    </form>
  );
}
