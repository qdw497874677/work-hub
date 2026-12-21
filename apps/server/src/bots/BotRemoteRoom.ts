// oxlint-disable effecttsgo/node-builtin-import -- Persisted post IDs are deterministic.
import * as NodeCrypto from "node:crypto";
import {
  BotError,
  BotGroup,
  BotId,
  BotPostId,
  BotRoomPost,
  type BotRoomId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { bindRoomMember } from "./BotRooms.ts";

const encodePost = Schema.encodeEffect(Schema.fromJsonString(BotRoomPost));
const decodeGroup = Schema.decodeEffect(Schema.fromJsonString(BotGroup));
const invalid = (detail: string) => new BotError({ reason: "invalid", detail });
const storage = () =>
  new BotError({ reason: "unavailable", detail: "Room storage is unavailable." });
const postId = (requestId: string, kind: string) =>
  BotPostId.make(
    `bot-remote-room:${kind}:${NodeCrypto.createHash("sha256").update(requestId).digest("hex")}`,
  );

export const reserveRemoteRoom = Effect.fn("BotRemoteRoom.reserve")(function* (
  sql: SqlClient.SqlClient,
  requestId: string,
  roomId: BotRoomId,
) {
  const [prior] = yield* sql<{
    room_id: string;
  }>`SELECT room_id FROM bot_remote_room_links WHERE request_id = ${requestId}`;
  if (prior) {
    if (prior.room_id !== roomId) return yield* invalid("Remote room request does not match.");
    return;
  }
  const [row] = yield* sql<{
    command_id: string;
    source_bot_id: string;
    text: string;
    operation: string;
    group_data: string;
    active: number;
  }>`SELECT o.command_id, o.source_bot_id, o.text, o.operation, g.data AS group_data,
       EXISTS(SELECT 1 FROM bot_profiles p WHERE p.id = o.source_bot_id AND p.paused = 0 AND p.deleted_at IS NULL) AS active
       FROM bot_remote_outbox o JOIN bot_rooms r ON r.id = ${roomId}
       JOIN bot_groups g ON g.id = r.group_id WHERE o.request_id = ${requestId}`;
  if (!row) return yield* invalid("Remote room or request not found.");
  const group = yield* decodeGroup(row.group_data).pipe(Effect.mapError(storage));
  const botId = BotId.make(row.source_bot_id);
  if (!row.active || row.operation !== "consult" || !group.botIds.includes(botId))
    return yield* invalid("Room member is unavailable.");
  const binding = yield* bindRoomMember(sql, roomId, botId);
  const id = postId(requestId, "root");
  const post: BotRoomPost = {
    id,
    rootId: id,
    author: { kind: "owner" },
    text: row.text,
    attachments: [],
    unresolvedMentions: [],
    createdAt: DateTime.formatIso(yield* DateTime.now),
  };
  const data = yield* encodePost(post).pipe(Effect.mapError(storage));
  yield* sql`INSERT INTO bot_room_roots (id, room_id, status, max_rounds, max_replies, replies) VALUES (${id}, ${roomId}, 'active', ${group.maxRounds}, ${group.maxReplies}, 1)`;
  yield* sql`INSERT INTO bot_room_posts (id, room_id, root_id, command_id, data, seq) VALUES (${id}, ${roomId}, ${id}, ${row.command_id}, ${data}, (SELECT COALESCE(MAX(seq), 0) + 1 FROM bot_room_posts))`;
  yield* sql`INSERT INTO bot_remote_room_links (request_id, room_id, root_id, bot_id, generation) VALUES (${requestId}, ${roomId}, ${id}, ${botId}, ${binding.generation})`;
});

export const finishRemoteRoom = Effect.fn("BotRemoteRoom.finish")(function* (
  sql: SqlClient.SqlClient,
  requestId: string,
) {
  const id = postId(requestId, "reply");
  const [prior] = yield* sql<{ id: string }>`SELECT id FROM bot_room_posts WHERE id = ${id}`;
  if (prior) return;
  const [row] = yield* sql<{
    room_id: string;
    root_id: string;
    bot_id: string;
    group_data: string;
    reply: string | null;
    target_bot_id: string;
    target_label: string;
    peer_id: string;
    publication_id: string;
  }>`SELECT l.room_id, l.root_id, l.bot_id, g.data AS group_data, o.reply,
       o.target_bot_id, o.target_label, o.peer_id, o.publication_id
       FROM bot_remote_room_links l JOIN bot_remote_outbox o ON o.request_id = l.request_id
       JOIN bot_room_roots root ON root.id = l.root_id AND root.room_id = l.room_id
       JOIN bot_rooms r ON r.id = l.room_id JOIN bot_groups g ON g.id = r.group_id
       JOIN bot_room_members m ON m.room_id = l.room_id AND m.bot_id = l.bot_id AND m.generation = l.generation AND m.active = 1
       JOIN bot_profiles p ON p.id = l.bot_id AND p.paused = 0 AND p.deleted_at IS NULL
       WHERE l.request_id = ${requestId} AND o.source_bot_id = l.bot_id AND o.operation = 'consult'
         AND o.state = 'completed' AND root.status = 'active' AND root.max_rounds >= 1 AND root.replies <= root.max_replies`;
  if (!row || row.reply === null) return;
  const group = yield* decodeGroup(row.group_data).pipe(Effect.mapError(storage));
  if (!group.botIds.includes(BotId.make(row.bot_id))) return;
  const post: BotRoomPost = {
    id,
    rootId: BotPostId.make(row.root_id),
    author: {
      kind: "remote",
      name: row.target_label,
      botId: BotId.make(row.target_bot_id),
      peerId: row.peer_id,
      publicationId: row.publication_id,
      requestId,
    },
    text: row.reply,
    attachments: [],
    unresolvedMentions: [],
    createdAt: DateTime.formatIso(yield* DateTime.now),
  };
  const data = yield* encodePost(post).pipe(Effect.mapError(storage));
  yield* sql`INSERT INTO bot_room_posts (id, room_id, root_id, data, seq) VALUES (${id}, ${row.room_id}, ${row.root_id}, ${data}, (SELECT COALESCE(MAX(seq), 0) + 1 FROM bot_room_posts))`;
});
