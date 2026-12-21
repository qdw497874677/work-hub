import { useAtomValue } from "@effect/atom-react";
import {
  BotGroupId,
  BotRoomId,
  CommandId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type BotGroup,
  type BotId,
  type BotPostId,
  type BotProfile,
  type BotRoomDetail,
  type BotRoomsSnapshot,
  type ChatAttachment,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  ChevronDownIcon,
  HashIcon,
  MessageSquarePlusIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SquareIcon,
} from "lucide-react";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";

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
import { prepareImageForAttachment } from "~/lib/imageCompression";
import { cn, randomUUID } from "~/lib/utils";
import { environmentServerConfigsAtom } from "~/state/server";
import { ComposerAttachButton, ComposerAttachInput } from "../chat/ComposerAttachmentStrip";
import { ComposerSurface } from "../chat/ComposerSurface";
import {
  classifyComposerAttachmentFile,
  composerFileAttachmentMimeType,
  fileAttachmentCapabilityBlockReason,
  normalizeComposerImageFileMimeType,
} from "../chat/composerAttachmentFiles";
import { AttachmentImage } from "../media/AttachmentImage";
import { SettingsGroup } from "../settings/SettingsGroup";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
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
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { BotAvatarBadge } from "./BotProfileForm";
import { BotRoomRemoteDialog } from "./BotRoomRemoteDialog";
import { useBotCommands } from "./botCommands";
import { findRoomMentionQuery, insertRoomMention, type RoomMentionQuery } from "./botPresentation";
import { createRetryableItemCommand } from "./retryableItemCommand";

export function BotRooms({
  environmentId,
  bots,
  initialRoomId = null,
  initialRootId = null,
}: {
  environmentId: EnvironmentId;
  bots: readonly BotProfile[];
  initialRoomId?: BotRoomId | null;
  initialRootId?: BotPostId | null;
}) {
  const commands = useBotCommands(environmentId);
  const gt = useGT();
  const navigate = useNavigate();
  const [snapshot, setSnapshot] = useState<BotRoomsSnapshot | null>(null);
  const selected = initialRoomId;
  const rootId = initialRootId;
  const [detail, setDetail] = useState<BotRoomDetail | null>(null);
  const [earlierCursor, setEarlierCursor] = useState<BotPostId | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const refreshRoomRef = useRef<(() => Promise<void>) | null>(null);
  const loadEarlierRef = useRef<(() => Promise<void>) | null>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  const historyPositionRef = useRef<{
    scope: string;
    first: BotPostId | undefined;
    last: BotPostId | undefined;
    height: number;
  } | null>(null);
  const followHistoryRef = useRef(true);
  const [editing, setEditing] = useState<BotGroup | "new" | null>(null);
  const [roomDraftGroupId, setRoomDraftGroupId] = useState<BotGroupId | null>(null);
  const [roomName, setRoomName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const composerRef = useRef<{ reply: (handle: string) => void }>(null);

  async function refresh() {
    setSnapshot(await commands.rooms());
  }

  function openRoom(roomId: BotRoomId) {
    if (roomId === selected && rootId === null) return;
    void navigate({ to: "/bots", search: { env: environmentId, section: "rooms", room: roomId } });
  }

  function clearRoom() {
    void navigate({ to: "/bots", search: { env: environmentId, section: "rooms" } });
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
    let currentDetail: BotRoomDetail | null = null;
    let earlier: BotPostId | null = null;
    let running = false;
    let pending = false;
    let loading = false;
    const valid = () => active;
    const scope = rootId ? { rootId } : {};
    const publish = () => {
      if (!valid()) return;
      setDetail(currentDetail);
      setEarlierCursor(earlier);
    };
    const merge = (page: BotRoomDetail, direction: "before" | "after") => {
      if (!currentDetail) {
        currentDetail = page;
        return;
      }
      const posts = new Map(
        (direction === "before"
          ? [...page.posts, ...currentDetail.posts]
          : [...currentDetail.posts, ...page.posts]
        ).map((post) => [post.id, post]),
      );
      currentDetail = {
        ...page,
        posts: [...posts.values()],
      };
    };
    const report = (e: unknown) => {
      if (valid()) setError(e instanceof Error ? e.message : String(e));
    };
    const updateRoom = async () => {
      if (!selected || !valid()) return;
      if (running) {
        pending = true;
        return;
      }
      running = true;
      do {
        pending = false;
        try {
          if (!currentDetail) {
            const page = await commands.room({ roomId: selected, ...scope });
            if (!valid()) break;
            currentDetail = page;
            earlier = page.nextCursor;
            publish();
          } else {
            let after = currentDetail.posts.at(-1)?.id;
            if (!after) {
              const page = await commands.room({ roomId: selected, ...scope });
              if (!valid()) break;
              merge(page, "after");
              earlier = page.nextCursor;
              publish();
              after = page.posts.at(-1)?.id;
            }
            while (after && valid()) {
              const page = await commands.room({ roomId: selected, after, ...scope });
              if (!valid()) break;
              merge(page, "after");
              publish();
              const last = page.posts.at(-1)?.id;
              if (!page.nextCursor || !last || last === after) break;
              after = last;
            }
          }
        } catch (e) {
          report(e);
        }
      } while (pending && valid());
      running = false;
    };
    const loadEarlier = async () => {
      if (!selected || !earlier || loading || !valid()) return;
      loading = true;
      setLoadingEarlier(true);
      try {
        const page = await commands.room({ roomId: selected, before: earlier, ...scope });
        if (valid()) {
          merge(page, "before");
          earlier = page.posts.length && page.nextCursor !== earlier ? page.nextCursor : null;
          publish();
        }
      } catch (e) {
        report(e);
      }
      loading = false;
      if (valid()) setLoadingEarlier(false);
    };
    refreshRoomRef.current = updateRoom;
    loadEarlierRef.current = loadEarlier;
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
      void updateRoom();
    };
    load();
    const unsubscribe = commands.watch(load);
    return () => {
      active = false;
      if (refreshRoomRef.current === updateRoom) refreshRoomRef.current = null;
      if (loadEarlierRef.current === loadEarlier) loadEarlierRef.current = null;
      unsubscribe();
    };
  }, [commands, selected, rootId, refreshRoomRef, loadEarlierRef]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronize the history scroll position with appended and prepended posts
  useLayoutEffect(() => {
    const history = historyRef.current;
    if (!history || !detail || detail.room.id !== selected) {
      historyPositionRef.current = null;
      return;
    }
    const scope = `${selected}:${rootId ?? ""}`;
    const first = detail.posts[0]?.id;
    const last = detail.posts.at(-1)?.id;
    const previous = historyPositionRef.current;
    if (!previous || previous.scope !== scope) {
      history.scrollTop = history.scrollHeight;
      followHistoryRef.current = true;
    } else if (first !== previous.first && last === previous.last) {
      history.scrollTop += history.scrollHeight - previous.height;
    } else if (last !== previous.last && followHistoryRef.current) {
      history.scrollTop = history.scrollHeight;
    }
    historyPositionRef.current = { scope, first, last, height: history.scrollHeight };
  }, [detail, selected, rootId]);

  const group = snapshot?.groups.find((g) => g.id === detail?.room.groupId);
  const groupMembers = group
    ? bots.filter((bot) => group.botIds.includes(bot.id) && !bot.paused && !bot.archivedAt)
    : [];

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 gap-5 md:grid-cols-[16rem_minmax(0,1fr)]">
      <aside
        className={cn("min-h-0 space-y-4 overflow-y-auto", selected !== null && "max-md:hidden")}
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">
            <T>Groups</T>
          </h2>
          <Button
            size="xs"
            variant="outline"
            disabled={!commands.canWrite}
            onClick={() => setEditing("new")}
          >
            <PlusIcon />
            <T>New group</T>
          </Button>
        </div>

        {snapshot?.groups.length === 0 ? (
          <SettingsGroup divided={false}>
            <Empty size="compact">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <MessageSquarePlusIcon />
                </EmptyMedia>
                <EmptyTitle>
                  <T>No groups yet</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>Create a group to host multi-bot rooms and @mentions.</T>
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button size="sm" disabled={!commands.canWrite} onClick={() => setEditing("new")}>
                  <PlusIcon />
                  <T>New group</T>
                </Button>
              </EmptyContent>
            </Empty>
          </SettingsGroup>
        ) : (
          snapshot?.groups.map((g) => {
            const groupRooms = snapshot.rooms.filter((r) => r.groupId === g.id);
            const addingHere = roomDraftGroupId === g.id;
            return (
              <SettingsGroup key={g.id} className="p-3" divided={false}>
                <section className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <span className="block truncate text-sm font-medium">{g.name}</span>
                      <span className="text-xs text-muted-foreground">
                        {gt`${plural(
                          { count: g.botIds.length },
                          {
                            one: part`${{ count: g.botIds.length }} member`,
                            other: part`${{ count: g.botIds.length }} members`,
                          },
                        )}`}
                      </span>
                    </div>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Edit group ${{ name: g.name }}`}
                      disabled={!commands.canWrite}
                      onClick={() => setEditing(g)}
                    >
                      <PencilIcon />
                    </Button>
                  </div>

                  <div className="space-y-1">
                    {groupRooms.map((r) => (
                      <Button
                        key={r.id}
                        size="sm"
                        variant={selected === r.id ? "secondary" : "ghost"}
                        className="w-full justify-start"
                        onClick={() => openRoom(r.id)}
                      >
                        <HashIcon className="size-3.5 shrink-0 opacity-70" />
                        <span className="truncate">{r.name}</span>
                      </Button>
                    ))}
                  </div>

                  {addingHere ? (
                    <form
                      className="flex gap-1.5"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void act(async () => {
                          const room = await commands.createRoom({
                            groupId: g.id,
                            name: roomName.trim(),
                            commandId: CommandId.make(randomUUID()),
                          });
                          setRoomName("");
                          setRoomDraftGroupId(null);
                          await refresh();
                          openRoom(room.id);
                        });
                      }}
                    >
                      <Input
                        aria-label={gt`New room name`}
                        placeholder={gt`Room name`}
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
                  ) : (
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      className="w-full justify-start"
                      disabled={!commands.canWrite}
                      onClick={() => {
                        setRoomDraftGroupId(g.id);
                        setRoomName("");
                      }}
                    >
                      <PlusIcon />
                      <T>Add room</T>
                    </Button>
                  )}
                </section>
              </SettingsGroup>
            );
          })
        )}
      </aside>

      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-col gap-4 overflow-hidden",
          selected === null && "max-md:hidden",
        )}
      >
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}

        {detail ? (
          <>
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border/70 pb-3">
              <div className="flex min-w-0 items-center gap-2">
                <Button
                  size="icon-sm"
                  variant="ghost"
                  className="md:hidden"
                  aria-label={gt`Back to groups`}
                  onClick={clearRoom}
                >
                  <ArrowLeftIcon />
                </Button>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <HashIcon aria-hidden="true" className="size-4 text-muted-foreground" />
                    <h2 className="truncate text-base font-semibold">{detail.room.name}</h2>
                  </div>
                  {group ? (
                    <p className="truncate text-xs text-muted-foreground">
                      {group.name} ·{" "}
                      {groupMembers.map((member) => `@${member.handle}`).join(", ") ||
                        gt`No active members`}
                    </p>
                  ) : null}
                </div>
              </div>
              <div className="flex shrink-0 gap-2">
                <Button variant="outline" size="sm" onClick={() => void refreshRoomRef.current?.()}>
                  <RefreshCwIcon />
                  <T>Refresh</T>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!commands.canWrite || busy}
                  onClick={() =>
                    void act(async () => {
                      await commands.stopRoom({ roomId: detail.room.id });
                      await refreshRoomRef.current?.();
                    })
                  }
                >
                  <SquareIcon />
                  <T>Stop discussion</T>
                </Button>
              </div>
            </div>

            <div
              ref={historyRef}
              role="region"
              aria-label={gt`Conversation history`}
              tabIndex={0}
              className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1 [overflow-anchor:none]"
              onScroll={(event) => {
                const history = event.currentTarget;
                followHistoryRef.current =
                  history.scrollHeight - history.scrollTop - history.clientHeight < 48;
              }}
            >
              {rootId ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card/40 px-3 py-2 text-sm">
                  <span className="text-muted-foreground">
                    <T>Showing one discussion</T>
                  </span>
                  <Button variant="ghost" size="sm" onClick={() => openRoom(detail.room.id)}>
                    <T>Return to room history</T>
                  </Button>
                </div>
              ) : null}
              {detail.pausedRoots
                .filter((root) => !detail.posts.some((post) => post.id === root.id))
                .map((root) => (
                  <div
                    key={root.id}
                    className="space-y-2 rounded-lg border border-warning/30 bg-warning/8 p-3.5"
                  >
                    <p className="text-sm font-medium">
                      <T>Paused discussion</T>
                    </p>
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
                            await refreshRoomRef.current?.();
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
                            await refreshRoomRef.current?.();
                          })
                        }
                      >
                        <T>End</T>
                      </Button>
                    </div>
                  </div>
                ))}
              <div className="space-y-3">
                {earlierCursor ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={loadingEarlier}
                    onClick={() => void loadEarlierRef.current?.()}
                  >
                    {loadingEarlier ? <T>Loading…</T> : <T>Load earlier</T>}
                  </Button>
                ) : null}
                {detail.posts.map((item) => {
                  const root = detail.pausedRoots.find((r) => r.id === item.rootId);
                  const author = item.author;
                  const authorBot =
                    author.kind === "bot"
                      ? bots.find((candidate) => candidate.id === author.botId)
                      : undefined;
                  return (
                    <article
                      key={item.id}
                      className="rounded-xl border border-border/60 bg-card/30 px-4 py-3.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                        <div className="flex items-center gap-2">
                          {authorBot ? <BotAvatarBadge bot={authorBot} size="xs" /> : null}
                          <strong className="font-medium">
                            {item.author.kind === "owner" ? gt`You` : item.author.name}
                          </strong>
                          {item.author.kind === "remote" ? (
                            <span className="min-w-0 break-all text-xs text-muted-foreground">
                              <T>Device</T>: {item.author.peerId}
                            </span>
                          ) : null}
                          <time className="text-xs text-muted-foreground">
                            {new Date(item.createdAt).toLocaleString()}
                          </time>
                        </div>
                        {item.author.kind === "bot" ? (
                          <div className="flex items-center gap-2">
                            <Button
                              variant="link"
                              size="xs"
                              disabled={!commands.canWrite || !authorBot}
                              onClick={() => {
                                if (authorBot) composerRef.current?.reply(authorBot.handle);
                              }}
                            >
                              <T>Mention</T>
                            </Button>
                            <Button
                              variant="link"
                              size="xs"
                              onClick={() =>
                                void navigate({
                                  to: "/$environmentId/$threadId",
                                  params: {
                                    environmentId,
                                    threadId:
                                      item.author.kind === "bot" ? item.author.threadId : "",
                                  },
                                })
                              }
                            >
                              <T>Open thread</T>
                            </Button>
                          </div>
                        ) : null}
                      </div>
                      <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed">
                        {item.text}
                      </p>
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
                        <div className="mt-3 space-y-2 rounded-lg border border-warning/30 bg-warning/8 p-3">
                          <p className="text-xs text-muted-foreground">{root.reason}</p>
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
                                  await refreshRoomRef.current?.();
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
                                  await refreshRoomRef.current?.();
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
            </div>

            <RoomComposer
              key={`${environmentId}:${detail.room.id}`}
              ref={composerRef}
              environmentId={environmentId}
              roomId={detail.room.id}
              members={groupMembers}
              group={group}
              bots={bots}
              onEditGroup={() => group && setEditing(group)}
              commands={commands}
              onAccepted={async () => {
                if (rootId) openRoom(detail.room.id);
                else {
                  followHistoryRef.current = true;
                  await refreshRoomRef.current?.();
                }
              }}
            />
          </>
        ) : (
          <SettingsGroup divided={false} className="my-auto">
            <Empty size="compact">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <HashIcon />
                </EmptyMedia>
                <EmptyTitle>
                  <T>Select a room</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>Choose a room on the left or create a group to start a discussion.</T>
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </SettingsGroup>
        )}
      </div>

      <Dialog
        open={editing !== null}
        onOpenChange={(open) => (!open ? setEditing(null) : undefined)}
      >
        <DialogPopup>
          {editing ? (
            <GroupForm
              key={editing === "new" ? "new" : editing.id}
              {...(editing === "new" ? {} : { group: editing })}
              bots={bots}
              canWrite={commands.canWrite}
              onSave={async (input) => {
                await commands.saveGroup(input);
                setEditing(null);
                await refresh();
              }}
            />
          ) : null}
        </DialogPopup>
      </Dialog>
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
  ref,
  environmentId,
  roomId,
  members,
  group,
  bots,
  onEditGroup,
  commands,
  onAccepted,
}: {
  ref: Ref<{ reply: (handle: string) => void }>;
  environmentId: EnvironmentId;
  roomId: BotRoomId;
  members: readonly BotProfile[];
  group: BotGroup | undefined;
  bots: readonly BotProfile[];
  onEditGroup: () => void;
  commands: ReturnType<typeof useBotCommands>;
  onAccepted: () => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const uploads = useAttachmentUploadStore((state) => state.uploadsByImageId);
  const config = configs.get(environmentId);
  const [text, setText] = useState("");
  const [mentionQuery, setMentionQuery] = useState<RoomMentionQuery | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [attachments, setAttachments] = useState<RoomAttachment[]>([]);
  const attachmentsRef = useRef<RoomAttachment[]>([]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const alive = useRef(true);
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attachInputRef = useRef<HTMLInputElement>(null);
  const [postCommand] = useState(createRetryableItemCommand);
  const [remoteCommand] = useState(createRetryableItemCommand);
  const [remoteText, setRemoteText] = useState<string | null>(null);
  const [audienceOpen, setAudienceOpen] = useState(false);

  function reply(handle: string) {
    if (busy || !commands.canWrite) return;
    const mentionPattern = new RegExp(
      `(^|[^\\p{L}\\p{N}_.@\\\\])@${handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}_-])`,
      "iu",
    );
    const existing = mentionPattern.exec(text);
    const separator = text && !/\s$/u.test(text) ? " " : "";
    const { nextText, nextCursor } = existing
      ? { nextText: text, nextCursor: existing.index + existing[0].length }
      : insertRoomMention(text, { start: text.length, end: text.length, query: "" }, handle);
    const finalText = existing ? nextText : `${text}${separator}${nextText.slice(text.length)}`;
    if (finalText !== text) postCommand.invalidate();
    setText(finalText);
    setMentionQuery(null);
    setMentionIndex(0);
    queueMicrotask(() => {
      const node = textareaRef.current;
      if (!node) return;
      const cursor = nextCursor + (existing ? 0 : separator.length);
      node.focus();
      node.setSelectionRange(cursor, cursor);
    });
  }
  useImperativeHandle(ref, () => ({ reply }));

  const defaultReply = group?.defaultReply;
  const defaultMemberId = defaultReply?.mode === "designated" ? defaultReply.botId : null;
  const defaultMember = bots.find((bot) => bot.id === defaultMemberId);

  const mentionCandidates = (() => {
    if (!mentionQuery) return [];
    const everyone = "everyone".includes(mentionQuery.query)
      ? [
          {
            key: "everyone",
            handle: "everyone",
            label: "@everyone",
            description: gt`All active group members`,
            bot: undefined,
          },
        ]
      : [];
    const matchingBots = members
      .filter(
        (member) =>
          member.handle.includes(mentionQuery.query) ||
          member.displayName.toLowerCase().includes(mentionQuery.query),
      )
      .map((member) => ({
        key: member.id,
        handle: member.handle,
        label: `@${member.handle}`,
        description: member.displayName,
        bot: member,
      }));
    return [...everyone, ...matchingBots].slice(0, 8);
  })();
  const boundedMentionIndex =
    mentionCandidates.length === 0 ? 0 : Math.min(mentionIndex, mentionCandidates.length - 1);

  const updateAttachments = (next: RoomAttachment[]) => {
    postCommand.invalidate();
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

  function pickMention(handle: string) {
    if (!mentionQuery) return;
    const { nextText, nextCursor } = insertRoomMention(text, mentionQuery, handle);
    if (nextText !== text) postCommand.invalidate();
    setText(nextText);
    setMentionQuery(null);
    setMentionIndex(0);
    queueMicrotask(() => {
      const node = textareaRef.current;
      if (!node) return;
      node.focus();
      node.setSelectionRange(nextCursor, nextCursor);
    });
  }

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
            const reason = fileAttachmentCapabilityBlockReason(
              {
                environmentId,
                files: [{ name: source.name, sizeBytes: source.size }],
                attachmentUploadsCapabilityKnown: config !== undefined,
                supportsAttachmentUploads: config !== undefined,
                maxFileAttachmentBytes:
                  config?.environment.capabilities.fileAttachments?.maxUploadBytes ?? null,
              },
              m,
            );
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
    await postCommand.run(
      { roomId, text, attachmentIds: staged.map((item) => item.id) },
      ({ commandId }) => commands.post({ roomId, commandId, text, attachments: uploaded }),
    );
    releaseDraftAttachments(staged);
    for (const attachment of staged)
      if (attachment.type === "image") URL.revokeObjectURL(attachment.previewUrl);
    attachmentsRef.current = [];
    if (alive.current) {
      setAttachments([]);
      setText("");
      setMentionQuery(null);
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
      className="relative max-h-1/2 shrink-0"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      {mentionCandidates.length > 0 ? (
        <div
          role="listbox"
          aria-label={gt`Mention recipients`}
          className="dropdown-glass absolute inset-x-0 bottom-full z-20 mb-1.5 max-h-52 overflow-y-auto rounded-xl border border-border p-1 shadow-lg"
        >
          {mentionCandidates.map((candidate, index) => (
            <button
              key={candidate.key}
              type="button"
              role="option"
              aria-selected={index === boundedMentionIndex}
              className={cn(
                "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors",
                index === boundedMentionIndex
                  ? "bg-accent text-accent-foreground"
                  : "hover:bg-accent/50",
              )}
              onMouseDown={(event) => {
                event.preventDefault();
                pickMention(candidate.handle);
              }}
            >
              <span className="flex min-w-0 items-center gap-2">
                {candidate.bot ? <BotAvatarBadge bot={candidate.bot} size="xs" /> : null}
                <span className="truncate font-mono text-xs font-medium">{candidate.label}</span>
              </span>
              <span className="truncate text-xs text-muted-foreground">
                {candidate.description}
              </span>
            </button>
          ))}
        </div>
      ) : null}
      <ComposerAttachInput
        ref={attachInputRef}
        onPickFiles={(files) => {
          if (!busy && commands.canWrite && files.length) void addFiles(files);
        }}
      />
      <ComposerSurface.Shell>
        <ComposerSurface.Host className="space-y-2 p-3">
          <Textarea
            ref={textareaRef}
            aria-label={gt`Message`}
            placeholder={gt`Write a message. Type @ to mention a bot or @everyone.`}
            value={text}
            disabled={busy || !commands.canWrite}
            onChange={(event) => {
              const nextValue = event.target.value;
              const cursor = event.target.selectionStart ?? nextValue.length;
              if (nextValue !== text) postCommand.invalidate();
              setText(nextValue);
              setMentionQuery(findRoomMentionQuery(nextValue, cursor));
              setMentionIndex(0);
            }}
            onKeyDown={(event) => {
              if (mentionCandidates.length === 0) return;
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setMentionIndex((index) => (index + 1) % mentionCandidates.length);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setMentionIndex(
                  (index) => (index - 1 + mentionCandidates.length) % mentionCandidates.length,
                );
              } else if (event.key === "Enter" || event.key === "Tab") {
                event.preventDefault();
                const choice = mentionCandidates[boundedMentionIndex];
                if (choice) pickMention(choice.handle);
              } else if (event.key === "Escape") {
                event.preventDefault();
                setMentionQuery(null);
              }
            }}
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
                          onClick={() =>
                            retryAttachmentUpload({ environmentId, image: attachment })
                          }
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
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              <ComposerAttachButton
                disabled={busy || !commands.canWrite}
                onOpenPicker={() => attachInputRef.current?.click()}
              />
              {group ? (
                <Popover open={audienceOpen} onOpenChange={setAudienceOpen}>
                  <PopoverTrigger
                    render={
                      <Button type="button" variant="ghost" size="sm" className="max-w-full" />
                    }
                  >
                    <span className="min-w-0 truncate">
                      <T>Default replies</T>:{" "}
                      {group.defaultReply.mode === "everyone" ? (
                        <T>All members</T>
                      ) : group.defaultReply.mode === "mention-only" ? (
                        <T>Only mentioned members</T>
                      ) : defaultMember ? (
                        `${defaultMember.displayName} · @${defaultMember.handle}`
                      ) : (
                        group.defaultReply.botId
                      )}
                    </span>
                    <ChevronDownIcon />
                  </PopoverTrigger>
                  <PopoverPopup width="sm" side="top" align="start" padding="compact">
                    <div className="space-y-1">
                      <p className="px-2 text-xs font-medium text-muted-foreground">
                        <T>Mention in this message</T>
                      </p>
                      <p className="px-2 text-xs text-muted-foreground">
                        <T>Mentions choose who replies instead of the default.</T>
                      </p>
                      {defaultMember && (defaultMember.paused || defaultMember.archivedAt) ? (
                        <p className="px-2 text-xs text-muted-foreground">
                          <T>Default member is not active.</T>
                        </p>
                      ) : null}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="w-full justify-start"
                        disabled={busy || !commands.canWrite}
                        onClick={() => {
                          setAudienceOpen(false);
                          reply("everyone");
                        }}
                      >
                        @everyone
                      </Button>
                      {members.map((member) => (
                        <Button
                          key={member.id}
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="w-full justify-start"
                          disabled={busy || !commands.canWrite}
                          onClick={() => {
                            setAudienceOpen(false);
                            reply(member.handle);
                          }}
                        >
                          <BotAvatarBadge bot={member} size="xs" />
                          <span className="truncate">
                            {member.displayName} · @{member.handle}
                          </span>
                        </Button>
                      ))}
                      <div className="border-t border-border pt-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="w-full justify-start"
                          disabled={!commands.canWrite || busy}
                          onClick={() => {
                            setAudienceOpen(false);
                            onEditGroup();
                          }}
                        >
                          <T>Edit group</T>
                        </Button>
                      </div>
                    </div>
                  </PopoverPopup>
                </Popover>
              ) : null}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={
                !commands.canWrite ||
                !commands.canRemote ||
                busy ||
                !text.trim() ||
                text.trim().length > 2000 ||
                members.length === 0
              }
              onClick={() => setRemoteText(text.trim())}
            >
              <T>Ask a remote bot</T>
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={!commands.canWrite || busy || (!text.trim() && !attachments.length)}
            >
              <T>Send</T>
            </Button>
          </div>
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
      {remoteText !== null ? (
        <BotRoomRemoteDialog
          roomId={roomId}
          text={remoteText}
          members={members}
          commands={commands}
          command={remoteCommand}
          onClose={() => setRemoteText(null)}
        />
      ) : null}
    </form>
  );
}

function GroupForm({
  group,
  bots,
  canWrite,
  onSave,
}: {
  group?: BotGroup;
  bots: readonly BotProfile[];
  canWrite: boolean;
  onSave: (input: import("@t3tools/contracts").BotGroupSaveInput) => Promise<void>;
}) {
  const [name, setName] = useState(group?.name ?? "");
  const [botIds, setBotIds] = useState<readonly BotId[]>(group?.botIds ?? []);
  const [reply, setReply] = useState(group?.defaultReply.mode ?? "designated");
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
        name: name.trim(),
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
    <>
      <DialogHeader>
        <DialogTitle>{group ? <T>Edit group</T> : <T>New group</T>}</DialogTitle>
        <DialogDescription>
          <T>Choose member bots and default reply rules for rooms in this group.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <fieldset disabled={busy} className="min-w-0 space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="group-name">
              <T>Name</T>
            </Label>
            <Input
              id="group-name"
              required
              maxLength={80}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="space-y-2">
            <Label>
              <T>Members</T>
            </Label>
            {bots.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>Create a bot first before adding group members.</T>
              </p>
            ) : (
              <SettingsGroup className="divide-y">
                {bots.map((bot) => {
                  const checked = botIds.includes(bot.id);
                  return (
                    <label
                      key={bot.id}
                      className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2.5 text-sm"
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <BotAvatarBadge bot={bot} size="xs" />
                        <span className="truncate font-medium">{bot.displayName}</span>
                        <span className="truncate font-mono text-xs text-muted-foreground">
                          @{bot.handle}
                        </span>
                      </span>
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(next) => {
                          const nextIds = next
                            ? [...botIds, bot.id]
                            : botIds.filter((id) => id !== bot.id);
                          setBotIds(nextIds);
                          if (
                            reply === "designated" &&
                            (!designated || !nextIds.includes(designated))
                          ) {
                            setDesignated(
                              nextIds.find((id) => bots.some((b) => b.id === id && !b.paused)) ??
                                null,
                            );
                          }
                        }}
                      />
                    </label>
                  );
                })}
              </SettingsGroup>
            )}
          </div>

          <div className="space-y-1.5">
            <Label>
              <T>Default recipients</T>
            </Label>
            <Select
              value={reply}
              onValueChange={(value) => {
                if (value) {
                  setReply(value);
                  if (value === "designated" && (!designated || !botIds.includes(designated))) {
                    setDesignated(
                      botIds.find((id) => bots.some((b) => b.id === id && !b.paused)) ?? null,
                    );
                  }
                }
              }}
            >
              <SelectTrigger size="sm">
                <SelectValue>
                  {reply === "everyone" ? (
                    <T>All members</T>
                  ) : reply === "designated" ? (
                    <T>One member</T>
                  ) : (
                    <T>Only mentioned members</T>
                  )}
                </SelectValue>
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
          </div>

          {reply === "designated" ? (
            <div className="space-y-1.5">
              <Label>
                <T>Default member</T>
              </Label>
              <Select value={designated} onValueChange={setDesignated}>
                <SelectTrigger size="sm">
                  <SelectValue>
                    {bots.find((b) => b.id === designated)?.displayName ?? ""}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {bots
                    .filter((b) => botIds.includes(b.id) && (!b.paused || b.id === designated))
                    .map((b) => (
                      <SelectItem key={b.id} value={b.id}>
                        {b.displayName}
                      </SelectItem>
                    ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="group-max-rounds">
                <T>Maximum rounds</T>
              </Label>
              <Input
                id="group-max-rounds"
                type="number"
                min={1}
                max={5}
                value={rounds}
                onChange={(e) => setRounds(Number(e.target.value))}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="group-max-replies">
                <T>Maximum replies</T>
              </Label>
              <Input
                id="group-max-replies"
                type="number"
                min={1}
                max={20}
                value={replies}
                onChange={(e) => setReplies(Number(e.target.value))}
              />
            </div>
          </div>

          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
        </fieldset>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" size="sm" disabled={busy} />}>
          <T>Cancel</T>
        </DialogClose>
        <Button
          type="button"
          size="sm"
          disabled={
            !canWrite ||
            busy ||
            !name.trim() ||
            (reply === "designated" && (!designated || !botIds.includes(designated)))
          }
          onClick={() => void save()}
        >
          <T>Save</T>
        </Button>
      </DialogFooter>
    </>
  );
}
