import type { BotMessagingInput } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { deliveryWindow, stale, unavailable } from "./ChannelInbox.ts";
import type { makeChannelSetup } from "./ChannelSetup.ts";

export const makeChannelDelivery = Effect.fn("ChannelDelivery.make")(function* (
  setup: Pick<Effect.Success<ReturnType<typeof makeChannelSetup>>, "send" | "status">,
  notify: Effect.Effect<void>,
) {
  const sql = yield* SqlClient.SqlClient;
  const resume = sql`UPDATE bot_im_outbox SET state = 'uncertain' WHERE state = 'sending'`;
  const resend = Effect.fn("ChannelDelivery.resend")(function* (
    input: Extract<BotMessagingInput, { action: "resend" }>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const changed = yield* sql`UPDATE bot_im_outbox SET state = 'received'
      WHERE id = ${input.deliveryId} AND channel_id = ${input.channelId} AND revision = ${input.revision}
        AND state IN ('failed','uncertain') AND created_at > ${now - deliveryWindow}
        AND EXISTS (SELECT 1 FROM bot_im_channels c WHERE c.id = ${input.channelId}
          AND (state='failed' OR c.platform='feishu')
          AND c.enabled = 1 AND c.removed = 0 AND c.revision = ${input.revision})
        AND EXISTS (SELECT 1 FROM bot_im_sendable d WHERE d.id=bot_im_outbox.id) RETURNING id`;
    if (!changed.length) return yield* stale;
  });
  const deliver = Effect.fn("ChannelDelivery.deliver")(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* sql`UPDATE bot_im_outbox SET state = 'expired', text = ''
      WHERE state IN ('received','failed','uncertain') AND created_at <= ${now - deliveryWindow}`;
    const candidates = yield* sql<{
      id: string;
      channel_id: string;
      created_at: number;
    }>`SELECT o.id,o.channel_id,o.created_at
      FROM bot_im_outbox o JOIN bot_im_sendable d ON d.id=o.id
      WHERE o.state='received' AND o.rowid=(SELECT oldest.rowid FROM bot_im_outbox oldest
        JOIN bot_im_sendable sendable ON sendable.id=oldest.id
        WHERE oldest.channel_id=o.channel_id AND oldest.state='received'
        ORDER BY oldest.created_at,oldest.rowid LIMIT 1)
      ORDER BY o.created_at,o.rowid`;
    const candidate = candidates.find((row) => setup.status(row.channel_id) === "online");
    if (!candidate)
      return candidates[0] ? Math.max(1, candidates[0].created_at + deliveryWindow - now) : null;
    const [row] = yield* sql<{
      id: string;
      channel_id: string;
      revision: number;
      chat_id: string;
      text: string;
      attempts: number;
      route_id: string | null;
    }>`UPDATE bot_im_outbox SET state = 'sending', attempts = attempts + 1
      WHERE id=${candidate.id} AND state='received'
        AND EXISTS (SELECT 1 FROM bot_im_sendable d WHERE d.id=bot_im_outbox.id)
      RETURNING *`;
    if (!row) return 0;
    if (setup.status(row.channel_id) !== "online") {
      yield* sql`UPDATE bot_im_outbox SET state='received', attempts=attempts-1
        WHERE id=${row.id} AND state='sending'`;
      return 0;
    }
    // A response can go missing after a successful write. Keep the destination, body and UUID fixed.
    const state = yield* setup
      .send(row.channel_id, row.revision, row.chat_id, row.text, row.id, row.route_id)
      .pipe(Effect.match({ onSuccess: () => "sent", onFailure: () => "uncertain" }));
    yield* sql`UPDATE bot_im_outbox SET state = ${state}, text = CASE WHEN ${state} = 'sent' THEN '' ELSE text END
      WHERE id = ${row.id} AND state = 'sending'`;
    yield* notify;
    return 0;
  }, Effect.mapError(unavailable));
  return { deliver, resend, resume };
});
