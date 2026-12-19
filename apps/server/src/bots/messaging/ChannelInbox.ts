// @effect-diagnostics nodeBuiltinImport:off -- IDs in durable reservations are independent of platform IDs.
import * as NodeCrypto from "node:crypto";
import {
  BotError,
  type BotId,
  type BotMessagingChannel,
  type MessageId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { isSensitive } from "../BotTidyTypes.ts";
import type { ChannelMessage } from "./ChannelTransport.ts";

export type ChannelRow = {
  id: string;
  bot_id: BotId;
  platform: BotMessagingChannel["platform"];
  app_id: string;
  tenant_id: string;
  chat_id: string;
  sender_id: string;
  verified_at: number;
  accept_after: number;
  enabled: number;
  revision: number;
  model_json: string | null;
  thread_id: ThreadId | null;
};

export type Reservation = {
  id: string;
  channel_id: string;
  revision: number;
  chat_id: string;
  sender_id: string;
  received_at: number;
  expires_at: number;
  thread_id: ThreadId;
  message_id: MessageId;
  run_id: RunId | null;
  stopped: number;
  text: string;
};

const help =
  "发送文字即可提问。/status 查看进度，/stop 请求停止，/new 新建会话，/model 查看回复模型。";
const ttl = 10 * 60_000;
const mergeWindow = 2000;
export const unavailable = () =>
  new BotError({ reason: "unavailable", detail: "Messaging channels are unavailable." });
export const stale = new BotError({
  reason: "conflict",
  detail: "Refresh the channel and try again.",
});
export const deliveryWindow = 50 * 60_000;

export const makeChannelInbox = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const enqueue = Effect.fn("ChannelInbox.enqueue")(function* (
    channel: Pick<ChannelRow, "id" | "revision" | "chat_id">,
    id: string,
    text: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* sql`INSERT INTO bot_im_outbox (id, channel_id, revision, inbox_id, chat_id, text, created_at, state)
      SELECT ${NodeCrypto.randomUUID()}, id, revision, ${id}, ${channel.chat_id}, ${text}, ${now}, 'received'
      FROM bot_im_channels WHERE id = ${channel.id} AND revision = ${channel.revision}
        AND enabled = 1 AND removed = 0 AND chat_id = ${channel.chat_id}`;
  });

  const receive = Effect.fn("ChannelInbox.receive")(
    function* (channelId: string, revision: number, message: ChannelMessage) {
      const text = message.text.trim();
      if (
        !text ||
        text.length > 12000 ||
        message.group ||
        !Number.isSafeInteger(message.sentAt) ||
        !message.messageId ||
        !message.chatId ||
        !message.senderId ||
        !message.tenantId ||
        /^WH-\S+$/iu.test(text)
      )
        return;
      const now = yield* Clock.currentTimeMillis;
      const [channel] = yield* sql<ChannelRow>`
      SELECT c.* FROM bot_im_channels c JOIN bot_profiles b ON b.id = c.bot_id
      WHERE c.id = ${channelId} AND c.enabled = 1 AND c.removed = 0 AND c.revision = ${revision}
        AND c.tenant_id = ${message.tenantId} AND c.sender_id = ${message.senderId}
        AND c.chat_id = ${message.chatId} AND b.paused = 0 AND b.deleted_at IS NULL AND b.archived_at IS NULL`;
      if (
        !channel ||
        message.sentAt < Math.max(channel.verified_at, channel.accept_after) ||
        message.sentAt > now + 60_000
      )
        return;
      const id = NodeCrypto.randomUUID();
      const expired = now - message.sentAt >= ttl;
      const inserted = yield* sql`INSERT INTO bot_im_inbox
      (id,channel_id,revision,platform,app_id,event_id,chat_id,sender_id,received_at,expires_at,state,text)
      VALUES (${id},${channelId},${revision},${channel.platform},${channel.app_id},${message.messageId},
        ${message.chatId},${message.senderId},${now},${message.sentAt + ttl},${expired ? "expired" : "completed"},'')
      ON CONFLICT(platform,app_id,event_id) DO NOTHING RETURNING id`;
      if (!inserted.length || expired) return;
      const respond = (reply: string) => enqueue(channel, id, reply);
      const [active] = yield* sql<{
        state: string;
        stopped: number;
      }>`SELECT state,stopped FROM bot_im_inbox
      WHERE channel_id = ${channelId} AND revision = ${revision} AND state IN ('received','running')
      ORDER BY received_at,rowid LIMIT 1`;
      switch (text.toLowerCase()) {
        case "/help":
        case "帮助":
          return yield* respond(help);
        case "/tasks":
        case "/status":
        case "查看进度":
          return yield* respond(
            !active
              ? "当前会话没有进行中的请求。"
              : active.stopped
                ? "正在请求停止。"
                : active.state === "running"
                  ? "正在回复。"
                  : "消息已收到，等待处理。",
          );
        case "/stop":
        case "停止":
          if (!active) return yield* respond("当前会话没有进行中的请求。");
          yield* sql`UPDATE bot_im_inbox SET stopped = 1, state = CASE WHEN state = 'received' THEN 'stopped' ELSE state END
          WHERE channel_id = ${channelId} AND revision = ${revision} AND state IN ('received','running')`;
          return yield* respond(
            active.state === "running" ? "已请求停止，等待会话确认。" : "已取消等待中的消息。",
          );
        case "/new":
        case "新建会话":
          if (active) return yield* respond("请先等待当前回复完成，或发送 /stop。");
          yield* sql`UPDATE bot_im_channels SET thread_id = NULL WHERE id = ${channelId}`;
          return yield* respond("下一条消息将开启新会话。原会话保留在 Work Hub。");
        case "/model": {
          const [model] = yield* sql<{
            name: string | null;
          }>`SELECT json_extract(model_json, '$.model') AS name
          FROM bot_im_channels WHERE id = ${channelId}`;
          return yield* respond(model?.name ? `文本回复模型：${model.name}` : "未开启自动回复。");
        }
      }
      if (text.startsWith("/")) return yield* respond(help);
      if (!channel.model_json)
        return yield* respond("收发正常。若要自动回复，请在 Work Hub 的消息渠道中选择文本模型。");
      if (isSensitive(text) || /^\d{6,8}$/u.test(text))
        return yield* respond("这条消息可能包含敏感信息，未发送给模型。");
      const [waiting] = yield* sql<{ id: string; size: number; received_at: number }>`
      SELECT id,length(text) AS size,received_at FROM bot_im_inbox
      WHERE channel_id = ${channelId} AND revision = ${revision} AND state = 'received'
        AND sender_id = ${message.senderId} AND chat_id = ${message.chatId}
      ORDER BY received_at DESC,rowid DESC LIMIT 1`;
      if (
        waiting &&
        waiting.received_at + mergeWindow > now &&
        waiting.size + text.length < 12000
      ) {
        yield* sql`UPDATE bot_im_inbox SET text = text || char(10) || ${text} WHERE id = ${waiting.id}`;
        return;
      }
      const [backlog] = yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM bot_im_inbox
      WHERE channel_id = ${channelId} AND state IN ('received','running')`;
      if ((backlog?.count ?? 0) >= 8) return yield* respond("等待回复的消息较多，请稍后再试。");
      const thread = channel.thread_id ?? ThreadId.make(`bot-im:${NodeCrypto.randomUUID()}`);
      if (!channel.thread_id)
        yield* sql`UPDATE bot_im_channels SET thread_id = ${thread} WHERE id = ${channelId}`;
      yield* sql`UPDATE bot_im_inbox SET state = 'received', thread_id = ${thread}, message_id = ${`bot-im:${id}`},
      text = ${text}, due_at = ${now + mergeWindow} WHERE id = ${id}`;
    },
    sql.withTransaction,
    Effect.mapError(unavailable),
  );

  const finish = Effect.fn("ChannelInbox.finish")(
    function* (row: Reservation, state: "failed" | "completed" | "stopped", reply: string | null) {
      const [current] = yield* sql<{
        stopped: number;
      }>`SELECT stopped FROM bot_im_inbox WHERE id = ${row.id} AND state = 'running'`;
      if (!current) return;
      const safe =
        state === "completed" &&
        reply?.trim() &&
        !current.stopped &&
        !isSensitive(reply) &&
        !/(?:<think\b|\/(?:home|Users|tmp|var|etc|root)\/|[A-Za-z]:\\)/iu.test(reply)
          ? reply.slice(0, 3500)
          : null;
      const outcome = state === "completed" && !safe ? "failed" : state;
      const body =
        safe ??
        (outcome === "stopped"
          ? "已确认停止。"
          : current.stopped
            ? "停止请求已处理，原回复不会外发。"
            : "没有可回传的结果，请在 Work Hub 查看原会话。");
      yield* sql`UPDATE bot_im_inbox SET state = ${outcome}, result = ${safe} WHERE id = ${row.id}`;
      yield* enqueue(
        { id: row.channel_id, chat_id: row.chat_id, revision: row.revision },
        row.id,
        body,
      );
    },
    sql.withTransaction,
    Effect.mapError(unavailable),
  );
  return { receive, finish };
});
