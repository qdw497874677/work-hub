import { expect, it } from "@effect/vitest";
import {
  AuthStandardClientScopes,
  BotId,
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import migration from "../../persistence/Migrations/161_BotMessaging.ts";
import access from "../../persistence/Migrations/162_BotMessagingAccess.ts";
import owner from "../../persistence/Migrations/163_BotMessagingOwner.ts";
import agent from "../../persistence/Migrations/164_BotMessagingAgent.ts";
import reactions from "../../persistence/Migrations/165_BotMessagingReactions.ts";
import localTurns from "../../persistence/Migrations/166_BotMessagingLocalTurns.ts";
import localStop from "../../persistence/Migrations/167_BotMessagingLocalStop.ts";
import { makeChannelInbox, type Reservation } from "./ChannelInbox.ts";
import { makeChannelDelivery } from "./ChannelDelivery.ts";
import { makeChannelLocalDispatch, makeReconcileLocalTurns } from "./ChannelLocalTurns.ts";
import { FeishuReactionError } from "./Feishu.ts";
import { makeChannelReactions } from "./ChannelReactions.ts";
import { makeChannelSetup } from "./ChannelSetup.ts";
import type { ChannelMessage, ChannelTransport } from "./ChannelTransport.ts";

const profiles = {
  requireActive: () =>
    Effect.succeed({
      id: BotId.make("bot"),
      handle: "helper",
      displayName: "Helper",
      avatar: "",
      purpose: "",
      modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
      runtimeMode: "full-access" as const,
      paused: false,
      homeThreadId: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  readEnabled: Effect.succeed(true),
};

it.effect("delivers online channels without failing or blocking connecting channels", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE bot_im_channels (id TEXT, platform TEXT, enabled INTEGER, removed INTEGER, revision INTEGER)`;
    yield* sql`CREATE TABLE bot_im_outbox (id TEXT PRIMARY KEY, channel_id TEXT, revision INTEGER, chat_id TEXT, text TEXT, created_at INTEGER, state TEXT, attempts INTEGER, route_id TEXT)`;
    yield* sql`CREATE VIEW bot_im_sendable AS SELECT id FROM bot_im_outbox`;
    yield* sql`INSERT INTO bot_im_outbox VALUES ('waiting','a',1,'chat','waiting',0,'received',0,NULL),('ready','b',1,'chat','ready',1,'received',0,NULL)`;
    let online = false;
    const sent: string[] = [];
    const delivery = yield* makeChannelDelivery(
      {
        status: (id) => (id === "b" || online ? "online" : "connecting"),
        send: (_id, _revision, _chat, _text, uuid) =>
          Effect.sync(() => {
            sent.push(uuid);
          }),
      },
      Effect.void,
    );
    expect(yield* delivery.deliver()).toBe(0);
    expect(sent).toEqual(["ready"]);
    expect(yield* delivery.deliver()).toBeGreaterThan(0);
    expect(yield* sql`SELECT state,attempts FROM bot_im_outbox WHERE id='waiting'`).toEqual([
      { state: "received", attempts: 0 },
    ]);
    online = true;
    yield* delivery.deliver();
    expect(sent).toEqual(["ready", "waiting"]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "continues only the active owner's channel in Work Hub, without steering or posting to IM",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE auth_sessions (session_id TEXT PRIMARY KEY, subject TEXT, scopes TEXT, expires_at TEXT, revoked_at TEXT)`;
      yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, paused INTEGER, model_selection_json TEXT, handle TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, status TEXT, payload_json TEXT, ordinal INTEGER, run_id TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_messages (message_id TEXT)`;
      yield* sql`CREATE TABLE orchestration_command_receipts (command_id TEXT)`;
      yield* migration;
      yield* access;
      yield* owner;
      yield* agent;
      yield* localTurns;
      yield* localStop;
      yield* sql`INSERT INTO auth_sessions VALUES ('paired','one-time-token',${JSON.stringify(AuthStandardClientScopes)},'9999-01-01',NULL)`;
      yield* sql`INSERT INTO bot_profiles VALUES ('bot',NULL,NULL,0,'{}','helper')`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('bot-im:current','project',NULL,NULL,'{"runtimeMode":"approval-required"}')`;
      yield* sql`INSERT INTO bot_im_channels (id,bot_id,platform,app_id,tenant_id,sender_id,chat_id,verified_at,owner_agent,thread_id)
      VALUES ('channel','bot','feishu','app','tenant','owner','dm',1,1,'bot-im:current')`;
      const dispatch = yield* makeChannelLocalDispatch(
        { ...profiles, withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
        { homeProjectId: () => Effect.succeed(ProjectId.make("project")) },
      );
      const command = {
        type: "message.dispatch",
        threadId: ThreadId.make("bot-im:current"),
        commandId: CommandId.make("local"),
        messageId: MessageId.make("local"),
        text: "Continue",
        attachments: [],
        createdBy: "user",
        creationSource: "mobile",
        deliveryIntent: "auto",
        dispatchMode: { type: "start_immediately" },
      } as const;
      const send = (input: Parameters<typeof dispatch>[0]) =>
        dispatch(input, "paired", Effect.succeed);
      expect((yield* Effect.flip(send({ ...command, deliveryIntent: "steer" }))).reason).toBe(
        "invalid",
      );
      expect(
        (yield* Effect.flip(send({ ...command, messageId: MessageId.make("bot-im:reserved") })))
          .reason,
      ).toBe("forbidden");
      yield* sql`UPDATE bot_im_channels SET human=1`;
      expect((yield* Effect.flip(send(command))).reason).toBe("forbidden");
      yield* sql`UPDATE bot_im_channels SET human=0`;
      const prepared = yield* send(command);
      expect(prepared).toMatchObject({
        threadId: command.threadId,
        modelSelection: { model: "test" },
        dispatchMode: { type: "queue_after_active" },
      });
      expect(prepared).not.toHaveProperty("deliveryIntent");
      yield* send(command);
      expect(yield* sql`SELECT message_id FROM bot_im_local_turns`).toEqual([
        { message_id: "local" },
      ]);
      expect(
        yield* sql`SELECT id FROM bot_im_inbox UNION ALL SELECT id FROM bot_im_outbox`,
      ).toEqual([]);
      yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES
        ('bot-im:current','running','{"userMessageId":"local"}',1,'first')`;
      const next = {
        ...command,
        messageId: MessageId.make("next"),
        commandId: CommandId.make("next"),
      };
      expect((yield* Effect.flip(send(next))).reason).toBe("conflict");
      const inbox = yield* makeChannelInbox;
      const post = (text: string) =>
        inbox.receive("channel", 1, {
          tenantId: "tenant",
          senderId: "owner",
          chatId: "dm",
          sentAt: 2,
          messageId: text,
          text,
        });
      const cancellations: string[] = [];
      const reconcile = yield* makeReconcileLocalTurns(profiles, {
        cancel: ({ runId }) =>
          Effect.sync(() => {
            cancellations.push(runId);
          }),
      });
      yield* reconcile();
      expect(cancellations).toEqual([]);
      yield* post("/status");
      yield* post("/new");
      yield* post("停止");
      yield* post("查看进度");
      const reports = yield* sql<{ text: string }>`SELECT text FROM bot_im_outbox ORDER BY rowid`;
      expect(reports.map((value) => value.text)).toEqual([
        expect.stringContaining("正在回复"),
        expect.stringContaining("请先等待"),
        expect.stringContaining("已请求停止"),
        expect.stringContaining("正在请求停止"),
      ]);
      yield* reconcile();
      expect(cancellations).toEqual(["first"]);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='interrupted'`;
      expect(yield* send(next)).toMatchObject({ threadId: command.threadId, freshContext: true });
      yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES
        ('bot-im:current','completed','{"userMessageId":"next","freshContext":true}',2,'second')`;
      expect(
        yield* send({
          ...command,
          messageId: MessageId.make("later"),
          commandId: CommandId.make("later"),
        }),
      ).not.toHaveProperty("freshContext");
      yield* sql`UPDATE auth_sessions SET revoked_at='now'`;
      expect((yield* Effect.flip(send(command))).reason).toBe("forbidden");
      yield* sql`UPDATE auth_sessions SET revoked_at=NULL`;
      yield* sql`UPDATE bot_im_channels SET thread_id=NULL`;
      expect((yield* Effect.flip(send(command))).reason).toBe("forbidden");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "keeps the QR socket and verifies only a fresh DM from the scanner in the welcome chat",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE auth_sessions (session_id TEXT PRIMARY KEY, subject TEXT, scopes TEXT, expires_at TEXT, revoked_at TEXT)`;
      yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, paused INTEGER, handle TEXT,home_thread_id TEXT)`;
      yield* migration;
      yield* access;
      yield* owner;
      yield* agent;
      yield* reactions;
      yield* localTurns;
      yield* localStop;
      yield* sql`CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, status TEXT, payload_json TEXT, run_id TEXT)`;
      yield* sql`INSERT INTO auth_sessions VALUES ('owner', 'one-time-token', ${JSON.stringify(AuthStandardClientScopes)}, '9999-01-01', NULL)`;
      yield* sql`INSERT INTO bot_profiles VALUES ('bot', NULL, NULL, 0, 'helper',NULL)`;
      yield* TestClock.adjust("1 second");
      const inbox = yield* makeChannelInbox;
      const entered = Promise.withResolvers<void>();
      const receipt = Promise.withResolvers<{ chatId: string }>();
      const sockets: Array<Parameters<ChannelTransport["connect"]>[0]> = [];
      const welcomes: string[] = [];
      const changes: string[] = [];
      const waiting = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const qrReady = Promise.withResolvers<void>();
      const approve = Promise.withResolvers<void>();
      const ended = Promise.withResolvers<void>();
      let pendingApproval = false;
      const setup = yield* makeChannelSetup({
        profiles,
        notify: Effect.sync(() => {
          if (pendingApproval) ended.resolve();
        }),
        receive: inbox.receive,
        transports: {
          feishu: {
            register: async (request) => {
              if (!request.reactionsOnly)
                return {
                  appId: "app",
                  secret: "secret",
                  scannerId: request.quickConnect ? "ou_owner" : "",
                };
              if (request.appId !== "app" || request.quickConnect) throw new Error("wrong app");
              request.onCode("https://open.feishu.cn/page/launcher", 60);
              qrReady.resolve();
              await approve.promise;
              return { appId: "app", secret: "discard", scannerId: "ou_other" };
            },
            connect: async (input) => {
              sockets.push(input);
              input.status("online");
              return {
                send: async () => {},
                close: () => {},
                react: async (id, change, options) => {
                  if (id === "late") {
                    waiting.resolve();
                    await resume.promise;
                  }
                  if (!(await options.authorize())) throw new Error("not authorized");
                  if ("remove" in change) {
                    changes.push(`${id}:remove:${change.remove}`);
                    return;
                  }
                  changes.push(`${id}:${change.emoji}`);
                  if (id === "denied")
                    throw new FeishuReactionError({ reason: "permission", code: 99991672 });
                  return `handle-${id}`;
                },
                welcome: async (id, _text, _uuid, options) => {
                  if (!(await options.authorize())) throw new Error("not authorized");
                  welcomes.push(id);
                  entered.resolve();
                  return receipt.promise;
                },
              };
            },
          },
        },
      }).pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, {
          get: () => Effect.succeedNone,
          create: () => Effect.void,
          set: () => Effect.void,
          remove: () => Effect.void,
          getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
        }),
      );
      yield* setup.command(
        {
          action: "begin",
          platform: "feishu",
          botId: BotId.make("bot"),
          quickConnect: true,
          ownerAgent: true,
        },
        "owner",
      );
      yield* Effect.promise(() => entered.promise);
      expect(welcomes).toEqual(["ou_owner"]);
      const message = {
        tenantId: "tenant",
        senderId: "ou_owner",
        chatId: "oc_dm",
        messageId: "first",
        sentAt: 1001,
        text: "你好",
      };
      const send = (changes: Partial<ChannelMessage>) =>
        Effect.promise(() => sockets[0]!.receive({ ...message, ...changes }));
      const fast = sockets[0]!.receive({ ...message, group: true });
      receipt.resolve({ chatId: "oc_dm" });
      yield* Effect.promise(() => fast);
      expect(yield* setup.snapshot("owner")).toBeNull();
      expect(sockets).toHaveLength(1);
      yield* send({ senderId: "ou_other", text: "/request" });
      yield* send({ chatId: "oc_other" });
      yield* send({ sentAt: 999 });
      expect(yield* sql`SELECT verified_at,tenant_id FROM bot_im_channels`).toEqual([
        { verified_at: 0, tenant_id: "" },
      ]);
      expect(yield* sql`SELECT id FROM bot_im_inbox`).toHaveLength(0);
      yield* send({});
      yield* send({});
      yield* send({ tenantId: "different", messageId: "second" });
      expect(yield* sql`SELECT verified_at,tenant_id FROM bot_im_channels`).toEqual([
        { verified_at: 1001, tenant_id: "tenant" },
      ]);
      expect(yield* sql`SELECT owner_agent,model_json FROM bot_im_channels`).toEqual([
        { owner_agent: 1, model_json: null },
      ]);
      expect(yield* sql`SELECT event_id,state FROM bot_im_inbox`).toEqual([
        { event_id: "first", state: "received" },
      ]);
      expect(yield* sql`SELECT chat_id FROM bot_im_outbox`).toHaveLength(0);
      const tick = yield* makeChannelReactions(setup);
      yield* send({ messageId: "more", text: "补充" });
      yield* tick();
      expect(changes.toSorted()).toEqual(["first:Typing", "more:Typing"]);
      const [merged] = yield* sql<Reservation>`UPDATE bot_im_inbox SET state='running'
        WHERE state='received' RETURNING *`;
      expect(merged?.text).toBe("你好\n补充");
      yield* inbox.finish(merged!, "completed", "answer");
      const restarted = yield* makeChannelReactions(setup);
      yield* restarted();
      expect(changes.slice(2).toSorted()).toEqual([
        "first:remove:handle-first",
        "more:remove:handle-more",
      ]);
      expect(yield* sql`SELECT text FROM bot_im_outbox`).toEqual([{ text: "answer" }]);

      yield* send({ messageId: "failed" });
      yield* tick();
      const [failed] = yield* sql<Reservation>`UPDATE bot_im_inbox SET state='running'
        WHERE state='received' RETURNING *`;
      yield* inbox.finish(failed!, "failed", null);
      yield* tick();
      expect(changes.slice(4)).toEqual([
        "failed:Typing",
        "failed:remove:handle-failed",
        "failed:CrossMark",
      ]);

      yield* send({ messageId: "late" });
      const adding = yield* tick().pipe(Effect.forkChild);
      yield* Effect.promise(() => waiting.promise);
      yield* send({ messageId: "stop", text: "/stop" });
      resume.resolve();
      yield* Fiber.join(adding);
      yield* tick();
      expect(changes).toHaveLength(7);

      yield* send({ messageId: "denied" });
      yield* tick();
      yield* tick();
      const [denied] = yield* sql<Reservation>`UPDATE bot_im_inbox SET state='running'
        WHERE state='received' RETURNING *`;
      yield* inbox.finish(denied!, "completed", "still delivered");
      expect(changes.slice(7)).toEqual(["denied:Typing"]);
      expect(yield* sql`SELECT text FROM bot_im_outbox WHERE inbox_id=${denied!.id}`).toEqual([
        { text: "still delivered" },
      ]);
      expect(yield* sql`SELECT * FROM bot_im_reactions`).toHaveLength(0);
      const target = { channelId: denied!.channel_id, revision: 1 };
      expect(setup.reactionPermissionMissing(target.channelId)).toBe(true);
      yield* setup.command({ ...target, action: "authorize-reactions" }, "owner");
      yield* Effect.promise(() => qrReady.promise);
      expect(yield* setup.snapshot("owner")).toMatchObject({
        channelId: target.channelId,
        appId: "app",
        reactionsOnly: true,
        status: "authorizing",
      });
      pendingApproval = true;
      approve.resolve();
      yield* Effect.promise(() => ended.promise);
      expect(yield* setup.snapshot("owner")).toBeNull();
      expect(sockets).toHaveLength(1);
      expect(welcomes).toEqual(["ou_owner"]);
      expect(yield* sql`SELECT sender_id,thread_id,revision FROM bot_im_channels`).toEqual([
        { sender_id: "ou_owner", thread_id: denied!.thread_id, revision: 1 },
      ]);
      yield* send({ messageId: "after" });
      yield* tick();
      expect(changes.at(-1)).toBe("after:Typing");
      expect(setup.reactionPermissionMissing(target.channelId)).toBe(false);
      yield* sql`UPDATE bot_im_inbox SET state='running', claimed=1 WHERE event_id='after'`;
      yield* TestClock.adjust("11 minutes");
      yield* tick();
      expect(changes.at(-1)).toBe("after:Typing");
      expect(yield* sql`SELECT reaction_id FROM bot_im_reactions`).toEqual([
        { reaction_id: "handle-after" },
      ]);
      yield* setup.withClosing(
        target,
        "owner",
        tick
          .cleanup(target.channelId, target.revision)
          .pipe(Effect.andThen(setup.command({ ...target, action: "disable" }, "owner"))),
      );
      expect(changes.at(-1)).toBe("after:remove:handle-after");
    }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "binds only after the owner sends a fresh challenge and receives the private verification code; stale connections are fenced",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE auth_sessions (session_id TEXT PRIMARY KEY, subject TEXT, scopes TEXT, expires_at TEXT, revoked_at TEXT)`;
      yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, paused INTEGER)`;
      yield* migration;
      yield* agent;
      const scopes = JSON.stringify(AuthStandardClientScopes);
      yield* sql`INSERT INTO auth_sessions VALUES ('owner', 'one-time-token', ${scopes}, '9999-01-01', NULL), ('other', 'one-time-token', ${scopes}, '9999-01-01', NULL)`;
      yield* sql`INSERT INTO bot_profiles VALUES ('bot', NULL, NULL, 0)`;
      const events = yield* Queue.unbounded<void>();
      const connections: Array<Parameters<ChannelTransport["connect"]>[0]> = [];
      const sent: string[] = [];
      let received = 0;
      let reenter = false;
      let waitingNotification = false;
      let ready: (() => void) | undefined;
      const waitReady = () =>
        Effect.promise<void>(
          () =>
            new Promise((resolve) => {
              ready = resolve;
            }),
        );
      let failSend = false;
      const connected: Array<() => void> = [];
      let connectionEvents = 0;
      const waitConnected = () =>
        Effect.promise<void>(() => {
          if (connectionEvents > 0) {
            connectionEvents--;
            return Promise.resolve();
          }
          return new Promise((resolve) => connected.push(resolve));
        });
      const transport: ChannelTransport = {
        connect: async (input) => {
          connections.push(input);
          if (reenter)
            await input.receive({
              tenantId: "tenant",
              senderId: "sender",
              chatId: "chat",
              messageId: "reentry",
              sentAt: 1,
              text: "not a challenge",
            });
          const waiting = connected.shift();
          if (waiting) waiting();
          else connectionEvents++;
          return {
            send: async (_chat, text) => {
              if (failSend) throw new Error("private transport failure");
              sent.push(text);
            },
            close: () => {},
          };
        },
      };
      const files = new Map<string, Uint8Array>();
      const store: ServerSecretStore.ServerSecretStore["Service"] = {
        get: (name) => Effect.sync(() => Option.fromNullishOr(files.get(name))),
        create: (name, bytes) =>
          Effect.sync(() => {
            files.set(name, bytes);
          }),
        set: (name, bytes) =>
          Effect.sync(() => {
            files.set(name, bytes);
          }),
        remove: (name) =>
          Effect.sync(() => {
            files.delete(name);
          }),
        getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
      };
      const setup = yield* makeChannelSetup({
        profiles,
        transports: { feishu: transport },
        notify: Effect.sync(() => {
          if (waitingNotification && ready) {
            waitingNotification = false;
            ready();
            ready = undefined;
          }
        }).pipe(Effect.andThen(Queue.offer(events, undefined)), Effect.asVoid),
        receive: () =>
          Effect.sync(() => {
            received++;
          }),
      }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, store));
      yield* setup.command(
        {
          action: "begin",
          platform: "feishu",
          botId: BotId.make("bot"),
          appId: "app",
          secret: "secret",
        },
        "owner",
      );
      yield* Queue.take(events);
      yield* Queue.take(events);
      yield* waitConnected();
      const pending = yield* setup.snapshot("owner");
      expect(pending?.challenge).toMatch(/^WH-[0-9a-f]{24}$/);
      expect(yield* setup.snapshot("other")).toBeNull();
      const message: ChannelMessage = {
        tenantId: "tenant",
        senderId: "sender",
        chatId: "chat",
        messageId: "event",
        sentAt: 1,
        text: "hello",
      };
      yield* Effect.promise(() => connections[0]!.receive(message));
      expect(sent).toHaveLength(0);
      yield* Effect.promise(() =>
        connections[0]!.receive({ ...message, text: pending!.challenge }),
      );
      expect(sent).toHaveLength(1);
      yield* setup.command({ action: "reset", setupId: pending!.id }, "owner");
      const reset = yield* setup.snapshot("owner");
      expect(reset?.challenge).not.toBe(pending?.challenge);
      yield* Effect.promise(() =>
        connections[0]!.receive({ ...message, text: pending!.challenge }),
      );
      expect(sent).toHaveLength(1);
      yield* Effect.promise(() => connections[0]!.receive({ ...message, text: reset!.challenge }));
      expect(sent).toHaveLength(2);
      const code = sent[1]!.slice(-6);
      expect((yield* setup.snapshot("owner"))?.sender).not.toBe("sender");
      expect(
        (yield* Effect.result(
          setup.command({ action: "confirm", setupId: pending!.id, code }, "other"),
        ))._tag,
      ).toBe("Failure");
      yield* setup.command({ action: "confirm", setupId: pending!.id, code }, "owner");
      const [row] = yield* sql<{
        id: string;
        revision: number;
      }>`SELECT id, revision FROM bot_im_channels`;
      expect(row?.revision).toBe(1);
      yield* waitConnected();
      reenter = true;
      yield* setup.command({ action: "test", channelId: row!.id, revision: 1 }, "owner");
      yield* waitConnected();
      yield* TestClock.adjust("11 minutes");
      yield* waitConnected();
      const expiredSetup = yield* setup.snapshot("owner");
      expect(expiredSetup?.status).toBe("expired");
      expect(expiredSetup?.url).toBeNull();
      expect(yield* setup.snapshot("owner")).toBeNull();
      expect(
        (yield* Effect.result(
          setup.command({ action: "reset", setupId: expiredSetup!.id }, "owner"),
        ))._tag,
      ).toBe("Failure");
      yield* setup.command({ action: "cancel", setupId: expiredSetup!.id }, "owner");
      yield* setup.command({ action: "test", channelId: row!.id, revision: 1 }, "owner");
      yield* waitConnected();
      yield* sql`UPDATE auth_sessions SET revoked_at = 'now' WHERE session_id = 'owner'`;
      yield* TestClock.adjust("5 seconds");
      yield* waitConnected();
      yield* sql`UPDATE auth_sessions SET revoked_at = NULL WHERE session_id = 'owner'`;
      const readyEffect = waitReady();
      yield* setup.command({ action: "test", channelId: row!.id, revision: 1 }, "owner");
      yield* waitConnected();
      waitingNotification = true;
      yield* readyEffect;
      const retry = yield* setup.snapshot("owner");
      expect(retry?.status).toBe("waiting");
      failSend = true;
      yield* Effect.promise(() =>
        connections[connections.length - 1]!.receive({ ...message, text: retry!.challenge }),
      );
      expect((yield* setup.snapshot("owner"))?.status).toBe("failed");
      expect(
        (yield* Effect.result(
          setup.command({ action: "confirm", setupId: retry!.id, code }, "owner"),
        ))._tag,
      ).toBe("Failure");
      yield* setup.command({ action: "cancel", setupId: retry!.id }, "owner");
      yield* waitConnected();
      const beforeStale = received;
      yield* Effect.promise(() =>
        connections[0]!.receive({ ...message, text: pending!.challenge }),
      );
      expect(received).toBe(beforeStale);
      yield* setup.command({ action: "disable", channelId: row!.id, revision: 1 }, "owner");
      const [disabled] = yield* sql<{
        revision: number;
        enabled: number;
      }>`SELECT revision, enabled FROM bot_im_channels`;
      expect(disabled).toEqual({ revision: 2, enabled: 0 });
      yield* Effect.promise(() => connections[0]!.receive(message));
      expect(received).toBe(beforeStale);
    }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("refuses a binding when the bot is paused while credential storage is blocked", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE auth_sessions (session_id TEXT PRIMARY KEY, subject TEXT, scopes TEXT, expires_at TEXT, revoked_at TEXT)`;
    yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, paused INTEGER)`;
    yield* migration;
    yield* agent;
    const scopes = JSON.stringify(AuthStandardClientScopes);
    yield* sql`INSERT INTO auth_sessions VALUES ('owner', 'one-time-token', ${scopes}, '9999-01-01', NULL)`;
    yield* sql`INSERT INTO bot_profiles VALUES ('bot', NULL, NULL, 0)`;
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const ready = yield* Queue.unbounded<void>();
    const files = new Map<string, Uint8Array>();
    const store: ServerSecretStore.ServerSecretStore["Service"] = {
      get: (name) => Effect.sync(() => Option.fromNullishOr(files.get(name))),
      create: (name, bytes) =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(
            Effect.sync(() => {
              files.set(name, bytes);
            }),
          ),
        ),
      set: (name, bytes) =>
        Effect.sync(() => {
          files.set(name, bytes);
        }),
      remove: (name) =>
        Effect.sync(() => {
          files.delete(name);
        }),
      getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
    };
    let receive: ChannelTransport["connect"] extends (input: infer I) => unknown ? I : never;
    let code = "";
    const transport: ChannelTransport = {
      connect: async (input) => {
        receive = input;
        return {
          send: async (_chat, text) => {
            code = text.slice(-6);
          },
          close: () => {},
        };
      },
    };
    const setup = yield* makeChannelSetup({
      profiles,
      transports: { feishu: transport },
      notify: Queue.offer(ready, undefined).pipe(Effect.asVoid),
      receive: () => Effect.void,
    }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, store));
    yield* setup.command(
      {
        action: "begin",
        platform: "feishu",
        botId: BotId.make("bot"),
        appId: "app",
        secret: "secret",
      },
      "owner",
    );
    yield* Queue.take(ready);
    yield* Queue.take(ready);
    const pending = yield* setup.snapshot("owner");
    yield* Effect.promise(() =>
      receive.receive({
        tenantId: "tenant",
        senderId: "sender",
        chatId: "chat",
        messageId: "event",
        sentAt: 1,
        text: pending!.challenge,
      }),
    );
    const fiber = yield* setup
      .command({ action: "confirm", setupId: pending!.id, code }, "owner")
      .pipe(Effect.result, Effect.forkChild);
    yield* Deferred.await(entered);
    yield* sql`UPDATE bot_profiles SET paused = 1 WHERE id = 'bot'`;
    yield* Deferred.succeed(release, undefined);
    expect((yield* Fiber.join(fiber))._tag).toBe("Failure");
    expect(yield* sql`SELECT id FROM bot_im_channels`).toHaveLength(0);
    expect(yield* sql`SELECT id FROM bot_im_secrets`).toHaveLength(0);
    expect(files.size).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
