import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import migration from "../../persistence/Migrations/161_BotMessaging.ts";
import accessMigration from "../../persistence/Migrations/162_BotMessagingAccess.ts";
import { releaseQuota } from "../../persistence/Migrations/169_BotMessagingModel.ts";
import { makeChannelAccess } from "./ChannelAccess.ts";
import type { ChannelRow } from "./ChannelInbox.ts";

it.live("fences guest grants, group admission, quotas and stale deliveries", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, paused INTEGER)`;
    yield* migration;
    yield* accessMigration;
    yield* releaseQuota;
    yield* sql`INSERT INTO bot_profiles VALUES ('bot', NULL, NULL, 0)`;
    yield* sql`INSERT INTO bot_im_channels
      (id,bot_id,platform,app_id,tenant_id,sender_id,chat_id,verified_at,model_json)
      VALUES ('channel','bot','feishu','app','tenant','owner','owner-dm',1,'{}')`;
    const [channel] = yield* sql<ChannelRow>`SELECT * FROM bot_im_channels WHERE id = 'channel'`;
    if (!channel) throw new Error("missing fixture");
    const access = yield* makeChannelAccess;
    const now = yield* Clock.currentTimeMillis;
    const msg = {
      tenantId: "tenant",
      chatId: "group",
      senderId: "owner",
      messageId: "a",
      sentAt: now + 1000,
      text: "secret",
      group: true,
    };
    const resolve = () => access.resolve(channel, msg, now + 1000).pipe(sql.withTransaction);
    expect(yield* access.resolve(channel, { ...msg, tenantId: "other" }, now + 1000)).toBeNull();
    expect(yield* resolve()).toBeNull();
    let entries = yield* access.snapshot(channel.id);
    expect(entries.map((entry) => [entry.kind, entry.state]).sort()).toEqual([
      ["group", "pending"],
      ["member", "pending"],
    ]);
    const decision = (
      entry: (typeof entries)[number],
      value: "once" | "always" | "deny" | "block" | "unblock",
      dailyLimit = 2,
    ) =>
      access.decide({
        action: "access",
        channelId: channel.id,
        revision: channel.revision,
        accessId: entry.id,
        accessRevision: entry.revision,
        decision: value,
        dailyLimit,
      });
    expect(
      (yield* Effect.result(
        decision(
          entries.find((entry) => entry.kind === "member")!,
          "once",
        ),
      ))._tag,
    ).toBe("Failure");
    yield* decision(
      entries.find((entry) => entry.kind === "group")!,
      "always",
    );
    expect(yield* resolve()).toBeNull();
    entries = yield* access.snapshot(channel.id);
    yield* decision(
      entries.find((entry) => entry.kind === "member")!,
      "once",
    );
    const route = yield* resolve();
    expect(route?.group).toBe(true);
    if (!route) throw new Error("missing route");
    yield* access.setThread(route.id, ThreadId.make("guest-thread"));
    expect(yield* access.reserve(route.id, now + 1000)).toBe(true);
    expect(yield* access.reserve(route.id, now + 1000)).toBe(false);
    yield* sql`INSERT INTO bot_im_inbox (id,channel_id,revision,platform,app_id,event_id,chat_id,sender_id,received_at,expires_at,state,text,route_id)
      VALUES ('expired-once','channel',1,'feishu','app','expired-once-event','group','owner',${now + 1000},${now + 2000},'received','queued',${route.id})`;
    yield* access.expire(now + 2000).pipe(sql.withTransaction);
    expect(yield* access.reserve(route.id, now + 2000)).toBe(true);
    expect(yield* access.reserve(route.id, now + 2000)).toBe(false);
    expect(yield* sql`SELECT id FROM bot_im_allowed`).toEqual([{ id: route.id }]);
    yield* sql`INSERT INTO bot_im_inbox (id,channel_id,revision,platform,app_id,event_id,chat_id,sender_id,received_at,expires_at,state,text,route_id)
      VALUES ('in','channel',1,'feishu','app','event','group','owner',1,9999999999999,'running','secret',${route.id})`;
    yield* sql`INSERT INTO bot_im_outbox (id,channel_id,revision,inbox_id,chat_id,text,created_at,state,route_id)
      VALUES ('out','channel',1,'in','group','secret',1,'uncertain',${route.id})`;
    entries = yield* access.snapshot(channel.id);
    const group = entries.find((entry) => entry.kind === "group")!;
    yield* decision(group, "deny");
    expect(yield* sql`SELECT stopped FROM bot_im_inbox WHERE id = 'in'`).toEqual([{ stopped: 1 }]);
    expect(yield* sql`SELECT state,text FROM bot_im_outbox WHERE id = 'out'`).toEqual([
      { state: "expired", text: "" },
    ]);
    expect(yield* sql`SELECT id FROM bot_im_allowed`).toEqual([]);
    expect(yield* resolve()).toBeNull();
    expect((yield* Effect.result(decision(group, "always")))._tag).toBe("Failure");
    entries = yield* access.snapshot(channel.id);
    expect(entries.find((entry) => entry.kind === "member")?.threadId).toBeNull();
    yield* decision(
      entries.find((entry) => entry.kind === "group")!,
      "always",
    );
    expect(yield* access.reserve(route.id, now + 1000)).toBe(false);
    expect(yield* sql`SELECT id FROM bot_im_allowed WHERE id = ${route.id}`).toEqual([]);
    expect(yield* resolve()).toBeNull();
    expect(
      (yield* access.snapshot(channel.id)).find((entry) => entry.kind === "member")?.state,
    ).toBe("pending");
    yield* sql`UPDATE bot_im_channels SET revision = revision + 1 WHERE id = 'channel'`;
    expect(yield* sql`SELECT id FROM bot_im_allowed`).toEqual([]);
    expect((yield* access.snapshot(channel.id)).every((entry) => entry.state === "pending")).toBe(
      true,
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.live("enforces duration and daily quotas without reviving expired grants", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, paused INTEGER)`;
    yield* migration;
    yield* accessMigration;
    yield* releaseQuota;
    yield* sql`INSERT INTO bot_profiles VALUES ('bot', NULL, NULL, 0)`;
    yield* sql`INSERT INTO bot_im_channels (id,bot_id,platform,app_id,tenant_id,sender_id,chat_id,verified_at)
      VALUES ('channel','bot','feishu','app','tenant','owner','owner-dm',1)`;
    const [channel] = yield* sql<ChannelRow>`SELECT * FROM bot_im_channels`;
    if (!channel) throw new Error("missing fixture");
    const access = yield* makeChannelAccess;
    const now = yield* Clock.currentTimeMillis;
    const msg = {
      tenantId: "tenant",
      chatId: "guest-dm",
      senderId: "guest",
      messageId: "a",
      sentAt: now + 1000,
      text: "secret",
    };
    expect(yield* access.resolve(channel, msg, now + 1000)).toBeNull();
    expect(yield* access.snapshot(channel.id)).toEqual([]);
    expect(
      yield* access.resolve(channel, { ...msg, text: "/request please" }, now + 1000),
    ).toBeNull();
    expect(yield* access.snapshot(channel.id)).toEqual([]);
    expect(yield* access.resolve(channel, { ...msg, text: "/request" }, now + 1000)).toBeNull();
    const [entry] = yield* access.snapshot(channel.id);
    if (!entry) throw new Error("missing pending");
    yield* access.decide({
      action: "access",
      channelId: channel.id,
      revision: 1,
      accessId: entry.id,
      accessRevision: entry.revision,
      decision: "day",
      dailyLimit: 2,
    });
    expect(yield* access.resolve(channel, { ...msg, sentAt: now - 1 }, now + 1000)).toBeNull();
    const route = yield* access.resolve(channel, msg, now + 1000);
    expect(route?.id).not.toBe(entry.id);
    if (!route) throw new Error("missing route");
    expect(yield* access.reserve(route.id, now + 1000)).toBe(true);
    expect(yield* access.reserve(route.id, now + 1000)).toBe(true);
    expect(yield* access.reserve(route.id, now + 1000)).toBe(false);
    yield* sql`UPDATE bot_im_access SET expires_at = 1 WHERE id = ${route.id}`;
    expect(yield* sql`SELECT id FROM bot_im_allowed`).toEqual([]);
    expect(yield* access.reserve(route.id, now + 1000)).toBe(false);
    expect((yield* access.snapshot(channel.id))[0]?.state).toBe("expired");
    const [expired] = yield* access.snapshot(channel.id);
    if (!expired) throw new Error("missing expired grant");
    yield* access.decide({
      action: "access",
      channelId: channel.id,
      revision: 1,
      accessId: expired.id,
      accessRevision: expired.revision,
      decision: "week",
      dailyLimit: 2,
    });
    const renewed = yield* access.resolve(channel, msg, now + 1000);
    if (!renewed) throw new Error("missing renewed route");
    expect(renewed.id).not.toBe(route.id);
    expect(yield* access.reserve(renewed.id, now + 1000)).toBe(true);
    expect(yield* access.reserve(renewed.id, now + 1000)).toBe(true);
    expect(yield* access.reserve(renewed.id, now + 1000)).toBe(false);
    yield* sql`INSERT INTO bot_im_inbox (id,channel_id,revision,platform,app_id,event_id,chat_id,sender_id,received_at,expires_at,state,text,route_id)
      VALUES ('queued','channel',1,'feishu','app','queued-event','guest-dm','guest',${now + 1000},${now + 2000},'received','queued',${renewed.id})`;
    yield* access.expire(now + 2000).pipe(sql.withTransaction);
    expect(yield* sql`SELECT state,text FROM bot_im_inbox WHERE id='queued'`).toEqual([
      { state: "expired", text: "" },
    ]);
    expect(yield* access.reserve(renewed.id, now + 2000)).toBe(true);
    expect(yield* access.reserve(renewed.id, now + 2000)).toBe(false);
    yield* access.expire(now + 2000).pipe(sql.withTransaction);
    expect(yield* access.reserve(renewed.id, now + 2000)).toBe(false);
    expect(yield* access.reserve(renewed.id, now + 86_401_000)).toBe(true);
    expect(yield* access.reserve(renewed.id, now + 8 * 86_400_000)).toBe(false);
    expect(yield* sql`SELECT id FROM bot_im_allowed WHERE id = ${route.id}`).toEqual([]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.live("retains denial and blocks across group and channel revisions", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, paused INTEGER)`;
    yield* migration;
    yield* accessMigration;
    yield* sql`INSERT INTO bot_profiles VALUES ('bot', NULL, NULL, 0)`;
    yield* sql`INSERT INTO bot_im_channels (id,bot_id,platform,app_id,tenant_id,sender_id,chat_id,verified_at)
      VALUES ('channel','bot','feishu','app','tenant','owner','owner-dm',1)`;
    const [channel] = yield* sql<ChannelRow>`SELECT * FROM bot_im_channels`;
    if (!channel) throw new Error("missing fixture");
    const access = yield* makeChannelAccess;
    const now = yield* Clock.currentTimeMillis;
    const message = {
      tenantId: "tenant",
      chatId: "group",
      senderId: "one",
      messageId: "a",
      sentAt: now + 1000,
      text: "message",
      group: true,
    };
    yield* access.resolve(channel, message, now + 1000);
    yield* access.resolve(channel, { ...message, senderId: "two" }, now + 1000);
    yield* access.resolve(
      channel,
      { ...message, chatId: "dm", senderId: "three", group: false, text: "/request" },
      now + 1000,
    );
    let entries = yield* access.snapshot(channel.id);
    const decide = (
      entry: (typeof entries)[number],
      revision: number,
      decision: "always" | "deny" | "block" | "unblock",
    ) =>
      access.decide({
        action: "access",
        channelId: channel.id,
        revision,
        accessId: entry.id,
        accessRevision: entry.revision,
        decision,
        dailyLimit: 2,
      });
    yield* decide(
      entries.find((entry) => entry.senderId === "one")!,
      1,
      "block",
    );
    yield* decide(
      entries.find((entry) => entry.senderId === "two")!,
      1,
      "deny",
    );
    yield* decide(
      entries.find((entry) => entry.senderId === "three")!,
      1,
      "block",
    );
    entries = yield* access.snapshot(channel.id);
    yield* decide(
      entries.find((entry) => entry.kind === "group")!,
      1,
      "always",
    );
    entries = yield* access.snapshot(channel.id);
    expect(entries.find((entry) => entry.senderId === "one")?.state).toBe("blocked");
    expect(entries.find((entry) => entry.senderId === "two")?.state).toBe("denied");
    expect(
      (yield* Effect.result(
        decide(
          entries.find((entry) => entry.senderId === "one")!,
          1,
          "always",
        ),
      ))._tag,
    ).toBe("Failure");
    yield* decide(
      entries.find((entry) => entry.kind === "group")!,
      1,
      "deny",
    );
    yield* sql`UPDATE bot_im_channels SET revision = 2 WHERE id = 'channel'`;
    entries = yield* access.snapshot(channel.id);
    expect(entries.find((entry) => entry.kind === "group")?.state).toBe("denied");
    expect(entries.find((entry) => entry.senderId === "one")?.state).toBe("blocked");
    expect(entries.find((entry) => entry.senderId === "two")?.state).toBe("denied");
    expect(entries.find((entry) => entry.senderId === "three")?.state).toBe("blocked");
    expect(
      (yield* Effect.result(
        decide(
          entries.find((entry) => entry.senderId === "three")!,
          2,
          "always",
        ),
      ))._tag,
    ).toBe("Failure");
    yield* decide(
      entries.find((entry) => entry.senderId === "three")!,
      2,
      "unblock",
    );
    expect(
      (yield* access.snapshot(channel.id)).find((entry) => entry.senderId === "three")?.state,
    ).toBe("pending");
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.live(
  "caps pending requests rather than hiding or permanently counting processed identities",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, paused INTEGER)`;
      yield* migration;
      yield* accessMigration;
      yield* sql`INSERT INTO bot_profiles VALUES ('bot', NULL, NULL, 0)`;
      yield* sql`INSERT INTO bot_im_channels (id,bot_id,platform,app_id,tenant_id,sender_id,chat_id,verified_at)
      VALUES ('channel','bot','feishu','app','tenant','owner','owner-dm',1)`;
      yield* sql`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<199)
      INSERT INTO bot_im_access (id,channel_id,parent_revision,tenant_id,kind,chat_id,sender_id)
      SELECT 'pending-' || i,'channel',1,'tenant','dm','pending-chat-' || i,'pending-sender-' || i FROM n`;
      yield* sql`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<205)
      INSERT INTO bot_im_access (id,channel_id,parent_revision,tenant_id,kind,chat_id,sender_id,state,duration)
      SELECT 'allowed-' || i,'channel',1,'tenant','dm','allowed-chat-' || i,'allowed-sender-' || i,'allowed','always' FROM n`;
      yield* sql`INSERT INTO bot_im_access (id,channel_id,parent_revision,tenant_id,kind,chat_id,sender_id,state)
      VALUES ('blocked','channel',1,'tenant','dm','blocked-chat','blocked-sender','blocked')`;
      const [channel] = yield* sql<ChannelRow>`SELECT * FROM bot_im_channels`;
      if (!channel) throw new Error("missing fixture");
      const access = yield* makeChannelAccess;
      const now = yield* Clock.currentTimeMillis;
      const groupMessage = {
        tenantId: "tenant",
        chatId: "group",
        senderId: "group-sender",
        messageId: "a",
        sentAt: now + 1000,
        text: "hello",
        group: true,
      };
      const request = {
        tenantId: "tenant",
        chatId: "new-dm",
        senderId: "new-sender",
        messageId: "b",
        sentAt: now + 1000,
        text: "/request",
      };
      yield* access.resolve(channel, groupMessage, now + 1000).pipe(sql.withTransaction);
      let entries = yield* access.snapshot(channel.id);
      expect(entries.filter((entry) => entry.state === "pending")).toHaveLength(200);
      expect(entries.find((entry) => entry.kind === "group")?.state).toBe("pending");
      expect(entries.find((entry) => entry.senderId === "group-sender")).toBeUndefined();
      expect(entries).toHaveLength(406);
      expect(entries.find((entry) => entry.senderId === "blocked-sender")?.state).toBe("blocked");
      expect(entries.filter((entry) => entry.state === "allowed")).toHaveLength(205);
      yield* access.resolve(channel, request, now + 1000).pipe(sql.withTransaction);
      expect(
        (yield* access.snapshot(channel.id)).find((entry) => entry.senderId === "new-sender"),
      ).toBeUndefined();
      const decision = (
        entry: (typeof entries)[number],
        revision: number,
        decision: "deny" | "always" | "unblock",
      ) =>
        access.decide({
          action: "access",
          channelId: channel.id,
          revision,
          accessId: entry.id,
          accessRevision: entry.revision,
          decision,
          dailyLimit: 2,
        });
      yield* decision(
        entries.find((entry) => entry.senderId === "pending-sender-1")!,
        1,
        "deny",
      );
      yield* access.resolve(channel, request, now + 1000).pipe(sql.withTransaction);
      entries = yield* access.snapshot(channel.id);
      expect(entries.find((entry) => entry.senderId === "new-sender")?.state).toBe("pending");
      expect(entries.find((entry) => entry.senderId === "pending-sender-1")?.state).toBe("denied");
      expect(entries.filter((entry) => entry.state === "pending")).toHaveLength(200);
      yield* decision(
        entries.find((entry) => entry.senderId === "pending-sender-2")!,
        1,
        "deny",
      );
      yield* access.resolve(channel, groupMessage, now + 1000).pipe(sql.withTransaction);
      entries = yield* access.snapshot(channel.id);
      expect(entries.find((entry) => entry.senderId === "group-sender")?.state).toBe("pending");
      expect(entries.filter((entry) => entry.state === "pending")).toHaveLength(200);
      yield* sql`UPDATE bot_im_channels SET revision = 2 WHERE id = 'channel'`;
      entries = yield* access.snapshot(channel.id);
      expect(entries).toHaveLength(408);
      expect(entries.filter((entry) => entry.state === "pending")).toHaveLength(405);
      expect(entries.find((entry) => entry.senderId === "blocked-sender")?.state).toBe("blocked");
      expect(entries.find((entry) => entry.senderId === "pending-sender-1")?.state).toBe("denied");
      expect(entries.some((entry) => entry.state === "allowed")).toBe(false);
      const resetChannel = { ...channel, revision: 2 };
      yield* access
        .resolve(
          resetChannel,
          { ...request, chatId: "another-dm", senderId: "another" },
          now + 1000,
        )
        .pipe(sql.withTransaction);
      expect(
        (yield* access.snapshot(channel.id)).find((entry) => entry.senderId === "another"),
      ).toBeUndefined();
      yield* decision(
        entries.find((entry) => entry.senderId === "blocked-sender")!,
        2,
        "unblock",
      );
      entries = yield* access.snapshot(channel.id);
      expect(entries.find((entry) => entry.senderId === "blocked-sender")?.state).toBe("pending");
      expect(entries.filter((entry) => entry.state === "pending")).toHaveLength(406);
      expect(yield* sql`SELECT id FROM bot_im_allowed`).toEqual([]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
