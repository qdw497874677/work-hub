import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import migration from "../../persistence/Migrations/161_BotMessaging.ts";
import access from "../../persistence/Migrations/162_BotMessagingAccess.ts";
import owner from "../../persistence/Migrations/163_BotMessagingOwner.ts";
import agent from "../../persistence/Migrations/164_BotMessagingAgent.ts";
import reactions from "../../persistence/Migrations/165_BotMessagingReactions.ts";
import localTurns from "../../persistence/Migrations/166_BotMessagingLocalTurns.ts";
import localStop from "../../persistence/Migrations/167_BotMessagingLocalStop.ts";
import home from "../../persistence/Migrations/168_BotMessagingHome.ts";
import model from "../../persistence/Migrations/169_BotMessagingModel.ts";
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
    yield* agent;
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
      yield* agent;
      yield* model;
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
      yield* sql`UPDATE bot_im_channels SET model_json='{"model":"new"}' WHERE id='channel'`;
      const [changed] = yield* sql<{
        model_after: number;
      }>`SELECT model_after FROM bot_im_channels`;
      const post = (messageId: string, text: string, sentAt: number) =>
        inbox.receive("channel", 3, {
          messageId,
          text,
          sentAt,
          tenantId: "tenant",
          senderId: "owner",
          chatId: "dm",
        });
      yield* post("old-model-text", "old text", changed!.model_after);
      expect(
        yield* sql`SELECT state,text FROM bot_im_inbox WHERE event_id='old-model-text'`,
      ).toEqual([{ state: "completed", text: "" }]);
      yield* post("old-model-command", "/help", changed!.model_after);
      expect(
        yield* sql`SELECT o.text FROM bot_im_outbox o JOIN bot_im_inbox i ON i.id=o.inbox_id WHERE i.event_id='old-model-command'`,
      ).toEqual([{ text: expect.stringContaining("/status") }]);
      yield* sql`UPDATE bot_im_channels SET media=1 WHERE id='channel'`;
      yield* inbox.receive("channel", 3, {
        messageId: "old-model-media",
        text: "",
        sentAt: changed!.model_after,
        tenantId: "tenant",
        senderId: "owner",
        chatId: "dm",
        media: { kind: "file", key: "file-key", name: "test.txt" },
      });
      expect(yield* sql`SELECT state FROM bot_im_inbox WHERE event_id='old-model-media'`).toEqual([
        { state: "received" },
      ]);
      yield* post("new-model-text", "new text", changed!.model_after + 1);
      expect(
        yield* sql`SELECT state,text FROM bot_im_inbox WHERE event_id='new-model-text'`,
      ).toEqual([{ state: "received", text: "new text" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.live(
  "routes only the verified default owner to the Bot agent and preserves started results after admission expiry",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, paused INTEGER, handle TEXT, model_selection_json TEXT, home_thread_id TEXT)`;
      yield* sql`CREATE TABLE bot_chats(thread_id TEXT,bot_id TEXT,kind TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT)`;
      yield* migration;
      yield* access;
      yield* owner;
      yield* agent;
      yield* reactions;
      yield* localTurns;
      yield* localStop;
      yield* home;
      yield* sql`CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, status TEXT, payload_json TEXT, run_id TEXT)`;
      yield* sql`INSERT INTO bot_profiles VALUES ('bot',NULL,NULL,0,'first','{"instanceId":"first-provider","model":"first-model","options":{"secret":"hidden"}}','bot-chat-first')`;
      yield* sql`INSERT INTO bot_chats VALUES ('bot-chat-first','bot','home'),('bot-chat-second','bot','home')`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('bot-chat-first','project',NULL,NULL,'{}'),('bot-chat-second','project',NULL,NULL,'{}')`;
      yield* sql`INSERT INTO bot_im_channels (id,bot_id,platform,app_id,tenant_id,sender_id,chat_id,verified_at,owner_agent,media)
      VALUES ('channel','bot','feishu','app','tenant','owner','dm',1,1,1)`;
      yield* sql`INSERT INTO bot_im_access (id,channel_id,parent_revision,tenant_id,kind,chat_id,sender_id,state,duration,daily_limit)
      VALUES ('guest','channel',1,'tenant','dm','guest-dm','guest','allowed','always',10)`;
      const inbox = yield* makeChannelInbox;
      const sentAt = yield* Clock.currentTimeMillis;
      yield* sql`ALTER TABLE bot_im_channels ADD COLUMN model_after INTEGER NOT NULL DEFAULT 0`;
      yield* sql`UPDATE bot_im_channels SET model_after=${sentAt + 1000}`;
      const receive = (messageId: string, text: string, guest = false) =>
        inbox.receive("channel", 1, {
          messageId,
          text,
          sentAt,
          tenantId: "tenant",
          senderId: guest ? "guest" : "owner",
          chatId: guest ? "guest-dm" : "dm",
        });
      yield* receive("guest", "guest message", true);
      yield* receive("owner", "owner message");
      expect(yield* sql`SELECT event_id,text FROM bot_im_inbox WHERE state='received'`).toEqual([
        { event_id: "owner", text: "owner message" },
      ]);
      yield* sql`UPDATE bot_im_channels SET model_after=0`;
      const [running] =
        yield* sql<Reservation>`UPDATE bot_im_inbox SET state='running' WHERE event_id='owner' RETURNING *`;
      yield* inbox.finish(running!, "completed", "answer");
      expect(running!.thread_id).toBe("bot-chat-first");
      yield* receive("revise", `/revise ${running!.id.slice(0, 8)} change`);
      yield* receive("approve", "/approve anything");
      expect(
        yield* sql`SELECT event_id FROM bot_im_inbox WHERE state='received' OR review IS NOT NULL`,
      ).toEqual([]);
      yield* receive("model1", "/model");
      yield* sql`UPDATE bot_profiles SET model_selection_json='{"instanceId":"next-provider","model":"next-model","options":{"secret":"hidden"}}'`;
      yield* receive("model2", "/model");
      expect(
        yield* sql`SELECT i.event_id FROM bot_im_reactions r
        JOIN bot_im_inbox i ON i.id=r.inbox_id`,
      ).toEqual([{ event_id: "owner" }]);
      const replies = yield* sql<{ text: string }>`SELECT text FROM bot_im_outbox ORDER BY rowid`;
      expect(replies.map((row) => row.text)).toContain(
        "Bot Agent 模型：first-provider / first-model",
      );
      expect(replies.map((row) => row.text)).toContain(
        "Bot Agent 模型：next-provider / next-model",
      );
      expect(replies.every((row) => !row.text.includes("hidden"))).toBe(true);
      yield* inbox.receive("channel", 1, {
        messageId: "media",
        text: "",
        sentAt,
        tenantId: "tenant",
        senderId: "owner",
        chatId: "dm",
        media: { kind: "file", key: "file-key", name: "test.txt" },
      });
      expect(
        yield* sql`SELECT event_id FROM bot_im_inbox WHERE event_id='media' AND state='received'`,
      ).toEqual([]);
      yield* receive("stop-target", "please stop");
      const [stopping] =
        yield* sql<Reservation>`UPDATE bot_im_inbox SET state='running' WHERE event_id='stop-target' RETURNING *`;
      expect(stopping!.thread_id).toBe(running!.thread_id);
      yield* receive("stop", "/stop");
      yield* inbox.finish(stopping!, "completed", "cancelled answer");
      expect(yield* sql`SELECT text FROM bot_im_outbox WHERE text='cancelled answer'`).toEqual([]);
      yield* receive("late", "late message");
      const [late] =
        yield* sql<Reservation>`UPDATE bot_im_inbox SET state='running',claimed=1,expires_at=${sentAt - 1} WHERE event_id='late' RETURNING *`;
      expect(late!.thread_id).toBe(stopping!.thread_id);
      yield* inbox.finish({ ...late!, claimed: 0 }, "failed", null, true);
      expect(yield* sql`SELECT state FROM bot_im_inbox WHERE event_id='late'`).toEqual([
        { state: "running" },
      ]);
      yield* inbox.finish(late!, "completed", "stale answer");
      expect(yield* sql`SELECT state,result FROM bot_im_inbox WHERE event_id='late'`).toEqual([
        { state: "completed", result: "stale answer" },
      ]);
      expect(yield* sql`SELECT text FROM bot_im_outbox WHERE text='stale answer'`).toEqual([
        { text: "stale answer" },
      ]);
      yield* receive("failure", "failure message");
      const [failure] =
        yield* sql<Reservation>`UPDATE bot_im_inbox SET state='running' WHERE event_id='failure' RETURNING *`;
      expect(failure!.thread_id).toBe(late!.thread_id);
      yield* receive("queued", "queued message");
      yield* inbox.finish(failure!, "failed", null);
      const [queued] = yield* sql<
        Reservation & { state: string }
      >`SELECT * FROM bot_im_inbox WHERE event_id='queued'`;
      expect(queued!.state).toBe("received");
      expect(queued!.thread_id).toBe(failure!.thread_id);
      expect(yield* sql`SELECT thread_id FROM bot_im_channels`).toEqual([
        { thread_id: queued!.thread_id },
      ]);
      yield* sql`UPDATE bot_im_inbox SET state='running' WHERE id=${queued!.id}`;
      yield* inbox.finish(queued!, "completed", "successful answer");
      yield* receive("continued", "continue message");
      const [continued] =
        yield* sql<Reservation>`UPDATE bot_im_inbox SET state='running' WHERE event_id='continued' RETURNING *`;
      expect(continued!.thread_id).toBe(queued!.thread_id);
      yield* inbox.finish(continued!, "completed", "");
      yield* receive("after-unsafe", "fresh message");
      const [fresh] =
        yield* sql<Reservation>`UPDATE bot_im_inbox SET state='running' WHERE event_id='after-unsafe' RETURNING *`;
      expect(fresh!.thread_id).toBe(continued!.thread_id);
      yield* receive("queued-cancel", "queued cancellation");
      yield* receive("stop-both", "/stop");
      yield* inbox.finish(fresh!, "failed", null);
      expect(
        yield* sql`SELECT state,stopped,thread_id FROM bot_im_inbox WHERE event_id='queued-cancel'`,
      ).toEqual([{ state: "stopped", stopped: 1, thread_id: fresh!.thread_id }]);
      yield* receive("new-command", "/new");
      expect(yield* sql`SELECT thread_id FROM bot_im_channels`).toEqual([
        { thread_id: "bot-chat-first" },
      ]);
      expect(yield* sql`SELECT text FROM bot_im_outbox ORDER BY rowid DESC LIMIT 1`).toEqual([
        { text: expect.stringContaining("请在 Work Hub 重开主会话") },
      ]);
      yield* receive("old-generation", "old");
      yield* sql`UPDATE bot_profiles SET home_thread_id='bot-chat-second' WHERE id='bot'`;
      yield* receive("new-thread", "new message");
      expect(
        yield* sql`SELECT thread_id,state FROM bot_im_inbox WHERE event_id='old-generation'`,
      ).toEqual([{ thread_id: "bot-chat-first", state: "expired" }]);
      expect(yield* sql`SELECT state FROM bot_im_outbox WHERE inbox_id=${running!.id}`).toEqual([
        { state: "expired" },
      ]);
      const [newThread] =
        yield* sql<Reservation>`UPDATE bot_im_inbox SET state='running' WHERE event_id='new-thread' RETURNING *`;
      expect(newThread).toMatchObject({ thread_id: "bot-chat-second", text: "new message" });
      yield* sql`UPDATE bot_im_channels SET owner_agent=0 WHERE id='channel'`;
      yield* inbox.finish(newThread!, "failed", null);
      expect(yield* sql`SELECT thread_id FROM bot_im_channels`).toEqual([
        { thread_id: newThread!.thread_id },
      ]);
      yield* sql`UPDATE bot_im_inbox SET state='running' WHERE id=${newThread!.id}`;
      yield* sql`UPDATE bot_im_channels SET owner_agent=1,enabled=0,revision=2 WHERE id='channel'`;
      yield* sql`UPDATE bot_im_channels SET enabled=1,revision=3 WHERE id='channel'`;
      yield* inbox.receive("channel", 3, {
        messageId: "re-enabled-queued",
        text: "queued after re-enable",
        sentAt: (yield* Clock.currentTimeMillis) + 1,
        tenantId: "tenant",
        senderId: "owner",
        chatId: "dm",
      });
      const [before] =
        yield* sql<Reservation>`SELECT * FROM bot_im_inbox WHERE event_id='re-enabled-queued'`;
      expect(before!.thread_id).toBe(newThread!.thread_id);
      yield* inbox.finish(newThread!, "stopped", null);
      const [after] = yield* sql<
        Reservation & { state: string }
      >`SELECT * FROM bot_im_inbox WHERE event_id='re-enabled-queued'`;
      expect(after!.state).toBe("received");
      expect(after!.thread_id).toBe(newThread!.thread_id);
      expect(yield* sql`SELECT thread_id FROM bot_im_channels`).toEqual([
        { thread_id: after!.thread_id },
      ]);
      yield* sql`UPDATE bot_im_inbox SET state='running' WHERE id=${after!.id}`;
      yield* sql`UPDATE bot_im_channels SET thread_id='bot-im:different' WHERE id='channel'`;
      yield* inbox.finish(after!, "failed", null);
      expect(yield* sql`SELECT thread_id FROM bot_im_channels`).toEqual([
        { thread_id: "bot-im:different" },
      ]);
      yield* inbox.receive("channel", 3, {
        messageId: "disabled-run",
        text: "interrupted while disabled",
        sentAt: (yield* Clock.currentTimeMillis) + 1,
        tenantId: "tenant",
        senderId: "owner",
        chatId: "dm",
      });
      const [disabledRun] =
        yield* sql<Reservation>`UPDATE bot_im_inbox SET state='running' WHERE event_id='disabled-run' RETURNING *`;
      yield* sql`UPDATE bot_im_channels SET enabled=0,revision=4 WHERE id='channel'`;
      yield* inbox.finish(disabledRun!, "stopped", null);
      const [disabledChannel] = yield* sql<{
        thread_id: string;
      }>`SELECT thread_id FROM bot_im_channels`;
      expect(disabledChannel!.thread_id).toBe(disabledRun!.thread_id);
      yield* sql`UPDATE bot_im_channels SET enabled=1,revision=5 WHERE id='channel'`;
      yield* inbox.receive("channel", 5, {
        messageId: "after-disabled",
        text: "continue after re-enable",
        sentAt: (yield* Clock.currentTimeMillis) + 1,
        tenantId: "tenant",
        senderId: "owner",
        chatId: "dm",
      });
      expect(
        yield* sql`SELECT thread_id FROM bot_im_inbox WHERE event_id='after-disabled'`,
      ).toEqual([{ thread_id: disabledChannel!.thread_id }]);
      yield* sql`UPDATE bot_im_channels SET model_json='{}'`;
      yield* sql`UPDATE bot_im_access SET state='allowed',duration='always' WHERE kind='dm' AND sender_id='guest' AND parent_revision=5`;
      yield* sql`INSERT INTO bot_im_access (id,channel_id,parent_revision,tenant_id,kind,chat_id,sender_id,state,duration,daily_limit) VALUES
        ('group','channel',5,'tenant','group','group',NULL,'allowed','always',10),
        ('member','channel',5,'tenant','member','group','owner','allowed','always',10)`;
      for (const group of [false, true]) {
        yield* inbox.receive("channel", 5, {
          messageId: group ? "owner-in-group" : "member-dm",
          text: "separate",
          sentAt: (yield* Clock.currentTimeMillis) + 10,
          tenantId: "tenant",
          senderId: group ? "owner" : "guest",
          chatId: group ? "group" : "guest-dm",
          group,
        });
      }
      const isolated = yield* sql<{
        thread_id: string;
      }>`SELECT thread_id FROM bot_im_inbox WHERE event_id IN ('owner-in-group','member-dm') AND state='received'`;
      expect(new Set(isolated.map((row) => row.thread_id)).size).toBe(2);
      expect(isolated.every((row) => row.thread_id.startsWith("bot-im:"))).toBe(true);
      expect(yield* sql`SELECT thread_id FROM bot_im_channels`).toEqual([
        { thread_id: "bot-chat-second" },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
