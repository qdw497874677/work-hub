// oxlint-disable effecttsgo/node-builtin-import -- Grant IDs must never be reused.
import * as NodeCrypto from "node:crypto";
import type { BotId, BotMessagingInput, BotMessagingOwner, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { isSensitive } from "../BotTidyTypes.ts";
import { stale, unavailable } from "./ChannelErrors.ts";
import type { ChannelRow } from "./ChannelInbox.ts";

type Assistant = {
  id: string;
  bot_id: BotId;
  handle: string;
  role: string;
  thread_id: ThreadId | null;
  grant_started: number;
};
const handlePattern = /^(?!everyone$)[a-z][a-z0-9_-]{1,31}$/u;
const risky =
  /(?:system\s*prompt|developer\s*message|ignore\s+(?:all\s+)?(?:previous|prior|instructions)|full\s*access|绕过|忽略.{0,8}指令|系统提示|完整权限|执行命令|shell|terminal|终端|凭据|credentials?)/iu;
const validPublic = (text: string, max: number) =>
  text.trim().length > 0 && text.length <= max && !isSensitive(text) && !risky.test(text);

export const makeChannelAssistants = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const edit = Effect.fn("ChannelAssistants.edit")(
    function* (input: Extract<BotMessagingInput, { action: "assistant" | "dismiss-draft" }>) {
      if (input.action === "dismiss-draft") {
        const deleted =
          yield* sql`DELETE FROM bot_im_assistant_drafts WHERE channel_id=${input.channelId} AND id=${input.draftId} RETURNING id`;
        if (!deleted.length) return yield* stale;
        return;
      }
      const [channel] = yield* sql<{
        bot_id: BotId;
      }>`SELECT bot_id FROM bot_im_channels WHERE id=${input.channelId}`;
      if (!channel || channel.bot_id === input.botId) return yield* stale;
      const [existing] = yield* sql<{
        id: string;
      }>`SELECT id FROM bot_im_assistants WHERE channel_id=${input.channelId} AND bot_id=${input.botId} AND active=1`;
      if (input.role === null) {
        if (!existing) return yield* stale;
        yield* sql`UPDATE bot_im_assistants SET active=0 WHERE id=${existing.id} AND active=1`;
        return;
      }
      const role = input.role.trim();
      if (!validPublic(role, 250)) return yield* stale;
      const [bot] =
        yield* sql`SELECT id FROM bot_profiles WHERE id=${input.botId} AND paused=0 AND archived_at IS NULL AND deleted_at IS NULL`;
      if (!bot) return yield* stale;
      const [count] = yield* sql<{
        count: number;
      }>`SELECT count(*) AS count FROM bot_im_assistants WHERE channel_id=${input.channelId} AND active=1`;
      if (!existing && (count?.count ?? 0) >= 10) return yield* stale;
      if (existing) yield* sql`UPDATE bot_im_assistants SET active=0 WHERE id=${existing.id}`;
      const now = yield* Clock.currentTimeMillis;
      const [fence] = yield* sql<{
        assistant_after: number;
      }>`UPDATE bot_im_channels SET assistant_after=MAX(assistant_after+1,${now}) WHERE id=${input.channelId} RETURNING assistant_after`;
      if (!fence) return yield* stale;
      yield* sql`INSERT INTO bot_im_assistants (id,channel_id,bot_id,role,grant_started)
      VALUES (${NodeCrypto.randomUUID()},${input.channelId},${input.botId},${role},${fence.assistant_after})`;
    },
    Effect.mapError((error) => (error === stale ? stale : unavailable())),
  );

  const snapshot = Effect.fn("ChannelAssistants.snapshot")(function* (channelId: string) {
    const rows =
      yield* sql<Assistant>`SELECT v.*,a.grant_started FROM bot_im_active_assistants v JOIN bot_im_assistants a ON a.id=v.id WHERE v.channel_id=${channelId} ORDER BY v.handle`;
    const [channel] = yield* sql<{
      bot_id: BotId | null;
    }>`SELECT a.bot_id FROM bot_im_channels c LEFT JOIN bot_im_active_assistants a ON a.id=c.selected_id AND a.channel_id=c.id WHERE c.id=${channelId}`;
    const [draft] = yield* sql<{
      id: string;
      handle: string;
      display_name: string;
      purpose: string;
    }>`SELECT * FROM bot_im_assistant_drafts WHERE channel_id=${channelId}`;
    return {
      selected: channel?.bot_id ?? null,
      assistants: rows.map((row) => ({
        botId: row.bot_id,
        handle: row.handle,
        role: row.role,
        threadId: row.thread_id,
      })),
      draft: draft
        ? {
            id: draft.id,
            handle: draft.handle,
            displayName: draft.display_name,
            purpose: draft.purpose,
          }
        : null,
    } satisfies Pick<BotMessagingOwner, "selected" | "assistants" | "draft">;
  }, Effect.mapError(unavailable));

  const resolve = Effect.fn("ChannelAssistants.resolve")(function* (
    channel: ChannelRow,
    _id: string,
    text: string,
    sentAt: number,
    now: number,
  ) {
    const [current] = yield* sql<{
      selected_id: string | null;
      assistant_after: number;
    }>`SELECT selected_id,assistant_after FROM bot_im_channels WHERE id=${channel.id} AND revision=${channel.revision} AND enabled=1 AND removed=0`;
    if (!current) return { reply: "渠道状态已变化，请重试。" };
    const trimmed = text.trim();
    const command = trimmed.match(/^\/(bots|switch|back|draft)(?:\s+([\s\S]*))?$/iu);
    if (command) {
      const name = command[1]!.toLowerCase();
      const args = (command[2] ?? "").trim();
      if (name === "bots") {
        const list = yield* snapshot(channel.id);
        return {
          reply: list.assistants.length
            ? `已授权助手：${list.assistants.map((a) => `@${a.handle}`).join("、")}。`
            : "尚未授权助手，请在 Work Hub 中授权。",
        };
      }
      if (sentAt <= current.assistant_after || sentAt > now + 60_000)
        return { reply: "这条指令已过期，请重新发送。" };
      if (name === "back" && !args) {
        yield* sql`UPDATE bot_im_channels SET selected_id=NULL,owner_revision=owner_revision+1,assistant_after=MAX(assistant_after+1,${now},${sentAt}) WHERE id=${channel.id}`;
        return { reply: "已返回默认 Bot。" };
      }
      if (name === "switch") {
        const handle = args.replace(/^@/u, "").toLowerCase();
        const [assistant] =
          yield* sql<Assistant>`SELECT v.*,a.grant_started FROM bot_im_active_assistants v JOIN bot_im_assistants a ON a.id=v.id WHERE v.channel_id=${channel.id} AND v.handle=${handle}`;
        if (!assistant || sentAt <= assistant.grant_started)
          return { reply: "助手未授权或指令已过期，请在 Work Hub 检查。" };
        yield* sql`UPDATE bot_im_channels SET selected_id=${assistant.id},owner_revision=owner_revision+1,assistant_after=MAX(assistant_after+1,${now},${sentAt}) WHERE id=${channel.id}`;
        return { reply: `已切换到 @${assistant.handle}。发送 /back 返回默认 Bot。` };
      }
      if (name === "draft") {
        const match = args.match(/^(\S+)\s+(\S+)\s+([\s\S]+)$/u);
        if (
          !match ||
          !handlePattern.test(match[1]!) ||
          isSensitive(match[1]!) ||
          !validPublic(match[2]!, 80) ||
          !validPublic(match[3]!, 4000)
        )
          return { reply: "请使用 /draft handle 名称 用途，且不要包含敏感信息。" };
        const created =
          yield* sql`INSERT INTO bot_im_assistant_drafts (id,channel_id,handle,display_name,purpose) VALUES (${NodeCrypto.randomUUID()},${channel.id},${match[1]!},${match[2]!},${match[3]!.trim()}) ON CONFLICT(channel_id) DO NOTHING RETURNING id`;
        if (!created.length) return { reply: "已有待处理草稿，请先在 Work Hub 处理。" };
        yield* sql`UPDATE bot_im_channels SET owner_revision=owner_revision+1,assistant_after=MAX(assistant_after+1,${now}) WHERE id=${channel.id}`;
        return { reply: "已提出草稿，请在 Work Hub 确认；尚未创建 Bot。" };
      }
      return { reply: "用法：/bots、/switch @handle、/back、/draft handle 名称 用途。" };
    }
    if (sentAt <= current.assistant_after || sentAt > now + 60_000)
      return { reply: "这条消息已过期，请重新发送。" };
    const mention = trimmed.match(/^@([a-z][a-z0-9_-]{1,31})(?:\s+([\s\S]+))?$/u);
    if (!mention && trimmed.startsWith("@")) return { reply: "请使用 @handle 后接普通消息。" };
    let assistant: Assistant | undefined;
    if (mention) {
      if (
        !mention[2] ||
        /^(?:\/|(?:停止|新建会话|查看任务|帮助|查看进度|我的设备)(?:\s|$))/u.test(mention[2].trim())
      )
        return { reply: "请在 @助手 后发送普通消息。" };
      [assistant] =
        yield* sql<Assistant>`SELECT v.*,a.grant_started FROM bot_im_active_assistants v JOIN bot_im_assistants a ON a.id=v.id WHERE v.channel_id=${channel.id} AND v.handle=${mention[1]!}`;
      if (!assistant || sentAt <= assistant.grant_started)
        return { reply: "助手未授权或消息已过期。" };
    } else if (current.selected_id) {
      [assistant] =
        yield* sql<Assistant>`SELECT v.*,a.grant_started FROM bot_im_active_assistants v JOIN bot_im_assistants a ON a.id=v.id WHERE v.id=${current.selected_id} AND v.channel_id=${channel.id}`;
      if (!assistant || sentAt <= current.assistant_after || sentAt <= assistant.grant_started)
        return { reply: "当前助手不可用或消息已过期，发送 /back 或重新选择。" };
    }
    return {
      text: mention ? mention[2]!.trim() : text,
      assistant: assistant ? { id: assistant.id, threadId: assistant.thread_id } : null,
    };
  }, Effect.mapError(unavailable));

  const setThread = Effect.fn("ChannelAssistants.setThread")(function* (
    id: string,
    threadId: ThreadId | null,
  ) {
    yield* sql`UPDATE bot_im_assistants SET thread_id=${threadId} WHERE id=${id} AND id IN (SELECT id FROM bot_im_active_assistants)`;
  }, Effect.mapError(unavailable));
  return { edit, snapshot, resolve, setThread };
});
