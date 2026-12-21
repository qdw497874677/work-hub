// oxlint-disable effecttsgo/node-builtin-import -- IDs in durable reservations are independent of platform IDs.
import * as NodeCrypto from "node:crypto";
import {
  type BotId,
  type BotMessagingChannel,
  type MessageId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { isSensitive } from "../BotTidyTypes.ts";
import type { ChannelMessage } from "./ChannelTransport.ts";
import { makeChannelAccess } from "./ChannelAccess.ts";
import { unavailable } from "./ChannelErrors.ts";
import { makeChannelReview } from "./ChannelReview.ts";
import { makeChannelOwner } from "./ChannelOwner.ts";
import { makeChannelAssistants } from "./ChannelAssistants.ts";
export { stale, unavailable } from "./ChannelErrors.ts";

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
  media: number;
  media_after: number;
  human: number;
  selected_id: string | null;
  owner_revision: number;
  owner_after: number;
  device_request: string | null;
  device_until: number;
  enabled: number;
  revision: number;
  model_json: string | null;
  model_after?: number;
  owner_agent: number;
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
  claimed: number;
  stopped: number;
  route_id: string | null;
  assistant_id: string | null;
  event_id: string;
  media_json: string | null;
  text: string;
};

const help =
  "发送文字即可提问。/status 查看进度，/stop 请求停止，/new 新建会话，/model 查看回复模型。本人私聊发 /tasks 查看最近的文字任务及验收、修改或重试选项。";
const agentHelp =
  "本人私聊使用 Bot 主会话。/status 查看本渠道进度，/stop 停止本渠道请求，/model 查看模型。请在 Work Hub 处理审批或重开主会话。";
const ttl = 10 * 60_000;
const mergeWindow = 2000;
const encodeMedia = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
export const deliveryWindow = 50 * 60_000;

export const makeChannelInbox = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const access = yield* makeChannelAccess;
  const review = yield* makeChannelReview;
  const owners = yield* makeChannelOwner;
  const assistants = yield* makeChannelAssistants;
  const enqueue = Effect.fn("ChannelInbox.enqueue")(function* (
    channel: Pick<ChannelRow, "id" | "revision" | "chat_id">,
    id: string,
    text: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* sql`INSERT INTO bot_im_outbox (id, channel_id, revision, inbox_id, chat_id, text, created_at, state, route_id)
      SELECT ${NodeCrypto.randomUUID()}, c.id, c.revision, i.id, i.chat_id, ${text}, ${now}, 'received',i.route_id
      FROM bot_im_channels c JOIN bot_im_inbox i ON i.channel_id = c.id AND i.revision = c.revision
      WHERE i.id = ${id} AND c.id = ${channel.id} AND c.revision = ${channel.revision}
         AND c.enabled = 1 AND c.removed = 0 AND i.chat_id = ${channel.chat_id}
        AND ((i.route_id IS NULL AND c.human=0 AND c.chat_id = i.chat_id AND c.sender_id = i.sender_id
          AND (i.assistant_id IS NULL OR EXISTS(SELECT 1 FROM bot_im_active_assistants a
            WHERE a.channel_id=c.id AND a.id=i.assistant_id)))
          OR EXISTS(SELECT 1 FROM bot_im_allowed r WHERE r.id = i.route_id AND r.channel_id = c.id
            AND r.chat_id = i.chat_id AND r.sender_id = i.sender_id AND (r.expires_at = 0 OR r.expires_at > ${now})))`;
  });

  const receive = Effect.fn("ChannelInbox.receive")(
    function* (channelId: string, revision: number, message: ChannelMessage) {
      let text = message.text.trim();
      if (
        (!text && !message.media && !message.unsupported) ||
        text.length > 12000 ||
        message.topicId ||
        !Number.isSafeInteger(message.sentAt) ||
        !message.messageId ||
        message.senderId.length > 256 ||
        message.chatId.length > 256 ||
        !message.chatId ||
        !message.senderId ||
        !message.tenantId ||
        /^WH-\S+$/iu.test(text)
      )
        return;
      const now = yield* Clock.currentTimeMillis;
      const [parent] = yield* sql<ChannelRow>`
      SELECT c.* FROM bot_im_channels c JOIN bot_profiles b ON b.id = c.bot_id
      WHERE c.id = ${channelId} AND c.enabled = 1 AND c.removed = 0 AND c.revision = ${revision}
        AND (c.tenant_id = ${message.tenantId} OR (c.tenant_id = '' AND c.platform = 'feishu' AND c.verified_at = 0))
        AND b.paused = 0 AND b.deleted_at IS NULL AND b.archived_at IS NULL`;
      if (
        !parent ||
        message.sentAt < Math.max(parent.verified_at, parent.accept_after) ||
        message.sentAt > now + 60_000
      )
        return;
      const owner =
        !message.group &&
        parent.sender_id === message.senderId &&
        parent.chat_id === message.chatId;
      if (!parent.tenant_id && (!owner || !text || message.media || message.unsupported)) return;
      if (!owner && !message.group && parent.sender_id === message.senderId) return;
      if (owner && message.sentAt <= parent.owner_after) return;
      if (!owner && !message.group && text.toLowerCase() !== "/request") {
        const [permitted] =
          yield* sql`SELECT 1 FROM bot_im_allowed WHERE channel_id=${channelId} AND is_group=0 AND chat_id=${message.chatId} AND sender_id=${message.senderId}`;
        if (!permitted) return;
      }
      const id = NodeCrypto.randomUUID();
      const expired = now - message.sentAt >= ttl;
      const inserted = yield* sql`INSERT INTO bot_im_inbox
      (id,channel_id,revision,platform,app_id,event_id,chat_id,sender_id,received_at,expires_at,state,text)
      VALUES (${id},${channelId},${revision},${parent.platform},${parent.app_id},${message.messageId},
        ${message.chatId},${message.senderId},${now},${message.sentAt + ttl},${expired ? "expired" : "completed"},'')
      ON CONFLICT(platform,app_id,event_id) DO NOTHING RETURNING id`;
      if (!inserted.length || expired) return;
      if (!parent.tenant_id) {
        // Pin the inbound tenant in the same transaction as the first fresh scanner DM.
        yield* sql`UPDATE bot_im_channels SET tenant_id=${message.tenantId}, verified_at=${message.sentAt}
          WHERE id=${channelId} AND revision=${revision} AND tenant_id=''`;
        parent.tenant_id = message.tenantId;
        parent.verified_at = message.sentAt;
      }
      const route = owner ? null : yield* access.resolve(parent, message, now);
      if (!owner && !route) {
        yield* sql`UPDATE bot_im_inbox SET state='ignored',chat_id='',sender_id='' WHERE id=${id}`;
        return;
      }
      const routeId = route?.id ?? null;
      if (route) yield* sql`UPDATE bot_im_inbox SET route_id=${route.id} WHERE id=${id}`;
      const respond = (reply: string) =>
        enqueue({ id: channelId, revision, chat_id: message.chatId }, id, reply);
      let assistant: { id: string; threadId: ThreadId | null } | null = null;
      if (owner) {
        const control = yield* owners.receive(
          parent,
          id,
          message.media || message.unsupported ? "" : text,
          now,
        );
        if (control) return "reply" in control ? yield* respond(control.reply) : undefined;
        if (message.media && parent.selected_id)
          return yield* respond("请先发送 /back 返回默认 Bot，再发送附件。");
        if (!message.media && !message.unsupported) {
          const result = yield* assistants.resolve(parent, id, text, message.sentAt, now);
          if ("reply" in result) return yield* respond(result.reply);
          assistant = result.assistant;
          text = result.text;
          if (assistant)
            yield* sql`UPDATE bot_im_inbox SET assistant_id=${assistant.id} WHERE id=${id}`;
        }
      }
      const assistantId = assistant?.id ?? null;
      const agent =
        owner && !assistant && !route && parent.verified_at > 0 && parent.owner_agent === 1;
      const selected = route ?? assistant;
      const channel = selected
        ? { ...parent, chat_id: message.chatId, thread_id: selected.threadId }
        : parent;
      if (message.unsupported) return yield* respond("暂不支持这种消息，请改发文字。");
      if (agent && message.media)
        return yield* respond("Bot Agent 暂不支持渠道附件，请在 Work Hub 原会话中发送附件。");
      if (
        message.media &&
        (!owner ||
          !parent.media ||
          parent.platform !== "feishu" ||
          message.sentAt <= parent.media_after)
      )
        return yield* respond("附件仅限本人在 Work Hub 启用文件接收后的飞书私聊。请改发文字。");
      const command = message.media ? "" : text.toLowerCase();
      const [local] =
        agent &&
        channel.thread_id &&
        ["/stop", "停止", "/status", "查看进度", "/new", "新建会话"].includes(command)
          ? yield* sql<{ message_id: string; stopped: number; state: string }>`
            SELECT message_id,stopped,'running' AS state FROM bot_im_local_active
            WHERE channel_id=${channelId} AND revision=${revision} AND owner_after=${parent.owner_after}
              AND thread_id=${channel.thread_id} LIMIT 1`
          : [];
      const [incoming] = yield* sql<{
        state: string;
        stopped: number;
      }>`SELECT state,stopped FROM bot_im_inbox
      WHERE channel_id = ${channelId} AND revision = ${revision} AND route_id IS ${routeId}
        AND assistant_id IS ${assistantId} AND state IN ('received','running')
      ORDER BY received_at,rowid LIMIT 1`;
      const active = local ?? incoming;
      if (
        !message.media &&
        /^(?:\/(?:accept|revise|retry|approve|deny|tasks)|查看任务)(?:\s|$)/u.test(text)
      ) {
        if (agent) return yield* respond("请在 Work Hub 查看任务和处理审批。可发 /stop 请求停止。");
        if (!owner) return yield* respond("请由本人在私聊中查看或处理任务。");
        if (active) return yield* respond("请等待当前回复完成，或发 /stop。");
        return yield* respond(yield* review(channel, id, text, now));
      }
      switch (command) {
        case "/request":
          return yield* respond("已获准在此会话咨询。工具和项目访问未开放。");
        case "/help":
        case "帮助":
          return yield* respond(
            agent
              ? `${agentHelp}\n/bots 查看助手，/switch @助手 切换，/back 返回。/devices 申请在 Work Hub 选择设备。`
              : owner
                ? `${help}\n/bots 查看助手，/switch @助手 切换，/back 返回。/devices 申请在 Work Hub 选择设备。`
                : help,
          );
        case "/status":
        case "查看进度": {
          const status = !active
            ? "当前会话没有进行中的请求。"
            : active.stopped
              ? "正在请求停止。"
              : active.state === "running"
                ? "正在回复。"
                : "消息已收到，等待处理。";
          return yield* respond(
            agent && active ? `${status} 可发 /stop 请求停止；请在 Work Hub 处理审批。` : status,
          );
        }
        case "/stop":
        case "停止":
          if (!active) return yield* respond("当前会话没有进行中的请求。");
          if (local)
            yield* sql`UPDATE bot_im_local_turns SET stopped=1 WHERE message_id=${local.message_id}`;
          yield* sql`UPDATE bot_im_inbox SET stopped = 1, state = CASE WHEN state = 'received' THEN 'stopped' ELSE state END
          WHERE channel_id = ${channelId} AND revision = ${revision} AND route_id IS ${routeId}
            AND assistant_id IS ${assistantId} AND state IN ('received','running')`;
          return yield* respond(
            active.state === "running" ? "已请求停止，等待会话确认。" : "已取消等待中的消息。",
          );
        case "/new":
        case "新建会话":
          if (active) return yield* respond("请先等待当前回复完成，或发送 /stop。");
          if (agent)
            return yield* respond(
              "本人私聊与 Work Hub 共用主会话。请在 Work Hub 重开主会话，原记录会保留。",
            );
          if (route) yield* access.setThread(route.id, null);
          else if (assistant) yield* assistants.setThread(assistant.id, null);
          else yield* sql`UPDATE bot_im_channels SET thread_id = NULL WHERE id = ${channelId}`;
          return yield* respond("下一条消息将开启新会话。原会话保留在 Work Hub。");
        case "/model": {
          if (!owner) return yield* respond("当前仅允许文字咨询。");
          if (agent) {
            const [model] = yield* sql<{ instance: string | null; name: string | null }>`
              SELECT json_extract(model_selection_json, '$.instanceId') AS instance,
                json_extract(model_selection_json, '$.model') AS name
              FROM bot_profiles WHERE id = ${parent.bot_id} AND paused = 0
                AND deleted_at IS NULL AND archived_at IS NULL AND json_valid(model_selection_json)`;
            return yield* respond(
              model?.instance && model.name
                ? `Bot Agent 模型：${model.instance} / ${model.name}`
                : "Bot Agent 模型不可用，请在 Work Hub 检查 Bot 设置。",
            );
          }
          const [model] = yield* sql<{
            name: string | null;
          }>`SELECT json_extract(model_json, '$.model') AS name
          FROM bot_im_channels WHERE id = ${channelId}`;
          return yield* respond(model?.name ? `文本回复模型：${model.name}` : "未开启自动回复。");
        }
      }
      if (!message.media && text.startsWith("/")) return yield* respond(agent ? agentHelp : help);
      if (!agent && !message.media && message.sentAt <= (parent.model_after ?? 0)) return;
      if (!channel.model_json && !message.media && !agent)
        return yield* respond(
          "收发正常。请在 Work Hub 的消息渠道中开启 Bot Agent，或选择文本模型以自动回复。",
        );
      if (!message.media && (isSensitive(text) || /^\d{6,8}$/u.test(text)))
        return yield* respond("这条消息可能包含敏感信息，未发送给模型。");
      // Pin the Home generation at receipt. On a Bot's first DM the dispatcher
      // opens its first Home outside this transaction, before publishing the run.
      if (agent) {
        const [current] = yield* sql<{ home_thread_id: ThreadId | null }>`
          SELECT home_thread_id FROM bot_profiles WHERE id=${parent.bot_id}`;
        if (!current) return;
        if (current.home_thread_id !== channel.thread_id) {
          channel.thread_id = current.home_thread_id;
          yield* sql`UPDATE bot_im_channels SET thread_id=${channel.thread_id} WHERE id=${channelId}`;
        }
      }
      const trackReaction = (reservationId: string) =>
        agent && parent.platform === "feishu"
          ? sql`INSERT INTO bot_im_reactions (inbox_id,reservation_id) VALUES (${id},${reservationId})`
          : Effect.void;
      yield* access.expire(now);
      const [waiting] = yield* sql<{ id: string; size: number; received_at: number }>`
      SELECT id,length(text) AS size,received_at FROM bot_im_inbox
      WHERE channel_id = ${channelId} AND revision = ${revision} AND state = 'received'
        AND thread_id IS ${channel.thread_id} AND route_id IS ${routeId} AND assistant_id IS ${assistantId}
        AND media_json IS NULL AND review_of IS NULL AND sender_id = ${message.senderId} AND chat_id = ${message.chatId}
      ORDER BY received_at DESC,rowid DESC LIMIT 1`;
      if (
        !message.media &&
        waiting &&
        waiting.received_at + mergeWindow > now &&
        waiting.size + text.length < 12000
      ) {
        yield* sql`UPDATE bot_im_inbox SET text = text || char(10) || ${text} WHERE id = ${waiting.id}`;
        yield* trackReaction(waiting.id);
        return;
      }
      const [backlog] = yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM bot_im_inbox
      WHERE channel_id = ${channelId} AND state IN ('received','running')`;
      if ((backlog?.count ?? 0) >= 8) return yield* respond("等待回复的消息较多，请稍后再试。");
      if (route && !(yield* access.reserve(route.id, now)))
        return yield* respond("可用咨询次数已用完，请联系渠道所有者。");
      if (message.media) {
        const [usage] = yield* sql<{
          count: number;
        }>`SELECT COUNT(*) AS count FROM bot_im_inbox WHERE channel_id=${channelId} AND media_json IS NOT NULL AND received_at>${now - 86400000}`;
        if ((usage?.count ?? 0) >= 20)
          return yield* respond("过去 24 小时已接收 20 个附件，请稍后再试。");
      }
      const thread = agent
        ? channel.thread_id
        : (channel.thread_id ?? ThreadId.make(`bot-im:${NodeCrypto.randomUUID()}`));
      if (!agent && !channel.thread_id && thread) {
        if (route) yield* access.setThread(route.id, thread);
        else if (assistant) yield* assistants.setThread(assistant.id, thread);
        else yield* sql`UPDATE bot_im_channels SET thread_id = ${thread} WHERE id = ${channelId}`;
      }
      yield* sql`UPDATE bot_im_inbox SET state = 'received', thread_id = ${thread}, message_id = ${`bot-im:${id}`},
      text = ${message.media ? "收到私聊附件" : text}, media_json=${message.media ? yield* encodeMedia(message.media) : null}, due_at = ${message.media ? now : now + mergeWindow} WHERE id = ${id}`;
      yield* trackReaction(id);
    },
    sql.withTransaction,
    Effect.mapError(unavailable),
  );

  const finish = Effect.fn("ChannelInbox.finish")(
    function* (
      row: Reservation,
      state: "failed" | "completed" | "stopped",
      reply: string | null,
      expiryOnly = false,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const [current] = yield* sql<{
        stopped: number;
        expires_at: number;
        claimed: number;
      }>`SELECT stopped,expires_at,claimed FROM bot_im_inbox WHERE id = ${row.id} AND state = 'running'`;
      if (!current) return;
      if (expiryOnly && (current.claimed || current.expires_at > now)) return;
      const staleHome =
        row.thread_id?.startsWith("bot-chat-") &&
        !(yield* sql`SELECT 1 FROM bot_im_home_threads WHERE channel_id=${row.channel_id} AND thread_id=${row.thread_id}`)
          .length;
      if ((!current.claimed && current.expires_at <= now) || staleHome) {
        yield* sql`UPDATE bot_im_inbox SET state = 'expired', text = '', result = NULL WHERE id = ${row.id}`;
        return;
      }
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
          : row.media_json
            ? "未能接收附件。请检查飞书资源读取权限、文件格式和 2 MiB 大小限制。"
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
  return { receive, finish, expire: (now: number) => access.expire(now).pipe(sql.withTransaction) };
});
