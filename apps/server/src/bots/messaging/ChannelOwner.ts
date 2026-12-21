// oxlint-disable effecttsgo/node-builtin-import -- Delivery identifiers must be independent of client command IDs.
import * as NodeCrypto from "node:crypto";
import {
  BotError,
  CommandId,
  type BotMessagingInput,
  type BotMessagingOwner,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { BotProfiles } from "../BotProfiles.ts";
import { isSensitive } from "../BotTidyTypes.ts";
import { makeChannelAlerts } from "./ChannelAlerts.ts";
import { makeChannelAssistants } from "./ChannelAssistants.ts";
import { stale, unavailable } from "./ChannelErrors.ts";
import type { ChannelRow } from "./ChannelInbox.ts";

type OwnerInput = Extract<BotMessagingInput, { ownerRevision: number }>;
type DraftApproval = Extract<OwnerInput, { action: "approve-draft" }>;
type Entry = BotMessagingOwner["entries"][number];
const isBotError = Schema.is(BotError);

export const makeChannelOwner = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const assistants = yield* makeChannelAssistants;
  const alerts = yield* makeChannelAlerts;

  const receive = Effect.fn("ChannelOwner.receive")(function* (
    channel: ChannelRow,
    id: string,
    text: string,
    now: number,
  ) {
    if (channel.human) {
      const body = !text
        ? "暂不支持接管时接收附件。"
        : isSensitive(text) || /^\d{6,8}$/u.test(text)
          ? "敏感内容已隐藏。"
          : text;
      yield* sql`INSERT INTO bot_im_entries(id,channel_id,revision,kind,text,created_at)
        VALUES (${id},${channel.id},${channel.revision},'received',${body},${now})`;
      return { handled: true } as const;
    }
    if (text.toLowerCase() !== "/devices" && text !== "我的设备") return null;
    yield* sql`UPDATE bot_im_channels SET owner_revision=owner_revision+1,device_request=${id},
      device_until=${now + 600_000} WHERE id=${channel.id} AND device_until<=${now}`;
    return {
      reply: "请在 10 分钟内回到 Work Hub 的消息渠道，选择设备并确认咨询内容。尚未发送或执行。",
    } as const;
  });

  const command = Effect.fn("ChannelOwner.command")(function* (
    input: Exclude<OwnerInput, DraftApproval>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (input.action === "write") {
      const [prior] = yield* sql<{
        channel_id: string;
        revision: number;
        kind: string;
        text: string;
      }>`
        SELECT channel_id,revision,kind,text FROM bot_im_entries WHERE command_id=${input.commandId}`;
      if (prior) {
        if (
          prior.channel_id !== input.channelId ||
          prior.revision !== input.revision ||
          prior.kind !== input.kind ||
          prior.text !== input.text
        )
          return yield* stale;
        return;
      }
    }
    const [row] = yield* sql<ChannelRow>`UPDATE bot_im_channels SET owner_revision=owner_revision+1
      WHERE id=${input.channelId} AND revision=${input.revision} AND owner_revision=${input.ownerRevision}
        AND enabled=1 AND removed=0 AND EXISTS(SELECT 1 FROM bot_profiles b
          WHERE b.id=bot_im_channels.bot_id AND b.deleted_at IS NULL AND b.archived_at IS NULL AND b.paused=0)
      RETURNING *`;
    if (!row) return yield* stale;
    switch (input.action) {
      case "owner-agent":
        if (row.human || !!row.owner_agent === input.enabled) return yield* stale;
        // Only rotate the owner's private conversation. A channel revision would revoke other grants.
        yield* sql`UPDATE bot_im_channels SET owner_agent=${Number(input.enabled)},thread_id=NULL,
          owner_after=MAX(owner_after+1,${now}),media=0 WHERE id=${row.id}`;
        yield* sql`UPDATE bot_im_inbox SET stopped=1,state=CASE WHEN state='received' THEN 'expired' ELSE state END
          WHERE channel_id=${row.id} AND route_id IS NULL AND assistant_id IS NULL AND state IN ('received','running')`;
        yield* sql`UPDATE bot_im_inbox SET review='expired',text='' WHERE channel_id=${row.id}
          AND route_id IS NULL AND assistant_id IS NULL AND review='pending'`;
        yield* sql`UPDATE bot_im_outbox SET state='expired',text='' WHERE channel_id=${row.id}
          AND inbox_id IN (SELECT id FROM bot_im_inbox WHERE channel_id=${row.id} AND route_id IS NULL AND assistant_id IS NULL)
          AND state IN ('received','sending','failed','uncertain')`;
        break;
      case "takeover":
        if (!!row.human === input.enabled) return yield* stale;
        yield* sql`UPDATE bot_im_channels SET human=${Number(input.enabled)},owner_after=${now},
          device_request=NULL,device_until=0 WHERE id=${row.id}`;
        break;
      case "write": {
        if (!row.human) return yield* stale;
        if (input.kind === "reply" && (isSensitive(input.text) || /^\d{6,8}$/u.test(input.text)))
          return yield* new BotError({
            reason: "invalid",
            detail: "Remove sensitive content before sending.",
          });
        const id = NodeCrypto.randomUUID();
        yield* sql`INSERT INTO bot_im_entries(id,channel_id,revision,kind,text,created_at,command_id)
          VALUES (${id},${row.id},${row.revision},${input.kind},${input.text},${now},${input.commandId})`;
        if (input.kind === "reply")
          yield* sql`INSERT INTO bot_im_outbox(id,channel_id,revision,inbox_id,chat_id,text,created_at,state,manual)
            VALUES (${NodeCrypto.randomUUID()},${row.id},${row.revision},${id},${row.chat_id},${input.text},${now},'received',1)`;
        break;
      }
      case "assistant":
      case "dismiss-draft":
        yield* assistants.edit(input);
        break;
      case "dismiss-device":
        if (input.requestId !== row.device_request) return yield* stale;
        yield* sql`UPDATE bot_im_channels SET device_request=NULL,device_until=0 WHERE id=${row.id}`;
        break;
      case "alerts":
        yield* alerts.edit(input);
        break;
    }
  }, sql.withTransaction);

  const approveDraft = Effect.fn("ChannelOwner.approveDraft")(function* (
    input: DraftApproval,
    createLocked: BotProfiles["Service"]["createLocked"],
  ) {
    const [eligible] = yield* sql`SELECT 1 FROM bot_im_channels c
      JOIN bot_profiles b ON b.id=c.bot_id
      JOIN bot_im_assistant_drafts d ON d.channel_id=c.id
      WHERE c.id=${input.channelId} AND c.revision=${input.revision}
        AND c.owner_revision=${input.ownerRevision} AND c.enabled=1 AND c.removed=0
        AND b.deleted_at IS NULL AND b.archived_at IS NULL AND b.paused=0 AND d.id=${input.draftId}`;
    if (!eligible) return yield* stale;
    yield* createLocked(
      {
        ...input.profile,
        commandId: CommandId.make(`im-draft:${input.draftId}`),
      },
      {
        beforeInsert: command({ ...input, action: "dismiss-draft" }).pipe(
          Effect.mapError((error) => (isBotError(error) ? error : unavailable())),
        ),
      },
    );
  });

  const snapshot = Effect.fn("ChannelOwner.snapshot")(function* (row: ChannelRow) {
    const now = yield* Clock.currentTimeMillis;
    const entries = yield* sql<{
      id: string;
      kind: Entry["kind"];
      text: string;
      created_at: number;
    }>`
      SELECT id,kind,text,created_at FROM bot_im_entries WHERE channel_id=${row.id} AND revision=${row.revision}
      ORDER BY created_at DESC,rowid DESC LIMIT 12`;
    return {
      revision: row.owner_revision,
      human: !!row.human,
      deviceRequest: row.device_until > now ? row.device_request : null,
      entries: entries.map(({ id, kind, text, created_at }) => ({
        id,
        kind,
        text,
        at: DateTime.formatIso(DateTime.makeUnsafe(created_at)),
      })),
      alerts: yield* alerts.snapshot(row.id),
      ...(yield* assistants.snapshot(row.id)),
    } satisfies BotMessagingOwner;
  });
  return { receive, command, approveDraft, snapshot };
});
