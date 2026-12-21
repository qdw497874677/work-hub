// oxlint-disable effecttsgo/node-builtin-import -- Outbox IDs must not expose channel identifiers.
import * as NodeCrypto from "node:crypto";
import type { BotMessagingAlerts, BotMessagingInput } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { stale, unavailable } from "./ChannelErrors.ts";

const hour = 3_600_000;
const day = 24 * hour;
const defaults: BotMessagingAlerts = {
  enabled: false,
  success: true,
  failure: true,
  decision: true,
  daily: false,
  inspection: false,
  hour: 9,
  quietStart: null,
  quietEnd: null,
};

type AlertRow = {
  channel_id: string;
  revision: number;
  enabled: number;
  success: number;
  failure: number;
  decision: number;
  daily: number;
  inspection: number;
  hour: number;
  quiet_start: number | null;
  quiet_end: number | null;
  slot: number;
  success_pending: number;
  failure_pending: number;
  decision_pending: number;
  pending_at: number;
  chat_id: string;
  bot_id: string;
  alertable: number;
};

export const makeChannelAlerts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const snapshot = Effect.fn("ChannelAlerts.snapshot")(function* (channelId: string) {
    const [row] =
      yield* sql<AlertRow>`SELECT a.* FROM bot_im_alerts a JOIN bot_im_channels c ON c.id=a.channel_id AND c.revision=a.revision WHERE a.channel_id=${channelId}`;
    if (!row) return defaults;
    return {
      enabled: !!row.enabled,
      success: !!row.success,
      failure: !!row.failure,
      decision: !!row.decision,
      daily: !!row.daily,
      inspection: !!row.inspection,
      hour: row.hour,
      quietStart: row.quiet_start,
      quietEnd: row.quiet_end,
    } satisfies BotMessagingAlerts;
  }, Effect.mapError(unavailable));

  // The caller owns the channel and owner revision compare-and-swap transaction.
  const edit = Effect.fn("ChannelAlerts.edit")(
    function* (input: Extract<BotMessagingInput, { action: "alerts" }>) {
      const now = yield* Clock.currentTimeMillis;
      const a = input.alerts;
      if (
        (a.quietStart === null) !== (a.quietEnd === null) ||
        (a.quietStart !== null && a.quietStart === a.quietEnd)
      )
        return yield* stale;
      const today = Math.floor(now / day);
      const slot = now >= today * day + a.hour * hour ? today : today - 1;
      yield* sql`INSERT INTO bot_im_alerts (channel_id,revision,enabled,success,failure,decision,daily,inspection,hour,quiet_start,quiet_end,slot)
      VALUES (${input.channelId},${input.revision},${Number(a.enabled)},${Number(a.success)},${Number(a.failure)},${Number(a.decision)},${Number(a.daily)},${Number(a.inspection)},${a.hour},${a.quietStart},${a.quietEnd},${slot})
      ON CONFLICT(channel_id) DO UPDATE SET revision=excluded.revision,enabled=excluded.enabled,success=excluded.success,
        failure=excluded.failure,decision=excluded.decision,daily=excluded.daily,inspection=excluded.inspection,
        hour=excluded.hour,quiet_start=excluded.quiet_start,quiet_end=excluded.quiet_end,
        slot=CASE WHEN bot_im_alerts.revision=excluded.revision THEN MAX(bot_im_alerts.slot,excluded.slot) ELSE excluded.slot END,
        success_pending=0,failure_pending=0,decision_pending=0,pending_at=0`;
      yield* sql`UPDATE bot_im_outbox SET state='expired', text='' WHERE channel_id=${input.channelId} AND alert=1 AND state IN ('received','failed','uncertain','sending')`;
    },
    Effect.mapError((error) => (error === stale ? stale : unavailable())),
  );

  const tick = Effect.fn("ChannelAlerts.tick")(
    function* () {
      const now = yield* Clock.currentTimeMillis;
      const today = Math.floor(now / day);
      const rows = yield* sql<AlertRow>`SELECT a.*,c.chat_id,c.bot_id,
      EXISTS(SELECT 1 FROM bot_im_alertable v WHERE v.channel_id=c.id) AS alertable
      FROM bot_im_alerts a JOIN bot_im_channels c ON c.id=a.channel_id
      WHERE a.enabled=1 AND c.revision=a.revision`;
      let next: number | null = null;
      for (const row of rows) {
        const scheduled = today * day + row.hour * hour;
        const due =
          (row.daily || row.inspection) &&
          row.slot < today &&
          now >= scheduled &&
          now < scheduled + 60_000;
        const pending = row.success_pending + row.failure_pending + row.decision_pending > 0;
        const fresh = pending && row.pending_at > now - 300_000 && row.pending_at <= now + 60_000;
        if (row.slot < today && now >= scheduled) {
          yield* sql`UPDATE bot_im_alerts SET slot=${today} WHERE channel_id=${row.channel_id} AND revision=${row.revision}`;
        }
        if (pending) {
          yield* sql`UPDATE bot_im_alerts SET success_pending=0,failure_pending=0,decision_pending=0,pending_at=0 WHERE channel_id=${row.channel_id} AND revision=${row.revision}`;
        }
        if (row.alertable && (due || fresh)) {
          const parts: string[] = [];
          if (fresh)
            parts.push(
              `任务更新：已完成 ${row.success_pending} 项，失败 ${row.failure_pending} 项，等待您决定 ${row.decision_pending} 项。`,
            );
          if (due) {
            const tables = yield* sql<{
              name: string;
            }>`SELECT name FROM sqlite_master WHERE type='table' AND name IN ('bot_work','bot_work_workers')`;
            if (tables.some((table) => table.name === "bot_work")) {
              const [counts] = yield* sql<{ open: number; waiting: number; done: number }>`SELECT
              COALESCE(SUM(CASE WHEN json_valid(data) AND json_extract(data,'$.status')='open' THEN 1 ELSE 0 END),0) AS open,
              COALESCE(SUM(CASE WHEN json_valid(data) AND json_extract(data,'$.status')='waiting-owner' THEN 1 ELSE 0 END),0) AS waiting,
              COALESCE(SUM(CASE WHEN json_valid(data) AND json_extract(data,'$.status')='done' THEN 1 ELSE 0 END),0) AS done
              FROM bot_work WHERE bot_id=${row.bot_id}`;
              if (row.daily)
                parts.push(
                  `每日总结：进行中 ${counts!.open} 项，等待您决定 ${counts!.waiting} 项，已完成 ${counts!.done} 项。`,
                );
              if (row.inspection) {
                let failed = 0;
                if (tables.length === 2) {
                  const [count] = yield* sql<{
                    count: number;
                  }>`SELECT COUNT(*) AS count FROM bot_worker_current w JOIN bot_work b ON b.id=w.work_id
                    WHERE b.bot_id=${row.bot_id} AND w.state='failed' AND w.invalidated=0`;
                  failed = count!.count;
                }
                parts.push(`巡检：等待您决定 ${counts!.waiting} 项，执行失败 ${failed} 项。`);
              }
            }
          }
          if (parts.length) {
            const id = NodeCrypto.randomUUID();
            yield* sql`INSERT INTO bot_im_outbox (id,channel_id,revision,inbox_id,chat_id,text,created_at,state,route_id,alert)
            VALUES (${id},${row.channel_id},${row.revision},${`alert:${id}`},${row.chat_id},${parts.join("\n")},${now},'received',NULL,1)`;
          }
        }
        if (row.daily || row.inspection) {
          const candidate = scheduled > now ? scheduled : scheduled + day;
          next = next === null ? candidate - now : Math.min(next, candidate - now);
        }
      }
      return next;
    },
    sql.withTransaction,
    Effect.mapError(unavailable),
  );
  return { snapshot, edit, tick };
});
