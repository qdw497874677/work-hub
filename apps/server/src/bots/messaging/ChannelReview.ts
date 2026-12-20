import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { isSensitive } from "../BotTidyTypes.ts";
import type { ChannelRow } from "./ChannelInbox.ts";

const key = (id: string) => id.slice(0, 8);
const stale = "该操作已失效。请发 /tasks 查看当前会话。";

// Only a follow-up text turn can be approved here. This never resolves provider or Worker approvals.
export const makeChannelReview = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return Effect.fn("ChannelReview.decide")(function* (
    channel: ChannelRow,
    incoming: string,
    text: string,
    now: number,
  ) {
    const [action, code, ...words] = text.split(/\s+/u);
    const [last] = yield* sql<{
      id: string;
      state: string;
      review: string | null;
      text: string;
      received_at: number;
      stopped: number;
    }>`SELECT id,state,review,text,received_at,stopped FROM bot_im_inbox
      WHERE channel_id=${channel.id} AND revision=${channel.revision} AND thread_id=${channel.thread_id}
        AND model_revision=(SELECT model_revision FROM bot_im_channels WHERE id=${channel.id})
        AND route_id IS NULL AND message_id IS NOT NULL AND media_json IS NULL
        AND sender_id=${channel.sender_id} AND chat_id=${channel.chat_id}
      ORDER BY rowid DESC LIMIT 1`;
    const recent = last && last.received_at > now - 86_400_000;
    if (!last || !recent) return "当前会话过去 24 小时没有文字任务。";
    const ref = key(last.id);
    const completed = last.state === "completed" && !last.stopped;
    const failed = last.state === "failed" && !last.stopped;
    if (action === "/tasks" || action === "查看任务") {
      if (last.review === "accepted") return `文字任务 #${ref} · 已验收`;
      if (completed)
        return `文字任务 #${ref} · 已完成\n验收 /accept ${ref}\n提出修改 /revise ${ref} 修改要求`;
      if (failed) return `文字任务 #${ref} · 未能回传\n申请重新生成 /retry ${ref}（可能再次计费）`;
      return `文字任务 #${ref} · ${last.stopped || last.state === "stopped" ? "已请求停止" : last.state === "running" ? "处理中" : last.state === "received" ? "等待中" : "已过期"}`;
    }
    if (!code || (!completed && !failed) || last.review) return stale;
    if (action === "/approve" || action === "/deny") {
      const [proposal] = yield* sql<{ id: string; text: string }>`SELECT id,text FROM bot_im_inbox
        WHERE review_of=${last.id} AND channel_id=${channel.id} AND review='pending' AND expires_at>${now}
        ORDER BY rowid DESC LIMIT 1`;
      if (!proposal || key(proposal.id) !== code || words.length) return stale;
      const approved = action === "/approve";
      yield* sql`UPDATE bot_im_inbox SET review=${approved ? "approved" : "denied"}, text='' WHERE id=${proposal.id}`;
      if (!approved) return "已取消，不会调用模型。";
      yield* sql`UPDATE bot_im_inbox SET review='continued' WHERE id=${last.id}`;
      yield* sql`UPDATE bot_im_inbox SET state='received',text=${proposal.text},review_of=${last.id},
        due_at=${now},thread_id=${channel.thread_id},message_id=${`bot-im:${incoming}`} WHERE id=${incoming}`;
      return "已确认一次文字回复。可发 /status 查询，或发 /stop 停止。";
    }
    if (ref !== code) return stale;
    if (action === "/accept" && completed && !words.length) {
      yield* sql`UPDATE bot_im_inbox SET review='accepted' WHERE id=${last.id}`;
      return `已验收文字任务 #${ref}。`;
    }
    const request =
      action === "/retry" && failed && !words.length
        ? last.text
        : action === "/revise" && completed
          ? words.join(" ")
          : "";
    if (!request || isSensitive(request) || /^\d{6,8}$/u.test(request) || request.startsWith("/"))
      return "请用 /tasks 查看可用操作，修改要求请勿包含敏感信息。";
    yield* sql`UPDATE bot_im_inbox SET review='expired',text='' WHERE review_of=${last.id} AND review='pending'`;
    yield* sql`UPDATE bot_im_inbox SET review='pending',review_of=${last.id},text=${request} WHERE id=${incoming}`;
    return `文字任务 #${ref} · ${failed ? "重试" : "修改"}\n仅本次使用原会话的文本模型，可能产生费用，无工具权限。10 分钟内回复：\n确认 /approve ${key(incoming)}\n取消 /deny ${key(incoming)}`;
  });
});
