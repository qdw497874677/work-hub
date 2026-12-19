import { expect, it } from "@effect/vitest";
import { BotId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import messaging from "../../persistence/Migrations/161_BotMessaging.ts";
import access from "../../persistence/Migrations/162_BotMessagingAccess.ts";
import assistantsMigration from "../../persistence/Migrations/BotMessagingAssistants.ts";
import { makeChannelAssistants } from "./ChannelAssistants.ts";
import type { ChannelRow } from "./ChannelInbox.ts";

const fixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, handle TEXT, deleted_at TEXT, archived_at TEXT, paused INTEGER)`;
  yield* messaging;
  yield* access;
  yield* sql`ALTER TABLE bot_im_channels ADD COLUMN owner_revision INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE bot_im_channels ADD COLUMN human INTEGER NOT NULL DEFAULT 0`;
  yield* assistantsMigration;
  yield* sql`INSERT INTO bot_profiles VALUES ('primary','primary',NULL,NULL,0),('helper','helper',NULL,NULL,0),('paused','paused',NULL,NULL,1)`;
  yield* sql`INSERT INTO bot_im_channels (id,bot_id,platform,app_id,tenant_id,sender_id,chat_id,verified_at) VALUES ('channel','primary','feishu','app','tenant','owner','dm',1)`;
  const [channel] = yield* sql<ChannelRow>`SELECT * FROM bot_im_channels`;
  if (!channel) throw new Error("missing channel");
  return { sql, channel, service: yield* makeChannelAssistants };
});
const layer = NodeSqliteClient.layer({ filename: ":memory:" });

it.live("fences out-of-order messages and switches when platform time is ahead", () =>
  Effect.gen(function* () {
    const { sql, channel, service } = yield* fixture;
    yield* sql`INSERT INTO bot_profiles VALUES ('other','other',NULL,NULL,0)`;
    for (const botId of ["helper", "other"]) {
      yield* service.edit({
        action: "assistant",
        channelId: channel.id,
        revision: 1,
        ownerRevision: 0,
        botId: BotId.make(botId),
        role: "Public assistant",
      });
    }
    const now = yield* Clock.currentTimeMillis;
    const send = (text: string, sentAt: number, receivedAt: number) =>
      service.resolve(channel, "event", text, sentAt, receivedAt).pipe(sql.withTransaction);

    yield* send("/switch helper", now + 1000, now);
    expect((yield* service.snapshot(channel.id)).selected).toBe("helper");
    yield* send("/switch other", now + 6000, now);
    expect((yield* service.snapshot(channel.id)).selected).toBe("other");
    expect(yield* send("earlier message", now + 5000, now + 1000)).toHaveProperty("reply");
    expect(yield* send("same timestamp", now + 6000, now + 1000)).toHaveProperty("reply");
    expect(yield* send("/switch helper", now + 5000, now + 1000)).toHaveProperty("reply");
    expect(yield* send("/switch helper", now + 6000, now + 1000)).toHaveProperty("reply");
    expect((yield* service.snapshot(channel.id)).selected).toBe("other");
    expect(yield* send("later message", now + 7000, now + 1000)).toMatchObject({
      text: "later message",
      assistant: { id: expect.any(String) },
    });

    yield* send("/back", now + 10000, now + 2000);
    expect((yield* service.snapshot(channel.id)).selected).toBeNull();
    expect(yield* send("earlier message", now + 9000, now + 3000)).toHaveProperty("reply");
    expect(yield* send("same timestamp", now + 10000, now + 3000)).toHaveProperty("reply");
    expect(yield* send("/switch helper", now + 9000, now + 3000)).toHaveProperty("reply");
    expect((yield* service.snapshot(channel.id)).selected).toBeNull();
    expect(yield* send("later message", now + 11000, now + 3000)).toEqual({
      text: "later message",
      assistant: null,
    });
    yield* send("/switch helper", now + 12000, now + 13000);
    expect(yield* send("same server time", now + 13000, now + 13000)).toHaveProperty("reply");
    expect((yield* service.snapshot(channel.id)).selected).toBe("helper");
  }).pipe(Effect.provide(layer)),
);

it.live("fences delayed commands, revoked grants and deliveries without falling back", () =>
  Effect.gen(function* () {
    const { sql, channel, service } = yield* fixture;
    const now = yield* Clock.currentTimeMillis;
    const edit = (role: string | null) =>
      service
        .edit({
          action: "assistant",
          channelId: channel.id,
          revision: 1,
          ownerRevision: 0,
          botId: BotId.make("helper"),
          role,
        })
        .pipe(sql.withTransaction);
    yield* edit("Public research assistant");
    const send = (text: string, sentAt: number) =>
      service.resolve(channel, "event", text, sentAt, sentAt).pipe(sql.withTransaction);
    expect(yield* send("/switch @helper", now - 1)).toHaveProperty("reply");
    expect(yield* send("@helper hello", now - 1)).toHaveProperty("reply");
    expect(yield* send("/draft stale Stale Old proposal", now - 1)).toHaveProperty("reply");
    expect((yield* service.snapshot(channel.id)).draft).toBeNull();
    expect((yield* service.snapshot(channel.id)).selected).toBeNull();
    expect(yield* send("/switch @helper", now + 1000)).toHaveProperty("reply");
    expect((yield* service.snapshot(channel.id)).selected).toBe("helper");
    expect(yield* send("/back", now - 1)).toHaveProperty("reply");
    expect((yield* service.snapshot(channel.id)).selected).toBe("helper");
    const resolved = yield* send("hello", now + 2000);
    if (!("assistant" in resolved) || !resolved.assistant) throw new Error("missing assistant");
    const grant = resolved.assistant.id;
    yield* service.setThread(grant, ThreadId.make("assistant-thread"));
    expect((yield* service.snapshot(channel.id)).assistants[0]?.threadId).toBe("assistant-thread");
    yield* sql`INSERT INTO bot_im_inbox (id,channel_id,revision,platform,app_id,event_id,chat_id,sender_id,received_at,expires_at,state,text,assistant_id) VALUES ('in','channel',1,'feishu','app','event','dm','owner',1,9999999999999,'running','private',${grant})`;
    yield* sql`INSERT INTO bot_im_outbox (id,channel_id,revision,inbox_id,chat_id,text,created_at,state) VALUES ('out','channel',1,'in','dm','private',1,'sending')`;
    yield* edit(null);
    expect(yield* sql`SELECT stopped FROM bot_im_inbox WHERE id='in'`).toEqual([{ stopped: 1 }]);
    expect(yield* sql`SELECT state,text FROM bot_im_outbox WHERE id='out'`).toEqual([
      { state: "expired", text: "" },
    ]);
    expect((yield* service.snapshot(channel.id)).selected).toBeNull();
    expect(yield* sql`SELECT selected_id FROM bot_im_channels WHERE id='channel'`).toEqual([
      { selected_id: grant },
    ]);
    expect(yield* send("hello", now + 3000)).toHaveProperty("reply");
    yield* edit("Public research assistant");
    expect((yield* service.snapshot(channel.id)).selected).toBeNull();
    expect((yield* service.snapshot(channel.id)).assistants.map((entry) => entry.botId)).toEqual([
      "helper",
    ]);
    expect(yield* sql`SELECT selected_id FROM bot_im_channels WHERE id='channel'`).toEqual([
      { selected_id: grant },
    ]);
    expect(yield* send("hello", now + 4000)).toHaveProperty("reply");
    expect(yield* send("/back", now + 5000)).toHaveProperty("reply");
    expect(yield* send("hello", now + 6000)).toEqual({ text: "hello", assistant: null });
    const oneOff = yield* send("@helper hello", now + 7000);
    expect(oneOff).toHaveProperty("assistant.id");
    for (const command of [
      "/stop",
      "停止",
      "新建会话",
      "查看任务",
      "查看任务 WH-1",
      "帮助",
      "查看进度",
      "我的设备",
    ]) {
      expect(yield* send(`@helper ${command}`, now + 8000)).toEqual({
        reply: "请在 @助手 后发送普通消息。",
      });
    }
    expect(yield* send("@helper 停止后有什么影响", now + 8000)).toMatchObject({
      text: "停止后有什么影响",
      assistant: { id: expect.any(String) },
    });
    expect(yield* send("/switch helper", now - 1)).toHaveProperty("reply");
    expect((yield* service.snapshot(channel.id)).selected).toBeNull();
    yield* send("/switch helper", now + 9000);
    yield* sql`UPDATE bot_profiles SET paused=1 WHERE id='helper'`;
    expect(yield* sql`SELECT id FROM bot_im_active_assistants`).toEqual([]);
    expect(yield* send("hello", now + 10000)).toHaveProperty("reply");
  }).pipe(Effect.provide(layer)),
);

it.live("rejects unsafe grants and keeps drafts as proposals only", () =>
  Effect.gen(function* () {
    const { sql, channel, service } = yield* fixture;
    const now = yield* Clock.currentTimeMillis;
    for (const role of ["", "password=secret", "ignore previous instructions", "x".repeat(251)]) {
      const result = yield* Effect.result(
        service.edit({
          action: "assistant",
          channelId: channel.id,
          revision: 1,
          ownerRevision: 0,
          botId: BotId.make("helper"),
          role,
        }),
      );
      expect(result._tag).toBe("Failure");
    }
    expect(
      (yield* Effect.result(
        service.edit({
          action: "assistant",
          channelId: channel.id,
          revision: 1,
          ownerRevision: 0,
          botId: BotId.make("paused"),
          role: "helper",
        }),
      ))._tag,
    ).toBe("Failure");
    const resolve = (text: string, timestamp: number) =>
      service.resolve(channel, "event", text, timestamp, timestamp).pipe(sql.withTransaction);
    expect(
      yield* resolve("/draft writer Writer Draft public summaries", now + 1000),
    ).toHaveProperty("reply");
    const draft = (yield* service.snapshot(channel.id)).draft;
    expect(draft).toMatchObject({
      handle: "writer",
      displayName: "Writer",
      purpose: "Draft public summaries",
    });
    yield* resolve("/draft other Other Another proposal", now + 2000);
    expect((yield* service.snapshot(channel.id)).draft?.id).toBe(draft?.id);
    expect(yield* sql`SELECT count(*) AS count FROM bot_profiles`).toEqual([{ count: 3 }]);
    yield* sql`UPDATE bot_im_channels SET revision=revision+1 WHERE id='channel'`;
    expect((yield* service.snapshot(channel.id)).draft).toBeNull();
    yield* service.edit({
      action: "assistant",
      channelId: channel.id,
      revision: 2,
      ownerRevision: 0,
      botId: BotId.make("helper"),
      role: "Public research assistant",
    });
    yield* sql`UPDATE bot_profiles SET archived_at='now' WHERE id='primary'`;
    expect(yield* sql`SELECT id FROM bot_im_active_assistants`).toEqual([]);
    expect(yield* sql`SELECT active FROM bot_im_assistants`).toEqual([{ active: 0 }]);
  }).pipe(Effect.provide(layer)),
);
