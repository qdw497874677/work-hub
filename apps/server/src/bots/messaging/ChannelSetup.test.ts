import { expect, it } from "@effect/vitest";
import { AuthStandardClientScopes, BotId, ProviderInstanceId } from "@t3tools/contracts";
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
import { makeChannelSetup } from "./ChannelSetup.ts";
import type { ChannelMessage, ChannelTransport } from "./ChannelTransport.ts";

it.effect(
  "binds only after the owner sends a fresh challenge and receives the private verification code; stale connections are fenced",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE auth_sessions (session_id TEXT PRIMARY KEY, subject TEXT, scopes TEXT, expires_at TEXT, revoked_at TEXT)`;
      yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, paused INTEGER)`;
      yield* migration;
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
        profiles: {
          requireActive: () =>
            Effect.succeed({
              id: BotId.make("bot"),
              handle: "helper",
              displayName: "Helper",
              avatar: "",
              purpose: "",
              modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
              runtimeMode: "full-access",
              paused: false,
              homeThreadId: null,
              createdAt: "2026-01-01T00:00:00.000Z",
            }),
          readEnabled: Effect.succeed(true),
        },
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
      profiles: {
        requireActive: () =>
          Effect.succeed({
            id: BotId.make("bot"),
            handle: "helper",
            displayName: "Helper",
            avatar: "",
            purpose: "",
            modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
            runtimeMode: "full-access",
            paused: false,
            homeThreadId: null,
            createdAt: "2026-01-01T00:00:00.000Z",
          }),
        readEnabled: Effect.succeed(true),
      },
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
