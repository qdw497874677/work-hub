// oxlint-disable effecttsgo/node-builtin-import -- Route IDs must not expose platform identifiers.
import * as NodeCrypto from "node:crypto";
import type { BotMessagingAccess, BotMessagingInput, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { stale, unavailable } from "./ChannelErrors.ts";
import type { ChannelRow } from "./ChannelInbox.ts";
import type { ChannelMessage } from "./ChannelTransport.ts";

type AccessRow = {
  id: string;
  revision: number;
  kind: BotMessagingAccess["kind"];
  chat_id: string;
  sender_id: string | null;
  state: Exclude<BotMessagingAccess["state"], "expired">;
  duration: BotMessagingAccess["duration"];
  expires_at: number;
  grant_started: number;
  daily_limit: number;
  quota_day: number;
  used: number;
  thread_id: ThreadId | null;
};
const day = 86_400_000;
const maxPending = 200;

export const makeChannelAccess = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // resolve runs in the caller's transaction, after event deduplication.
  const resolve = Effect.fn("ChannelAccess.resolve")(function* (
    channel: ChannelRow,
    message: ChannelMessage,
    now: number,
  ) {
    if (
      !message.tenantId ||
      !message.chatId ||
      !message.senderId ||
      !Number.isSafeInteger(message.sentAt) ||
      message.tenantId !== channel.tenant_id ||
      message.sentAt < Math.max(channel.verified_at, channel.accept_after) ||
      message.sentAt > now + 60_000
    )
      return null;
    const [current] =
      yield* sql`SELECT c.id FROM bot_im_channels c JOIN bot_profiles b ON b.id = c.bot_id
      WHERE c.id = ${channel.id} AND c.revision = ${channel.revision} AND c.tenant_id = ${message.tenantId}
      AND c.enabled = 1 AND c.removed = 0 AND b.paused = 0 AND b.deleted_at IS NULL AND b.archived_at IS NULL`;
    if (!current) return null;
    const group = message.group === true;
    const kind = group ? "member" : "dm";
    if (group) {
      yield* sql`INSERT INTO bot_im_access (id,channel_id,parent_revision,tenant_id,kind,chat_id,sender_id)
        SELECT ${NodeCrypto.randomUUID()},${channel.id},${channel.revision},${message.tenantId},'group',${message.chatId},NULL
        WHERE (SELECT COUNT(*) FROM bot_im_access WHERE channel_id = ${channel.id} AND state = 'pending') < ${maxPending}
        ON CONFLICT DO NOTHING`;
    }
    if (group || message.text === "/request")
      yield* sql`INSERT INTO bot_im_access (id,channel_id,parent_revision,tenant_id,kind,chat_id,sender_id)
      SELECT ${NodeCrypto.randomUUID()},${channel.id},${channel.revision},${message.tenantId},${kind},${message.chatId},${message.senderId}
      WHERE (SELECT COUNT(*) FROM bot_im_access WHERE channel_id = ${channel.id} AND state = 'pending') < ${maxPending}
      ON CONFLICT DO NOTHING`;
    const [route] = yield* sql<
      AccessRow & { group_started: number | null }
    >`SELECT a.*, g.grant_started AS group_started
      FROM bot_im_access a LEFT JOIN bot_im_access g ON g.channel_id = a.channel_id AND g.tenant_id = a.tenant_id
        AND g.chat_id = a.chat_id AND g.kind = 'group' AND g.state = 'allowed' AND g.parent_revision = ${channel.revision}
        AND (g.expires_at = 0 OR g.expires_at > ${now})
      WHERE a.channel_id = ${channel.id} AND a.tenant_id = ${message.tenantId} AND a.kind = ${kind}
        AND a.chat_id = ${message.chatId} AND a.sender_id = ${message.senderId}
        AND a.parent_revision = ${channel.revision} AND a.state = 'allowed'
        AND (a.expires_at = 0 OR a.expires_at > ${now})`;
    if (
      !route ||
      message.sentAt <= route.grant_started ||
      (group && (route.group_started === null || message.sentAt <= route.group_started))
    )
      return null;
    return { id: route.id, threadId: route.thread_id, group };
  }, Effect.mapError(unavailable));

  const reserve = Effect.fn("ChannelAccess.reserve")(function* (id: string, now: number) {
    const quotaDay = Math.floor(now / day);
    const rows = yield* sql`UPDATE bot_im_access SET
      used = CASE WHEN duration = 'once' THEN used + 1 WHEN quota_day = ${quotaDay} THEN used + 1 ELSE 1 END,
      quota_day = ${quotaDay}
      WHERE id = ${id} AND id IN (SELECT id FROM bot_im_allowed)
        AND (expires_at = 0 OR expires_at > ${now})
        AND CASE WHEN duration = 'once' THEN used < 1 ELSE quota_day != ${quotaDay} OR used < daily_limit END
      RETURNING id`;
    return rows.length > 0;
  }, Effect.mapError(unavailable));

  const expire = Effect.fn("ChannelAccess.expire")(function* (now: number) {
    yield* sql`UPDATE bot_im_inbox SET state='expired', text='' WHERE state='received' AND expires_at<=${now}`;
  }, Effect.mapError(unavailable));

  const setThread = Effect.fn("ChannelAccess.setThread")(function* (
    id: string,
    threadId: ThreadId | null,
  ) {
    yield* sql`UPDATE bot_im_access SET thread_id = ${threadId} WHERE id = ${id} AND id IN (SELECT id FROM bot_im_allowed)`;
  }, Effect.mapError(unavailable));

  const snapshot = Effect.fn("ChannelAccess.snapshot")(function* (channelId: string) {
    const now = yield* Clock.currentTimeMillis;
    const rows =
      yield* sql<AccessRow>`SELECT * FROM bot_im_access WHERE channel_id = ${channelId} ORDER BY rowid DESC`;
    return rows.map((row): BotMessagingAccess => ({
      id: row.id,
      revision: row.revision,
      kind: row.kind,
      chatId: row.chat_id,
      senderId: row.sender_id,
      state:
        row.state === "allowed" && row.expires_at !== 0 && row.expires_at <= now
          ? "expired"
          : row.state,
      duration: row.duration,
      remaining:
        row.state !== "allowed" || (row.expires_at !== 0 && row.expires_at <= now)
          ? 0
          : row.duration === "once"
            ? Math.max(0, 1 - row.used)
            : Math.max(
                0,
                row.daily_limit - (row.quota_day === Math.floor(now / day) ? row.used : 0),
              ),
      threadId: row.thread_id,
    }));
  }, Effect.mapError(unavailable));

  const decide = Effect.fn("ChannelAccess.decide")(
    function* (input: Extract<BotMessagingInput, { action: "access" }>) {
      const now = yield* Clock.currentTimeMillis;
      const [row] =
        yield* sql<AccessRow>`SELECT a.* FROM bot_im_access a JOIN bot_im_channels c ON c.id = a.channel_id
      JOIN bot_profiles b ON b.id = c.bot_id WHERE a.id = ${input.accessId} AND a.channel_id = ${input.channelId}
      AND a.revision = ${input.accessRevision} AND a.parent_revision = ${input.revision} AND c.revision = ${input.revision}
      AND c.enabled = 1 AND c.removed = 0 AND b.paused = 0 AND b.archived_at IS NULL AND b.deleted_at IS NULL`;
      if (
        !row ||
        (row.kind === "group" && input.decision !== "always" && input.decision !== "deny") ||
        (input.decision === "unblock" && row.state !== "blocked") ||
        (row.state === "blocked" && input.decision !== "unblock")
      )
        return yield* stale;
      const decision = input.decision;
      const duration =
        decision === "once" || decision === "day" || decision === "week" || decision === "always"
          ? decision
          : null;
      const state = duration
        ? "allowed"
        : decision === "block"
          ? "blocked"
          : decision === "unblock"
            ? "pending"
            : "denied";
      const expires = duration === "day" ? now + day : duration === "week" ? now + 7 * day : 0;
      const updated =
        yield* sql`UPDATE bot_im_access SET id = ${NodeCrypto.randomUUID()}, revision = revision + 1, state = ${state}, duration = ${duration},
      grant_started = MAX(grant_started + 1, ${now}), expires_at = ${expires}, daily_limit = ${input.dailyLimit}, quota_day = -1, used = 0, thread_id = NULL
      WHERE id = ${row.id} AND revision = ${input.accessRevision} AND parent_revision = ${input.revision}
        AND EXISTS (SELECT 1 FROM bot_im_channels c JOIN bot_profiles b ON b.id = c.bot_id
          WHERE c.id = bot_im_access.channel_id AND c.revision = ${input.revision} AND c.enabled = 1 AND c.removed = 0
          AND b.paused = 0 AND b.archived_at IS NULL AND b.deleted_at IS NULL)
        AND (${duration} IS NULL OR kind != 'member' OR EXISTS (
          SELECT 1 FROM bot_im_access g WHERE g.channel_id = bot_im_access.channel_id
            AND g.tenant_id = bot_im_access.tenant_id AND g.chat_id = bot_im_access.chat_id
            AND g.kind = 'group' AND g.state = 'allowed' AND g.parent_revision = ${input.revision}
            AND (g.expires_at = 0 OR g.expires_at > ${now})))
      RETURNING id`;
      if (!updated.length) return yield* stale;
    },
    sql.withTransaction,
    Effect.mapError((error) => (error === stale ? stale : unavailable())),
  );

  return { resolve, reserve, expire, setThread, snapshot, decide };
});
