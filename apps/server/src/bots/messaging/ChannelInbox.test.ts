import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import migration from "../../persistence/Migrations/161_BotMessaging.ts";
import access from "../../persistence/Migrations/162_BotMessagingAccess.ts";
import owner from "../../persistence/Migrations/163_BotMessagingOwner.ts";
import { makeChannelDelivery } from "./ChannelDelivery.ts";
import { makeChannelInbox, type Reservation, unavailable } from "./ChannelInbox.ts";
import { makeChannelOwner } from "./ChannelOwner.ts";

it.live("keeps takeover notes private and fences replies across a return to automatic mode", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, paused INTEGER, handle TEXT)`;
    yield* migration;
    yield* access;
    yield* owner;
    yield* sql`INSERT INTO bot_profiles VALUES ('bot',NULL,NULL,0,'first')`;
    yield* sql`INSERT INTO bot_im_channels
      (id,bot_id,platform,app_id,tenant_id,sender_id,chat_id,verified_at)
      VALUES ('channel','bot','feishu','app','tenant','owner','dm',1)`;
    const inbox = yield* makeChannelInbox;
    const { command } = yield* makeChannelOwner;
    const target = { channelId: "channel", revision: 1 };
    yield* command({ ...target, action: "takeover", ownerRevision: 0, enabled: true });
    const sentAt = (yield* Clock.currentTimeMillis) + 1;
    const message = {
      tenantId: "tenant",
      senderId: "owner",
      chatId: "dm",
      sentAt,
      text: "/devices",
      messageId: "incoming",
    };
    yield* inbox.receive("channel", 1, message);
    yield* inbox.receive("channel", 1, message);
    yield* command({
      ...target,
      action: "write",
      kind: "note",
      text: "internal",
      commandId: "note",
      ownerRevision: 1,
    });
    const reply = {
      ...target,
      action: "write",
      kind: "reply",
      text: "external",
      commandId: "reply",
      ownerRevision: 2,
    } as const;
    yield* command(reply);
    yield* command(reply);
    expect((yield* Effect.result(command({ ...reply, text: "different" })))._tag).toBe("Failure");
    expect(yield* sql`SELECT device_request FROM bot_im_channels`).toEqual([
      { device_request: null },
    ]);
    expect(yield* sql`SELECT kind FROM bot_im_entries ORDER BY rowid`).toEqual([
      { kind: "received" },
      { kind: "note" },
      { kind: "reply" },
    ]);
    expect(yield* sql`SELECT chat_id,text FROM bot_im_outbox`).toEqual([
      { chat_id: "dm", text: "external" },
    ]);
    yield* command({ ...target, action: "takeover", ownerRevision: 3, enabled: false });
    expect(yield* sql`SELECT state,text FROM bot_im_outbox`).toEqual([
      { state: "expired", text: "" },
    ]);
    expect(
      (yield* Effect.result(command({ ...reply, commandId: "late", ownerRevision: 4 })))._tag,
    ).toBe("Failure");
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.live(
  "keeps execution and delivery distinct across duplicates, lost replies and revocation",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, paused INTEGER, handle TEXT)`;
      yield* migration;
      yield* access;
      yield* owner;
      yield* sql`INSERT INTO bot_profiles VALUES ('bot', NULL, NULL, 0, 'first')`;
      yield* sql`INSERT INTO bot_im_channels
      (id,bot_id,platform,app_id,tenant_id,sender_id,chat_id,verified_at,model_json)
      VALUES ('channel','bot','feishu','app','tenant','owner','dm',1,'{}')`;
      const inbox = yield* makeChannelInbox;
      const sentAt = yield* Clock.currentTimeMillis;
      const receive = (messageId: string, text: string, revision = 1) =>
        inbox.receive("channel", revision, {
          messageId,
          text,
          sentAt,
          tenantId: "tenant",
          senderId: "owner",
          chatId: "dm",
        });
      yield* receive("a", "first");
      yield* receive("b", "second");
      yield* receive("a", "duplicate");
      const reservations =
        yield* sql<Reservation>`UPDATE bot_im_inbox SET state = 'running' WHERE state = 'received' RETURNING *`;
      expect(reservations.map((row) => row.text)).toEqual(["first\nsecond"]);
      yield* inbox.finish(reservations[0]!, "completed", "result");
      yield* inbox.finish(reservations[0]!, "completed", "duplicate");
      const attempts: string[] = [];
      const delivery = yield* makeChannelDelivery(
        {
          status: () => "online",
          send: (_channel, _revision, chat, text, id) => {
            expect([chat, text]).toEqual(["dm", "result"]);
            attempts.push(id);
            return Effect.fail(unavailable());
          },
        },
        Effect.void,
      );
      yield* delivery.deliver();
      yield* delivery.resume;
      expect(yield* delivery.deliver()).toBeNull();
      const retry = {
        action: "resend",
        channelId: "channel",
        revision: 1,
        deliveryId: attempts[0]!,
      } as const;
      yield* delivery.resend(retry);
      yield* delivery.deliver();
      expect(attempts).toEqual([retry.deliveryId, retry.deliveryId]);
      const key = reservations[0]!.id.slice(0, 8);
      yield* receive("revise", `/revise ${key} change tone`);
      const [proposal] = yield* sql<{
        id: string;
      }>`SELECT id FROM bot_im_inbox WHERE review='pending'`;
      const approve = `/approve ${proposal!.id.slice(0, 8)}`;
      yield* receive("approve", approve);
      yield* receive("again", approve);
      expect(yield* sql`SELECT text FROM bot_im_inbox WHERE state='received'`).toEqual([
        { text: "change tone" },
      ]);
      yield* receive("c", "queued");
      yield* sql`UPDATE bot_im_channels SET revision = 2, enabled = 0`;
      yield* sql`UPDATE bot_im_channels SET revision = 3, enabled = 1`;
      expect((yield* Effect.result(delivery.resend(retry)))._tag).toBe("Failure");
      yield* receive("d", "stale socket");
      yield* inbox.receive("channel", 3, {
        messageId: "e",
        text: "delayed",
        sentAt: sentAt - 1,
        tenantId: "tenant",
        senderId: "owner",
        chatId: "dm",
      });
      expect(
        yield* sql`SELECT event_id FROM bot_im_inbox WHERE state IN ('received','running')`,
      ).toEqual([]);
      expect(yield* sql`SELECT DISTINCT state FROM bot_im_outbox`).toEqual([{ state: "expired" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
