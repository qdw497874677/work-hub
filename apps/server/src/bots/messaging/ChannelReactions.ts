import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { unavailable } from "./ChannelErrors.ts";
import type { makeChannelSetup } from "./ChannelSetup.ts";

type Reaction = {
  inbox_id: string;
  reaction_id: string | null;
  attempts: number;
  retry_at: number;
  event_id: string;
  channel_id: string;
  revision: number;
  chat_id: string;
  sender_id: string;
  expires_at: number;
  state: string;
  stopped: number;
  claimed: number;
  enabled: number;
};

export const makeChannelReactions = Effect.fn("ChannelReactions.make")(function* (
  setup: Pick<Effect.Success<ReturnType<typeof makeChannelSetup>>, "react" | "status">,
) {
  const sql = yield* SqlClient.SqlClient;
  const gates = new Map<string, ReturnType<typeof Semaphore.makeUnsafe>>();
  const gate = (id: string) => {
    const existing = gates.get(id);
    if (existing) return existing;
    const created = Semaphore.makeUnsafe(1);
    gates.set(id, created);
    return created;
  };
  const authorized = Effect.fn("ChannelReactions.authorized")(function* (
    row: Reaction,
    change: "Typing" | "CrossMark" | "remove",
  ) {
    const now = yield* Clock.currentTimeMillis;
    const [target] = yield* sql`SELECT 1 FROM bot_im_reactions r
      JOIN bot_im_inbox i ON i.id=r.reservation_id
      JOIN bot_im_inbox e ON e.id=r.inbox_id AND e.channel_id=i.channel_id AND e.revision=i.revision
      JOIN bot_im_channels c ON c.id=i.channel_id AND c.revision=i.revision
      WHERE r.inbox_id=${row.inbox_id} AND r.reaction_id IS ${row.reaction_id}
        AND c.id=${row.channel_id} AND c.revision=${row.revision}
        AND c.enabled=1 AND c.removed=0 AND c.platform='feishu'
        AND e.event_id=${row.event_id} AND e.app_id=c.app_id AND e.chat_id=i.chat_id AND e.sender_id=i.sender_id
        AND i.route_id IS NULL AND i.assistant_id IS NULL AND i.sender_id=c.sender_id AND i.chat_id=c.chat_id
        AND c.chat_id=${row.chat_id} AND c.sender_id=${row.sender_id}
        AND (${change}='remove' OR (c.human=0 AND c.owner_agent=1 AND c.verified_at>0
          AND i.stopped=0 AND (i.claimed=1 OR i.expires_at>${now}) AND i.received_at>=c.owner_after
          AND ((${change}='Typing' AND i.state IN ('received','running'))
            OR (${change}='CrossMark' AND i.state='failed'))))`;
    return !!target;
  }, Effect.mapError(unavailable));

  const update = Effect.fn("ChannelReactions.update")(function* (row: Reaction, now: number) {
    const forget = sql`DELETE FROM bot_im_reactions WHERE inbox_id=${row.inbox_id}`;
    const active = !row.stopped && (row.claimed === 1 || row.expires_at > now);
    const typing = active && (row.state === "received" || row.state === "running");
    const failed = active && row.state === "failed";
    if (!row.enabled || (!row.reaction_id && !typing && !failed)) {
      yield* forget;
      return;
    }
    // Never replay a create with an unknown outcome. Only deletion of a known handle is retryable.
    if (!row.reaction_id && row.attempts) {
      yield* forget;
      return;
    }
    if (setup.status(row.channel_id) === "connecting" && row.expires_at + 60_000 > now) {
      yield* sql`UPDATE bot_im_reactions SET retry_at=${now + 2000} WHERE inbox_id=${row.inbox_id}`;
      return;
    }
    const claimed = yield* sql`UPDATE bot_im_reactions SET attempts=attempts+1
      WHERE inbox_id=${row.inbox_id} AND attempts=${row.attempts} AND reaction_id IS ${row.reaction_id}
      RETURNING inbox_id`;
    if (!claimed.length) return;
    if (row.reaction_id) {
      const removed = yield* setup
        .react(row, { remove: row.reaction_id }, authorized(row, "remove"))
        .pipe(Effect.result);
      if (removed._tag === "Failure") {
        if (row.attempts < 2) {
          yield* sql`UPDATE bot_im_reactions SET retry_at=${now + 10_000} WHERE inbox_id=${row.inbox_id}`;
        } else yield* forget;
        return;
      }
    }
    if (typing) {
      const result = yield* setup
        .react(row, { emoji: "Typing" }, authorized(row, "Typing"))
        .pipe(Effect.result);
      if (result._tag === "Success" && result.success) {
        yield* sql`UPDATE bot_im_reactions SET reaction_id=${result.success},attempts=0,retry_at=0
          WHERE inbox_id=${row.inbox_id}`;
        return;
      }
    } else if (failed) {
      yield* setup
        .react(row, { emoji: "CrossMark" }, authorized(row, "CrossMark"))
        .pipe(Effect.ignore);
    }
    yield* forget;
  });

  const tick = Effect.fn("ChannelReactions.tick")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const rows =
      yield* sql<Reaction>`SELECT r.*,e.event_id,e.channel_id,e.revision,e.chat_id,e.sender_id,
        i.expires_at,i.state,i.stopped,i.claimed,(c.enabled AND NOT c.removed AND c.revision=e.revision) AS enabled
      FROM bot_im_reactions r JOIN bot_im_inbox e ON e.id=r.inbox_id
      JOIN bot_im_inbox i ON i.id=r.reservation_id JOIN bot_im_channels c ON c.id=e.channel_id
      WHERE r.reaction_id IS NULL OR i.stopped=1 OR (i.claimed=0 AND i.expires_at<=${now}) OR i.state NOT IN ('received','running')
      ORDER BY r.retry_at,r.rowid LIMIT 4`;
    const due = rows.filter((row) => row.retry_at <= now);
    if (!due.length) return rows[0] ? rows[0].retry_at - now : null;
    yield* Effect.forEach(due, (row) => gate(row.channel_id).withPermit(update(row, now)), {
      concurrency: 4,
      discard: true,
    });
    return 0;
  }, Effect.mapError(unavailable));
  const cleanup = Effect.fn("ChannelReactions.cleanup")(function* (
    channelId: string,
    revision: number,
  ) {
    yield* gate(channelId)
      .withPermit(
        Effect.gen(function* () {
          const rows =
            yield* sql<Reaction>`SELECT r.*,e.event_id,e.channel_id,e.revision,e.chat_id,e.sender_id,
        i.expires_at,i.state,i.stopped,i.claimed,(c.enabled AND NOT c.removed AND c.revision=e.revision) AS enabled
        FROM bot_im_reactions r JOIN bot_im_inbox e ON e.id=r.inbox_id
        JOIN bot_im_inbox i ON i.id=r.reservation_id JOIN bot_im_channels c ON c.id=e.channel_id
        WHERE e.channel_id=${channelId} AND e.revision=${revision} AND r.reaction_id IS NOT NULL`;
          for (const row of rows) {
            yield* setup
              .react(row, { remove: row.reaction_id! }, authorized(row, "remove"))
              .pipe(Effect.ignore);
          }
        }),
      )
      .pipe(Effect.timeout("3 seconds"), Effect.ignore);
  });
  return Object.assign(tick, { cleanup });
});
