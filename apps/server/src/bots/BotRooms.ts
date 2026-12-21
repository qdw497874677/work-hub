// oxlint-disable effecttsgo/node-builtin-import -- deterministic IDs are persisted across restarts.
import * as NodeCrypto from "node:crypto";
import {
  BotError,
  BotId,
  BotGroup,
  BotGroupId,
  BotPostId,
  BotRoom,
  BotRoomId,
  BotRoomPost,
  CommandId,
  MessageId,
  ThreadId,
  type BotProfile,
  type BotGroupSaveInput,
  type BotRoomCreateInput,
  type BotRoomPostInput,
  type BotRoomLookupInput,
  type BotRoomRootInput,
  type ChatAttachment,
  type RunId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { makeBotRoomAttachments } from "./BotRoomAttachments.ts";
import { isRoomNoReply, resolveRoomMentions } from "./RoomMentions.ts";

type NativeRun = {
  readonly runId: RunId;
  readonly state: "pending" | "completed" | "failed" | "stopped";
  readonly reply: string | null;
};
type Dependencies = {
  readonly requireEnabled: Effect.Effect<void, BotError>;
  readonly attachments: Effect.Success<ReturnType<typeof makeBotRoomAttachments>>;
  readonly getBot: (id: BotId) => Effect.Effect<BotProfile, BotError>;
  readonly prepare: (
    bot: BotProfile,
    room: BotRoom,
    threadId: ThreadId,
    commandId: CommandId,
  ) => Effect.Effect<ThreadId, BotError>;
  readonly send: (input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly messageId: MessageId;
    readonly text: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly createdBy: "user" | "agent" | "system";
    readonly senderThreadId?: ThreadId;
  }) => Effect.Effect<RunId, BotError>;
  readonly findRun: (
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<NativeRun | null, BotError>;
  readonly cancel: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly commandId: CommandId;
  }) => Effect.Effect<void, BotError>;
  readonly hasReceipt: (commandId: CommandId) => Effect.Effect<boolean>;
  readonly admit: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
};
const encodeKey = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const key = (...parts: ReadonlyArray<string>) =>
  NodeCrypto.createHash("sha256").update(encodeKey(parts)).digest("hex");
const groupJson = Schema.fromJsonString(BotGroup);
const roomJson = Schema.fromJsonString(BotRoom);
const postJson = Schema.fromJsonString(BotRoomPost);
const decodeGroup = Schema.decodeEffect(groupJson);
const encodeGroup = Schema.encodeEffect(groupJson);
const decodeRoom = Schema.decodeEffect(roomJson);
const encodeRoom = Schema.encodeEffect(roomJson);
const decodePost = Schema.decodeEffect(postJson);
const encodePost = Schema.encodeEffect(postJson);
const missing = (thing: string) =>
  new BotError({ reason: "not-found", detail: `${thing} not found.` });
const invalid = (detail: string) => new BotError({ reason: "invalid", detail });
export const bindRoomMember = Effect.fn("BotRooms.bindRoomMember")(function* (
  sql: SqlClient.SqlClient,
  roomId: BotRoomId,
  botId: BotId,
) {
  const rows = yield* sql<{
    generation: string;
    thread_id: string;
  }>`SELECT generation, thread_id FROM bot_room_members WHERE room_id = ${roomId} AND bot_id = ${botId} AND active = 1`;
  if (rows[0]) return rows[0];
  const generation = NodeCrypto.randomUUID();
  const thread_id = `bot-room:${key(roomId, botId, generation)}`;
  yield* sql`INSERT INTO bot_room_members (room_id, bot_id, generation, thread_id, active) VALUES (${roomId}, ${botId}, ${generation}, ${thread_id}, 1)`;
  return { generation, thread_id };
});
type Delivery = {
  id: string;
  root_id: string;
  post_id: string;
  bot_id: string;
  generation: string;
  thread_id: string;
  message_id: string;
  command_id: string;
  run_id: string | null;
  state: string;
  depth: number;
  sender_bot_id: string | null;
};
type Root = {
  id: string;
  room_id: string;
  status: string;
  reason: string | null;
  max_rounds: number;
  max_replies: number;
  replies: number;
};

export const makeBotRooms = Effect.fn("BotRooms.make")(function* (deps: Dependencies) {
  const sql = yield* SqlClient.SqlClient;
  const readGroup = Effect.fn("BotRooms.readGroup")(function* (id: string) {
    const rows = yield* sql<{ data: string }>`SELECT data FROM bot_groups WHERE id = ${id}`;
    if (!rows[0]) return yield* missing("Group");
    return yield* decodeGroup(rows[0].data);
  });
  const readRoom = Effect.fn("BotRooms.readRoom")(function* (id: string) {
    const rows = yield* sql<{ data: string }>`SELECT data FROM bot_rooms WHERE id = ${id}`;
    if (!rows[0]) return yield* missing("Room");
    return yield* decodeRoom(rows[0].data);
  });
  const members = Effect.fn("BotRooms.members")(function* (group: BotGroup) {
    return yield* Effect.forEach(group.botIds, (id) => deps.getBot(id));
  });
  const enqueue = Effect.fn("BotRooms.enqueue")(function* (
    room: BotRoom,
    rootId: string,
    postId: string,
    recipients: ReadonlyArray<string>,
    depth: number,
    senderBotId: string | null,
  ) {
    for (const id of recipients) {
      const binding = yield* bindRoomMember(sql, room.id, BotId.make(id));
      const delivery = key(rootId, postId, id, binding.generation);
      const message = `bot-room-message:${delivery}`;
      const command = `bot-room-send:${delivery}`;
      yield* sql`INSERT OR IGNORE INTO bot_room_deliveries (id, root_id, post_id, bot_id, generation, thread_id, message_id, command_id, state, depth, sender_bot_id) VALUES (${delivery}, ${rootId}, ${postId}, ${id}, ${binding.generation}, ${binding.thread_id}, ${message}, ${command}, 'waiting', ${depth}, ${senderBotId})`;
    }
  });
  const snapshot = Effect.gen(function* () {
    yield* deps.requireEnabled;
    const groups = yield* sql<{ data: string }>`SELECT data FROM bot_groups ORDER BY rowid`;
    const rooms = yield* sql<{ data: string }>`SELECT data FROM bot_rooms ORDER BY rowid`;
    return {
      groups: yield* Effect.forEach(groups, (r) => decodeGroup(r.data)),
      rooms: yield* Effect.forEach(rooms, (r) => decodeRoom(r.data)),
    };
  });
  const room = Effect.fn("BotRooms.room")(function* (input: BotRoomLookupInput) {
    yield* deps.requireEnabled;
    const value = yield* readRoom(input.roomId);
    if (input.before && input.after) return yield* invalid("Choose one room cursor direction.");
    const cursor = input.before ?? input.after;
    const anchor = cursor
      ? (yield* sql<{
          seq: number;
          root_id: string;
        }>`SELECT seq, root_id FROM bot_room_posts WHERE id = ${cursor} AND room_id = ${input.roomId}`)[0]
      : undefined;
    if (cursor && (!anchor || (input.rootId && anchor.root_id !== input.rootId)))
      return yield* invalid("Room cursor not found.");
    if (
      input.rootId &&
      !(yield* sql<{
        id: string;
      }>`SELECT id FROM bot_room_roots WHERE id = ${input.rootId} AND room_id = ${input.roomId}`)
        .length
    )
      return yield* missing("Root");
    const limit = 51;
    const rows = input.rootId
      ? input.after && anchor
        ? yield* sql<{
            id: string;
            root_id: string;
            data: string;
          }>`SELECT id, root_id, data FROM bot_room_posts WHERE room_id = ${input.roomId} AND root_id = ${input.rootId} AND seq > ${anchor.seq} ORDER BY seq ASC LIMIT ${limit}`
        : anchor
          ? yield* sql<{
              id: string;
              root_id: string;
              data: string;
            }>`SELECT id, root_id, data FROM bot_room_posts WHERE room_id = ${input.roomId} AND root_id = ${input.rootId} AND seq < ${anchor.seq} ORDER BY seq DESC LIMIT ${limit}`
          : yield* sql<{
              id: string;
              root_id: string;
              data: string;
            }>`SELECT id, root_id, data FROM bot_room_posts WHERE room_id = ${input.roomId} AND root_id = ${input.rootId} ORDER BY seq DESC LIMIT ${limit}`
      : input.after && anchor
        ? yield* sql<{
            id: string;
            root_id: string;
            data: string;
          }>`SELECT id, root_id, data FROM bot_room_posts WHERE room_id = ${input.roomId} AND seq > ${anchor.seq} ORDER BY seq ASC LIMIT ${limit}`
        : anchor
          ? yield* sql<{
              id: string;
              root_id: string;
              data: string;
            }>`SELECT id, root_id, data FROM bot_room_posts WHERE room_id = ${input.roomId} AND seq < ${anchor.seq} ORDER BY seq DESC LIMIT ${limit}`
          : yield* sql<{
              id: string;
              root_id: string;
              data: string;
            }>`SELECT id, root_id, data FROM bot_room_posts WHERE room_id = ${input.roomId} ORDER BY seq DESC LIMIT ${limit}`;
    const hasMore = rows.length > 50;
    const page = rows.slice(0, 50);
    if (!input.after) page.reverse();
    const rootIds = [...new Set(page.map((post) => post.root_id))];
    const roots = rootIds.length
      ? yield* sql<Root>`SELECT * FROM bot_room_roots WHERE room_id = ${input.roomId} AND id IN ${sql.in(rootIds)}`
      : [];
    const paused = input.rootId
      ? yield* sql<Root>`SELECT * FROM bot_room_roots WHERE room_id = ${input.roomId} AND id = ${input.rootId} AND status = 'paused'`
      : yield* sql<Root>`SELECT * FROM bot_room_roots WHERE room_id = ${input.roomId} AND status = 'paused' ORDER BY rowid DESC LIMIT 50`;
    return {
      room: value,
      posts: yield* Effect.forEach(page, (r) => decodePost(r.data)),
      roots: roots.map((r) => ({
        id: BotPostId.make(r.id),
        status: r.status as "active" | "paused" | "ended" | "stopped",
        reason: r.reason,
      })),
      pausedRoots: paused.map((root) => ({
        id: BotPostId.make(root.id),
        status: "paused" as const,
        reason: root.reason,
      })),
      nextCursor: hasMore
        ? BotPostId.make(input.after ? page[page.length - 1]!.id : page[0]!.id)
        : null,
    };
  });
  const saveGroup = Effect.fn("BotRooms.saveGroup")(function* (input: BotGroupSaveInput) {
    return yield* deps.admit(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* deps.requireEnabled;
          if (
            new Set(input.botIds).size !== input.botIds.length ||
            input.maxRounds < 1 ||
            input.maxRounds > 5 ||
            input.maxReplies < 1 ||
            input.maxReplies > 20 ||
            input.botIds.length > 20 ||
            (input.defaultReply.mode === "designated" &&
              !input.botIds.includes(input.defaultReply.botId))
          )
            return yield* invalid("Invalid group settings.");
          yield* Effect.forEach(input.botIds, deps.getBot);
          const existing = yield* sql<{
            data: string;
          }>`SELECT data FROM bot_groups WHERE command_id = ${input.commandId}`;
          if (existing[0] && !input.groupId) return yield* decodeGroup(existing[0].data);
          const id = input.groupId ?? BotGroupId.make(`bot-group:${key(input.commandId)}`);
          if (input.groupId) yield* readGroup(id);
          const group: BotGroup = {
            id,
            name: input.name,
            botIds: input.botIds,
            defaultReply: input.defaultReply,
            maxRounds: input.maxRounds,
            maxReplies: input.maxReplies,
          };
          if (input.groupId)
            yield* sql`UPDATE bot_groups SET data = ${yield* encodeGroup(group)} WHERE id = ${id}`;
          else
            yield* sql`INSERT INTO bot_groups (id, command_id, data) VALUES (${id}, ${input.commandId}, ${yield* encodeGroup(group)})`;
          const old = yield* sql<{
            room_id: string;
            bot_id: string;
          }>`SELECT m.room_id, m.bot_id FROM bot_room_members m JOIN bot_rooms r ON r.id = m.room_id WHERE r.group_id = ${id} AND m.active = 1`;
          for (const member of old)
            if (!input.botIds.includes(BotId.make(member.bot_id))) {
              yield* sql`UPDATE bot_room_members SET active = 0 WHERE room_id = ${member.room_id} AND bot_id = ${member.bot_id} AND active = 1`;
              yield* sql`UPDATE bot_room_deliveries SET state = 'cancelled' WHERE bot_id = ${member.bot_id} AND root_id IN (SELECT id FROM bot_room_roots WHERE room_id = ${member.room_id}) AND state IN ('waiting', 'sent')`;
            }
          return group;
        }),
      ),
    );
  });
  const createRoom = Effect.fn("BotRooms.createRoom")(function* (input: BotRoomCreateInput) {
    return yield* deps.admit(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* deps.requireEnabled;
          const prior = yield* sql<{
            data: string;
          }>`SELECT data FROM bot_rooms WHERE command_id = ${input.commandId}`;
          if (prior[0]) return yield* decodeRoom(prior[0].data);
          yield* readGroup(input.groupId);
          const value: BotRoom = {
            id: BotRoomId.make(`bot-room:${key(input.commandId)}`),
            groupId: input.groupId,
            name: input.name,
          };
          yield* sql`INSERT INTO bot_rooms (id, group_id, command_id, data) VALUES (${value.id}, ${value.groupId}, ${input.commandId}, ${yield* encodeRoom(value)})`;
          return value;
        }),
      ),
    );
  });
  const post = Effect.fn("BotRooms.post")(function* (input: BotRoomPostInput) {
    const value = yield* deps.admit(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* deps.requireEnabled;
          const prior = yield* sql<{
            data: string;
          }>`SELECT data FROM bot_room_posts WHERE command_id = ${input.commandId}`;
          if (prior[0]) return yield* decodePost(prior[0].data);
          const target = yield* readRoom(input.roomId);
          const group = yield* readGroup(target.groupId);
          const bots = yield* members(group);
          const route = resolveRoomMentions({
            text: input.text,
            members: bots.map((b) => ({
              botId: b.id,
              handle: b.handle,
              displayName: b.displayName,
              available: !b.paused,
            })),
            defaultReply: group.defaultReply,
          });
          const id = BotPostId.make(`bot-post:${key(input.commandId)}`);
          const value: BotRoomPost = {
            id,
            rootId: id,
            author: { kind: "owner" },
            text: input.text,
            attachments: yield* deps.attachments.reserve({
              postId: id,
              attachments: input.attachments,
            }),
            unresolvedMentions: route.unresolvedMentions,
            createdAt: DateTime.formatIso(yield* DateTime.now),
          };
          yield* sql`INSERT INTO bot_room_roots (id, room_id, status, max_rounds, max_replies) VALUES (${id}, ${target.id}, 'active', ${group.maxRounds}, ${group.maxReplies})`;
          yield* sql`INSERT INTO bot_room_posts (id, room_id, root_id, command_id, data, seq) VALUES (${id}, ${target.id}, ${id}, ${input.commandId}, ${yield* encodePost(value)}, (SELECT COALESCE(MAX(seq), 0) + 1 FROM bot_room_posts))`;
          yield* enqueue(target, id, id, route.recipientBotIds, 1, null);
          return value;
        }),
      ),
    );
    yield* reconcileRoot(value.rootId);
    return value;
  });
  const processDelivery = Effect.fn("BotRooms.processDelivery")(function* (delivery: Delivery) {
    const threadId = ThreadId.make(delivery.thread_id);
    const messageId = MessageId.make(delivery.message_id);
    const commandId = CommandId.make(delivery.command_id);
    let run = yield* deps.findRun(threadId, messageId);
    if (delivery.state === "cancelled") {
      if (run !== null && run.state === "pending")
        yield* deps.cancel({
          threadId,
          runId: run.runId,
          commandId: CommandId.make(`bot-room-cancel:${delivery.id}`),
        });
      return;
    }
    if (run === null && delivery.state === "waiting") {
      yield* deps.admit(
        Effect.gen(function* () {
          const rows = yield* sql<
            Delivery & { root_status: string; active: number }
          >`SELECT d.*, r.status AS root_status, COALESCE(m.active, 0) AS active FROM bot_room_deliveries d JOIN bot_room_roots r ON r.id = d.root_id LEFT JOIN bot_room_members m ON m.room_id = r.room_id AND m.bot_id = d.bot_id AND m.generation = d.generation WHERE d.id = ${delivery.id}`;
          const current = rows[0];
          if (
            !current ||
            current.state !== "waiting" ||
            current.root_status !== "active" ||
            !current.active
          )
            return;
          const target = yield* readRoom(
            (yield* sql<Root>`SELECT * FROM bot_room_roots WHERE id = ${delivery.root_id}`)[0]!
              .room_id,
          );
          const group = yield* readGroup(target.groupId);
          if (!group.botIds.includes(BotId.make(delivery.bot_id))) return;
          const enabled = yield* Effect.result(deps.requireEnabled);
          const botResult = yield* Effect.result(deps.getBot(BotId.make(delivery.bot_id)));
          if (
            enabled._tag === "Failure" ||
            botResult._tag === "Failure" ||
            botResult.success.paused
          ) {
            yield* sql`UPDATE bot_room_deliveries SET state = 'stale' WHERE id = ${delivery.id} AND state = 'waiting'`;
            return;
          }
          const receipt = yield* deps.hasReceipt(commandId);
          if (receipt) return;
          const history = yield* sql<{
            data: string;
          }>`SELECT data FROM bot_room_posts WHERE room_id = ${target.id} AND seq <= (SELECT seq FROM bot_room_posts WHERE id = ${delivery.post_id}) ORDER BY seq DESC LIMIT 20`;
          const posts = yield* Effect.forEach(history.toReversed(), (row) => decodePost(row.data));
          const original =
            posts.find((p) => p.id === delivery.post_id) ??
            (yield* decodePost(
              (yield* sql<{
                data: string;
              }>`SELECT data FROM bot_room_posts WHERE id = ${delivery.post_id}`)[0]!.data,
            ));
          const context = posts
            .filter((p) => p.id !== original.id)
            .map(
              (p) =>
                `${p.id.startsWith("bot-room-answer:") ? "System (owner answer)" : p.author.kind === "owner" ? "Owner" : p.author.kind === "bot" ? `${p.author.name} (${p.author.threadId})` : `${p.author.name} (${p.author.peerId})`}: ${p.text}`,
            )
            .join("\n")
            .slice(-20000);
          const prepared = yield* deps.prepare(
            botResult.success,
            target,
            threadId,
            CommandId.make(`bot-room-open:${key(target.id, delivery.bot_id, delivery.generation)}`),
          );
          if (prepared !== threadId)
            return yield* new BotError({
              reason: "conflict",
              detail: "Room thread identity changed.",
            });
          const attempted = yield* Effect.result(
            Effect.gen(function* () {
              const attachments = yield* deps.attachments.copyForDelivery({
                deliveryId: delivery.id,
                threadId,
                attachments: original.attachments,
              });
              return yield* deps.send({
                threadId,
                commandId,
                messageId,
                text: `Room history (published posts only):\n${context}\n\nAddressed post from ${original.id.startsWith("bot-room-answer:") ? "System (owner answer)" : original.author.kind === "owner" ? "Owner" : original.author.kind === "bot" ? `${original.author.name} (${original.author.threadId})` : `${original.author.name} (${original.author.peerId})`}:\n${original.text}\n\nRespond to the addressed post above. Reply exactly NO_REPLY to remain silent.`,
                attachments,
                createdBy: original.id.startsWith("bot-room-answer:")
                  ? "system"
                  : original.author.kind === "owner"
                    ? "user"
                    : "agent",
                ...(original.author.kind === "bot"
                  ? { senderThreadId: original.author.threadId }
                  : {}),
              });
            }),
          );
          const known =
            attempted._tag === "Failure" ? yield* deps.findRun(threadId, messageId) : null;
          if (attempted._tag === "Failure" && known === null) {
            if (!(yield* deps.hasReceipt(commandId))) {
              yield* sql`UPDATE bot_room_deliveries SET state = 'failed' WHERE id = ${delivery.id} AND state = 'waiting'`;
              yield* sql`UPDATE bot_room_roots SET status = 'paused', reason = 'Delivery failed' WHERE id = ${delivery.root_id} AND status = 'active'`;
            }
            return yield* attempted.failure;
          }
          const sent = attempted._tag === "Success" ? attempted.success : known!.runId;
          yield* sql`UPDATE bot_room_deliveries SET run_id = ${sent}, state = 'sent' WHERE id = ${delivery.id} AND state = 'waiting'`;
        }),
      );
      run = yield* deps.findRun(threadId, messageId);
    }
    if (run === null) return;
    if (run.state === "pending") {
      yield* sql`UPDATE bot_room_deliveries SET run_id = ${run.runId}, state = 'sent' WHERE id = ${delivery.id} AND state = 'waiting'`;
      return;
    }
    yield* deps.admit(
      sql.withTransaction(
        Effect.gen(function* () {
          const current = (yield* sql<
            Delivery & { root_status: string; active: number }
          >`SELECT d.*, r.status AS root_status, COALESCE(m.active, 0) AS active FROM bot_room_deliveries d JOIN bot_room_roots r ON r.id = d.root_id LEFT JOIN bot_room_members m ON m.room_id = r.room_id AND m.bot_id = d.bot_id AND m.generation = d.generation WHERE d.id = ${delivery.id}`)[0];
          if (
            !current ||
            !["waiting", "sent"].includes(current.state) ||
            current.root_status !== "active" ||
            !current.active
          )
            return;
          yield* sql`UPDATE bot_room_deliveries SET state = 'done', run_id = ${run!.runId} WHERE id = ${delivery.id}`;
          if (run!.state === "failed") {
            yield* sql`UPDATE bot_room_roots SET status = 'paused', reason = 'Delivery failed' WHERE id = ${delivery.root_id}`;
            return;
          }
          if (run!.state !== "completed") return;
          if (run!.reply === null) {
            yield* sql`UPDATE bot_room_roots SET status = 'paused', reason = 'The completed run returned no final reply. Check the member thread, then continue or end this root.' WHERE id = ${delivery.root_id}`;
            return;
          }
          if (isRoomNoReply(run!.reply)) return;
          const root =
            (yield* sql<Root>`SELECT * FROM bot_room_roots WHERE id = ${delivery.root_id}`)[0]!;
          if (root.replies >= root.max_replies) {
            yield* sql`UPDATE bot_room_roots SET status = 'paused', reason = 'Reply budget reached' WHERE id = ${root.id}`;
            yield* sql`UPDATE bot_room_deliveries SET state = 'waiting' WHERE id = ${delivery.id}`;
            return;
          }
          const target = yield* readRoom(root.room_id);
          const group = yield* readGroup(target.groupId);
          const botResult = yield* Effect.result(deps.getBot(BotId.make(delivery.bot_id)));
          if (botResult._tag === "Failure") return;
          const bots = yield* members(group);
          const route = resolveRoomMentions({
            text: run!.reply,
            members: bots.map((b) => ({
              botId: b.id,
              handle: b.handle,
              displayName: b.displayName,
              available: !b.paused,
            })),
            senderBotId: delivery.bot_id,
            defaultReply: group.defaultReply,
          });
          const id = BotPostId.make(`bot-post:${key(delivery.id)}`);
          const value: BotRoomPost = {
            id,
            rootId: BotPostId.make(root.id),
            author: {
              kind: "bot",
              botId: botResult.success.id,
              name: botResult.success.displayName,
              threadId,
            },
            text: run!.reply,
            attachments: [],
            unresolvedMentions: route.unresolvedMentions,
            createdAt: DateTime.formatIso(yield* DateTime.now),
          };
          yield* sql`INSERT INTO bot_room_posts (id, room_id, root_id, data, seq) VALUES (${id}, ${target.id}, ${root.id}, ${yield* encodePost(value)}, (SELECT COALESCE(MAX(seq), 0) + 1 FROM bot_room_posts))`;
          yield* sql`UPDATE bot_room_roots SET replies = replies + 1 WHERE id = ${root.id}`;
          if (route.recipientBotIds.length > 0 && delivery.depth >= root.max_rounds) {
            yield* sql`UPDATE bot_room_roots SET status = 'paused', reason = 'Round budget reached' WHERE id = ${root.id}`;
          }
          yield* enqueue(
            target,
            root.id,
            id,
            route.recipientBotIds,
            delivery.depth + 1,
            delivery.bot_id,
          );
          const remaining = yield* sql<{
            count: number;
          }>`SELECT COUNT(*) AS count FROM bot_room_deliveries WHERE root_id = ${root.id} AND state IN ('waiting', 'sent')`;
          if (root.replies + 1 >= root.max_replies && (remaining[0]?.count ?? 0) > 0) {
            yield* sql`UPDATE bot_room_roots SET status = 'paused', reason = 'Reply budget reached' WHERE id = ${root.id}`;
          }
        }),
      ),
    );
  });
  const drain = Effect.fn("BotRooms.drain")(function* (threadId?: ThreadId, onlyRoot?: string) {
    const seen = new Set<string>();
    let first = true;
    let roots: ReadonlyArray<string> | undefined = onlyRoot === undefined ? undefined : [onlyRoot];
    let owned = false;
    while (true) {
      const deliveries =
        first && threadId !== undefined
          ? yield* sql<Delivery>`SELECT d.* FROM bot_room_deliveries d JOIN bot_room_roots r ON r.id = d.root_id WHERE d.thread_id = ${threadId} AND ((d.state IN ('waiting', 'sent') AND r.status = 'active') OR d.state = 'cancelled') ORDER BY d.rowid`
          : roots !== undefined
            ? roots.length === 0
              ? []
              : yield* sql<Delivery>`SELECT d.* FROM bot_room_deliveries d JOIN bot_room_roots r ON r.id = d.root_id WHERE d.root_id IN ${sql.in(roots)} AND ((d.state IN ('waiting', 'sent') AND r.status = 'active') OR d.state = 'cancelled') ORDER BY d.rowid`
            : yield* sql<Delivery>`SELECT d.* FROM bot_room_deliveries d JOIN bot_room_roots r ON r.id = d.root_id WHERE (d.state IN ('waiting', 'sent') AND r.status = 'active') OR d.state = 'cancelled' ORDER BY d.rowid`;
      if (first && threadId !== undefined)
        roots = [...new Set(deliveries.map((delivery) => delivery.root_id))];
      if (first && threadId !== undefined) {
        const rows = yield* sql<{
          found: number;
        }>`SELECT 1 AS found FROM bot_room_members WHERE thread_id = ${threadId} LIMIT 1`;
        owned = rows.length > 0;
      }
      const next = deliveries.filter((delivery) => !seen.has(delivery.id));
      if (next.length === 0) break;
      for (const delivery of next) seen.add(delivery.id);
      yield* Effect.forEach(next, processDelivery, { concurrency: "unbounded", discard: true });
      first = false;
    }
    return owned;
  });
  const reconcile = (threadId?: ThreadId) => drain(threadId);
  const reconcileRoot = (rootId: string) => drain(undefined, rootId);
  const stop = Effect.fn("BotRooms.stop")(function* (input: BotRoomLookupInput) {
    yield* deps.admit(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* deps.requireEnabled;
          yield* readRoom(input.roomId);
          yield* sql`UPDATE bot_room_roots SET status = 'stopped', reason = NULL WHERE room_id = ${input.roomId} AND status IN ('active', 'paused')`;
          yield* sql`UPDATE bot_room_deliveries SET state = 'cancelled' WHERE root_id IN (SELECT id FROM bot_room_roots WHERE room_id = ${input.roomId} AND status = 'stopped') AND state IN ('waiting', 'sent')`;
        }),
      ),
    );
    const roots = yield* sql<{
      id: string;
    }>`SELECT id FROM bot_room_roots WHERE room_id = ${input.roomId} AND status = 'stopped'`;
    yield* Effect.forEach(roots, (root) => reconcileRoot(root.id), { discard: true });
  });
  const resolveRoot = Effect.fn("BotRooms.resolveRoot")(function* (input: BotRoomRootInput) {
    yield* deps.admit(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* deps.requireEnabled;
          const target = yield* readRoom(input.roomId);
          const group = yield* readGroup(target.groupId);
          const root =
            (yield* sql<Root>`SELECT * FROM bot_room_roots WHERE id = ${input.rootId} AND room_id = ${input.roomId}`)[0];
          if (!root) return yield* missing("Root");
          if (input.action === "continue") {
            if (root.status !== "paused") return yield* invalid("Root is not paused.");
            yield* sql`UPDATE bot_room_roots SET status = 'active', reason = NULL, max_rounds = max_rounds + ${group.maxRounds}, max_replies = max_replies + ${group.maxReplies} WHERE id = ${root.id}`;
            yield* sql`UPDATE bot_room_deliveries SET state = 'waiting' WHERE root_id = ${root.id} AND state = 'failed'`;
          } else {
            yield* sql`UPDATE bot_room_roots SET status = 'ended', reason = NULL WHERE id = ${root.id} AND status IN ('active', 'paused')`;
            yield* sql`UPDATE bot_room_deliveries SET state = 'cancelled' WHERE root_id = ${root.id} AND state IN ('waiting', 'sent')`;
          }
        }),
      ),
    );
    yield* reconcileRoot(input.rootId);
  });
  const removeBot = Effect.fn("BotRooms.removeBot")(function* (botId: BotId) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const groups = yield* sql<{ id: string; data: string }>`SELECT id, data FROM bot_groups`;
        for (const row of groups) {
          const group = yield* decodeGroup(row.data);
          if (!group.botIds.includes(botId)) continue;
          const updated: BotGroup = {
            ...group,
            botIds: group.botIds.filter((id) => id !== botId),
            defaultReply:
              group.defaultReply.mode === "designated" && group.defaultReply.botId === botId
                ? { mode: "mention-only" }
                : group.defaultReply,
          };
          yield* sql`UPDATE bot_groups SET data = ${yield* encodeGroup(updated)} WHERE id = ${row.id}`;
        }
        yield* sql`UPDATE bot_room_members SET active = 0 WHERE bot_id = ${botId} AND active = 1`;
        yield* sql`UPDATE bot_room_deliveries SET state = 'cancelled' WHERE bot_id = ${botId} AND state IN ('waiting', 'sent')`;
      }),
    );
  });
  // These two operations are composed into the caller's existing admission lease.
  const expireWaitingLocked = Effect.fn("BotRooms.expireWaitingLocked")(function* (botId?: BotId) {
    if (botId === undefined)
      yield* sql`UPDATE bot_room_deliveries SET state = 'stale' WHERE state = 'waiting'`;
    else
      yield* sql`UPDATE bot_room_deliveries SET state = 'stale' WHERE state = 'waiting' AND bot_id = ${botId}`;
  });
  const enqueueOwnerAnswerLocked = Effect.fn("BotRooms.enqueueOwnerAnswerLocked")(
    function* (input: {
      readonly roomId: BotRoomId;
      readonly rootId: BotPostId;
      readonly botId: BotId;
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly commandId: CommandId;
      readonly text: string;
    }) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* deps.requireEnabled;
          const id = BotPostId.make(`bot-room-answer:${key(input.commandId)}`);
          const prior = yield* sql<{ id: string }>`SELECT id FROM bot_room_posts WHERE id = ${id}`;
          if (prior.length) return;
          const rows = yield* sql<
            Delivery & { room_id: string; root_status: string; active: number }
          >`SELECT d.*, r.room_id, r.status AS root_status, m.active FROM bot_room_deliveries d JOIN bot_room_roots r ON r.id = d.root_id JOIN bot_room_members m ON m.room_id = r.room_id AND m.bot_id = d.bot_id AND m.generation = d.generation AND m.thread_id = d.thread_id WHERE d.root_id = ${input.rootId} AND r.room_id = ${input.roomId} AND d.bot_id = ${input.botId} AND d.thread_id = ${input.threadId} AND m.active = 1 AND r.status = 'active' AND d.state IN ('waiting', 'sent', 'done') AND (d.run_id = ${input.runId} OR d.run_id IS NULL)`;
          let source: Delivery | undefined;
          for (const candidate of rows) {
            if (
              candidate.run_id === input.runId ||
              (candidate.run_id === null &&
                (yield* deps.findRun(input.threadId, MessageId.make(candidate.message_id)))
                  ?.runId === input.runId)
            ) {
              source = candidate;
              break;
            }
          }
          if (!source) return yield* invalid("Room source run is no longer active.");
          const target = yield* readRoom(input.roomId);
          const group = yield* readGroup(target.groupId);
          const bot = yield* deps.getBot(input.botId);
          if (!group.botIds.includes(input.botId) || bot.paused)
            return yield* invalid("Room member is unavailable.");
          const value: BotRoomPost = {
            id,
            rootId: input.rootId,
            author: { kind: "owner" },
            text: input.text,
            attachments: [],
            unresolvedMentions: [],
            createdAt: DateTime.formatIso(yield* DateTime.now),
          };
          yield* sql`INSERT INTO bot_room_posts (id, room_id, root_id, command_id, data, seq) VALUES (${id}, ${input.roomId}, ${input.rootId}, ${input.commandId}, ${yield* encodePost(value)}, (SELECT COALESCE(MAX(seq), 0) + 1 FROM bot_room_posts))`;
          yield* enqueue(target, input.rootId, id, [input.botId], source.depth + 1, null);
        }),
      );
    },
  );
  const publishResult = Effect.fn("BotRooms.publishResult")(function* (input: {
    readonly roomId: BotRoomId;
    readonly rootId: BotPostId;
    readonly botId: BotId;
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly text: string;
  }) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const prior = yield* sql<{
          id: string;
        }>`SELECT id FROM bot_room_posts WHERE command_id = ${input.commandId}`;
        if (prior.length) return;
        yield* deps.requireEnabled;
        const root =
          (yield* sql<Root>`SELECT * FROM bot_room_roots WHERE id = ${input.rootId} AND room_id = ${input.roomId}`)[0];
        if (!root || root.status !== "active") return yield* invalid("Room root is not active.");
        const target = yield* readRoom(input.roomId);
        const group = yield* readGroup(target.groupId);
        const member = yield* sql<{
          active: number;
        }>`SELECT active FROM bot_room_members WHERE room_id = ${input.roomId} AND bot_id = ${input.botId} AND active = 1`;
        if (!member[0] || !group.botIds.includes(input.botId))
          return yield* invalid("Room member is no longer active.");
        const bot = yield* deps.getBot(input.botId);
        const id = BotPostId.make(`bot-post:${key(input.commandId)}`);
        const value: BotRoomPost = {
          id,
          rootId: input.rootId,
          author: {
            kind: "bot",
            botId: input.botId,
            name: bot.displayName,
            threadId: input.threadId,
          },
          text: input.text,
          attachments: [],
          unresolvedMentions: [],
          createdAt: DateTime.formatIso(yield* DateTime.now),
        };
        yield* sql`INSERT INTO bot_room_posts (id, room_id, root_id, command_id, data, seq) VALUES (${id}, ${input.roomId}, ${input.rootId}, ${input.commandId}, ${yield* encodePost(value)}, (SELECT COALESCE(MAX(seq), 0) + 1 FROM bot_room_posts))`;
      }),
    );
  });
  const ownsThread = Effect.fn("BotRooms.ownsThread")(function* (threadId: ThreadId) {
    const rows = yield* sql<{
      found: number;
    }>`SELECT 1 AS found FROM bot_room_members WHERE thread_id = ${threadId} LIMIT 1`;
    return rows.length !== 0;
  });
  const sourceForRun = Effect.fn("BotRooms.sourceForRun")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const rows = yield* sql<{
      id: string;
      bot_id: string;
      room_id: string;
      root_id: string;
      message_id: string;
      run_id: string | null;
    }>`SELECT d.id, d.bot_id, r.room_id, d.root_id, d.message_id, d.run_id FROM bot_room_deliveries d JOIN bot_room_roots r ON r.id = d.root_id JOIN bot_room_members m ON m.room_id = r.room_id AND m.bot_id = d.bot_id AND m.generation = d.generation AND m.thread_id = d.thread_id WHERE d.thread_id = ${threadId} AND (d.run_id = ${runId} OR (d.run_id IS NULL AND d.state IN ('waiting', 'sent'))) AND m.active = 1 AND r.status = 'active' AND d.state IN ('waiting', 'sent', 'done') ORDER BY CASE WHEN d.run_id = ${runId} THEN 0 ELSE 1 END`;
    for (const candidate of rows) {
      if (candidate.run_id === null) {
        const native = yield* deps.findRun(threadId, MessageId.make(candidate.message_id));
        if (native?.runId !== runId) continue;
        const current = yield* sql<{
          found: number;
        }>`SELECT 1 AS found FROM bot_room_deliveries d JOIN bot_room_roots r ON r.id = d.root_id JOIN bot_room_members m ON m.room_id = r.room_id AND m.bot_id = d.bot_id AND m.generation = d.generation AND m.thread_id = d.thread_id WHERE d.id = ${candidate.id} AND d.thread_id = ${threadId} AND (d.run_id IS NULL OR d.run_id = ${runId}) AND m.active = 1 AND r.status = 'active' AND d.state IN ('waiting', 'sent', 'done')`;
        if (!current.length) continue;
      }
      return {
        botId: BotId.make(candidate.bot_id),
        roomId: BotRoomId.make(candidate.room_id),
        rootId: BotPostId.make(candidate.root_id),
      };
    }
    return null;
  });
  const sqlErrors = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchIf(
        (error): error is E & { readonly _tag: "SqlError" | "SchemaError" } =>
          typeof error === "object" &&
          error !== null &&
          "_tag" in error &&
          (error._tag === "SqlError" || error._tag === "SchemaError"),
        () =>
          Effect.fail(
            new BotError({ reason: "unavailable", detail: "Room storage is unavailable." }),
          ),
      ),
    );
  return {
    snapshot: sqlErrors(snapshot),
    room: (input: BotRoomLookupInput) => sqlErrors(room(input)),
    saveGroup: (input: BotGroupSaveInput) => sqlErrors(saveGroup(input)),
    createRoom: (input: BotRoomCreateInput) => sqlErrors(createRoom(input)),
    post: (input: BotRoomPostInput) => sqlErrors(post(input)),
    stop: (input: BotRoomLookupInput) => sqlErrors(stop(input)),
    resolveRoot: (input: BotRoomRootInput) => sqlErrors(resolveRoot(input)),
    removeBot: (botId: BotId) => sqlErrors(removeBot(botId)),
    reconcile: (threadId?: ThreadId) => sqlErrors(reconcile(threadId)),
    publishResult: (input: Parameters<typeof publishResult>[0]) => sqlErrors(publishResult(input)),
    expireWaitingLocked: (botId?: BotId) => sqlErrors(expireWaitingLocked(botId)),
    enqueueOwnerAnswerLocked: (input: Parameters<typeof enqueueOwnerAnswerLocked>[0]) =>
      sqlErrors(enqueueOwnerAnswerLocked(input)),
    ownsThread: (threadId: ThreadId) => sqlErrors(ownsThread(threadId)),
    sourceForRun: (threadId: ThreadId, runId: RunId) => sqlErrors(sourceForRun(threadId, runId)),
  };
});
