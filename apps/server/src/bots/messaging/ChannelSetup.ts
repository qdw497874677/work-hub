// oxlint-disable effecttsgo/node-builtin-import -- setup identifiers and challenges require unpredictable values.
import * as NodeCrypto from "node:crypto";
import {
  BotError,
  type BotId,
  type BotMessagingChannel,
  type BotMessagingInput,
  type BotMessagingSetup,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import type { BotProfiles } from "../BotProfiles.ts";
import { makeTidySources } from "../BotTidySources.ts";
import { FeishuReactionError } from "./Feishu.ts";
import type {
  ChannelConnection,
  ChannelCredentials,
  ChannelMessage,
  ChannelTransport,
} from "./ChannelTransport.ts";

const error = (reason: BotError["reason"], detail: string) => new BotError({ reason, detail });
const unavailable = error("unavailable", "Messaging setup is unavailable.");
const forbidden = error("forbidden", "Messaging setup is no longer authorized.");
const conflict = error("conflict", "Messaging setup has changed.");
const isBotError = Schema.is(BotError);
const isReactionError = Schema.is(FeishuReactionError);
const sanitize = (cause: unknown) => (isBotError(cause) ? cause : unavailable);
const ttl = 10 * 60_000;
const maxCandidates = 8;
const maxAttempts = 5;
const makeAbort = () => new AbortController();
const challengeText = "Work Hub verification code: ";

type Row = {
  id: string;
  bot_id: BotId;
  platform: BotMessagingChannel["platform"];
  app_id: string;
  tenant_id: string;
  sender_id: string;
  chat_id: string;
  revision: number;
  enabled: number;
  owner_agent: number;
  removed: number;
};
type Candidate = {
  id: string;
  botId: BotId;
  platform: BotMessagingChannel["platform"];
  session: string;
  appId: string | null;
  channelId: string | null;
  revision: number | null;
  expires: number;
  status: BotMessagingSetup["status"];
  url: string | null;
  quickConnect?: boolean;
  reactionsOnly?: boolean;
  ownerAgent?: boolean;
  scannerId?: string;
  credentials: ChannelCredentials | null;
  sender: ChannelMessage | null;
  code: string | null;
  challenge: string;
  attempts: number;
  abort: AbortController;
  connection: ChannelConnection | null;
};
type Active = {
  revision: number;
  reactionPermissionMissing?: boolean;
  abort: AbortController;
  connection: ChannelConnection | null;
  status: "connecting" | "failed" | "online";
};

export const makeChannelSetup = Effect.fn("ChannelSetup.make")(function* (options: {
  profiles: Pick<BotProfiles["Service"], "requireActive" | "readEnabled">;
  transports: Partial<Record<BotMessagingChannel["platform"], ChannelTransport>>;
  notify: Effect.Effect<void>;
  onReady?: Effect.Effect<void>;
  receive: (
    channelId: string,
    revision: number,
    message: ChannelMessage,
  ) => Effect.Effect<void, BotError>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const sources = yield* makeTidySources;
  const scope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const candidates = new Map<string, Candidate>();
  const expired = new Map<string, { setup: BotMessagingSetup; seen: boolean }>();
  const active = new Map<string, Active>();
  const closing = new Map<string, string>();
  const closeCandidate = (c: Candidate) => {
    candidates.delete(c.id);
    c.abort.abort();
    c.connection?.close();
    c.code = null;
    c.credentials = null;
  };
  const closeActive = (id: string) => {
    const a = active.get(id);
    active.delete(id);
    a?.abort.abort();
    a?.connection?.close();
  };
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const c of candidates.values()) closeCandidate(c);
      for (const id of active.keys()) closeActive(id);
    }),
  );
  const changed = options.notify.pipe(Effect.ignore);
  const owner = Effect.fn("ChannelSetup.owner")(function* (session: string) {
    if (!(yield* sources.authorized(session))) return yield* forbidden;
  });
  const clean = Effect.fn("ChannelSetup.clean")(function* () {
    let removed = false;
    for (const c of candidates.values()) {
      const authorized = yield* sources.authorized(c.session);
      if (c.expires <= (yield* Clock.currentTimeMillis) || !authorized) {
        if (authorized) {
          if (expired.size >= maxCandidates) expired.delete(expired.keys().next().value ?? "");
          expired.set(c.session, {
            seen: false,
            setup: {
              id: c.id,
              botId: c.botId,
              platform: c.platform,
              appId: c.appId,
              status: "expired",
              url: null,
              expiresAt: DateTime.formatIso(DateTime.makeUnsafe(c.expires)),
              challenge: "expired",
              sender: null,
              channelId: c.channelId,
              ...(c.reactionsOnly ? { reactionsOnly: true as const } : {}),
            },
          });
        }
        closeCandidate(c);
        removed = true;
        yield* changed;
      }
    }
    return removed;
  });
  const valid = Effect.fn("ChannelSetup.valid")(function* (c: Candidate) {
    return (
      candidates.get(c.id) === c &&
      c.expires > (yield* Clock.currentTimeMillis) &&
      (yield* sources.authorized(c.session)) &&
      (yield* options.profiles.requireActive(c.botId).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      ))
    );
  });
  const cleanupSecrets = Effect.fn("ChannelSetup.cleanupSecrets")(function* () {
    const rows = yield* sql<{
      id: string;
    }>`SELECT s.id FROM bot_im_secrets s LEFT JOIN bot_im_channels c ON c.id = s.id AND c.removed = 0 WHERE c.id IS NULL`;
    for (const row of rows) {
      yield* secrets.remove(`bot-im-${row.id}`);
      yield* sql`DELETE FROM bot_im_secrets WHERE id = ${row.id}`;
    }
  });
  const currentRow = (id: string) =>
    sql<Row>`SELECT * FROM bot_im_channels WHERE id = ${id} AND removed = 0`;
  const bind = Effect.fn("ChannelSetup.bind")(function* (
    c: Candidate,
    sender: Pick<ChannelMessage, "senderId" | "chatId" | "tenantId">,
    since: number,
  ) {
    if (!c.credentials || !c.appId || c.channelId) return yield* conflict;
    const id = NodeCrypto.randomUUID();
    const { secret, appId } = c.credentials;
    yield* sql`INSERT INTO bot_im_secrets (id) VALUES (${id})`;
    const persisted = yield* Effect.gen(function* () {
      yield* secrets.create(`bot-im-${id}`, new TextEncoder().encode(secret));
      const [inserted] = yield* sql.withTransaction(
        Effect.gen(function* () {
          if (!(yield* valid(c))) return [];
          return yield* sql<{ revision: number }>`
            INSERT INTO bot_im_channels (id, bot_id, platform, app_id, tenant_id, sender_id, chat_id, verified_at, accept_after, owner_agent)
            SELECT ${id}, ${c.botId}, ${c.platform}, ${appId}, ${sender.tenantId}, ${sender.senderId}, ${sender.chatId},
              ${sender.tenantId ? since : 0}, ${since}, ${Number(!!c.ownerAgent)}
            WHERE EXISTS (SELECT 1 FROM bot_profiles b WHERE b.id = ${c.botId} AND b.paused = 0 AND b.archived_at IS NULL AND b.deleted_at IS NULL)
            RETURNING revision`;
        }),
      );
      if (!inserted) return yield* conflict;
      return { id, revision: inserted.revision };
    }).pipe(Effect.result);
    if (persisted._tag === "Failure") {
      const removed = yield* secrets.remove(`bot-im-${id}`).pipe(Effect.result);
      if (removed._tag === "Success") yield* sql`DELETE FROM bot_im_secrets WHERE id = ${id}`;
      return yield* persisted.failure;
    }
    return persisted.success;
  });
  const receiveActive = Effect.fn("ChannelSetup.receiveActive")(
    function* (id: string, a: Active, message: ChannelMessage) {
      if (active.get(id) !== a || a.abort.signal.aborted || message.topicId) return;
      const [latest] = yield* currentRow(id);
      if (
        !latest ||
        !latest.enabled ||
        latest.revision !== a.revision ||
        (latest.tenant_id
          ? message.tenantId !== latest.tenant_id
          : latest.platform !== "feishu" ||
            message.group ||
            latest.sender_id !== message.senderId ||
            latest.chat_id !== message.chatId) ||
        !(yield* options.profiles.readEnabled)
      )
        return;
      yield* options.profiles.requireActive(latest.bot_id);
      if (active.get(id) !== a || a.abort.signal.aborted) return;
      yield* options.receive(id, a.revision, message);
    },
    Effect.mapError(() => unavailable),
  );
  function activeStatus(id: string, a: Active, state: Active["status"]) {
    if (active.get(id) !== a || a.abort.signal.aborted) return;
    a.status = state;
    void run(changed);
    if (state === "online" && a.connection) void run(options.onReady ?? Effect.void);
  }
  const candidateReceive = Effect.fn("ChannelSetup.candidateReceive")(
    function* (c: Candidate, message: ChannelMessage) {
      const delivery = yield* lock.withPermit(
        Effect.gen(function* () {
          if (
            !(yield* valid(c)) ||
            message.group ||
            message.topicId ||
            c.sender ||
            c.status !== "waiting" ||
            message.text.trim() !== c.challenge
          )
            return null;
          if (c.channelId) {
            const [row] = yield* currentRow(c.channelId);
            if (
              !row ||
              row.revision !== c.revision ||
              row.tenant_id !== message.tenantId ||
              row.sender_id !== message.senderId ||
              row.chat_id !== message.chatId
            )
              return null;
          }
          if (!message.tenantId || !message.senderId || !message.chatId || !c.connection)
            return null;
          c.sender = message;
          return {
            connection: c.connection,
            code: NodeCrypto.randomInt(0, 1_000_000).toString().padStart(6, "0"),
            challenge: c.challenge,
          };
        }),
      );
      if (!delivery) return;
      const result = yield* Effect.tryPromise({
        try: (signal) =>
          delivery.connection.send(
            message.chatId,
            challengeText + delivery.code,
            NodeCrypto.randomUUID(),
            {
              signal,
              receiver: { senderId: message.senderId, group: false },
              authorize: () =>
                run(
                  lock.withPermit(
                    Effect.gen(function* () {
                      return (
                        (yield* valid(c)) &&
                        c.sender === message &&
                        c.challenge === delivery.challenge
                      );
                    }),
                  ),
                ),
            },
          ),
        catch: () => unavailable,
      }).pipe(Effect.timeout("5 seconds"), Effect.result);
      yield* lock.withPermit(
        Effect.gen(function* () {
          if (
            candidates.get(c.id) !== c ||
            c.sender !== message ||
            c.challenge !== delivery.challenge
          )
            return;
          if (!(yield* valid(c))) return;
          if (result._tag === "Failure") {
            c.sender = null;
            c.code = null;
            c.status = "failed";
          } else {
            c.code = delivery.code;
            c.status = "confirm";
          }
          yield* changed;
        }),
      );
    },
    Effect.mapError(() => unavailable),
  );
  const connectCandidate = Effect.fn("ChannelSetup.connectCandidate")(
    function* (c: Candidate) {
      const transport = options.transports[c.platform];
      if (!transport || !c.credentials) return yield* unavailable;
      const scanner = c.scannerId;
      let live: { id: string; channel: Active } | undefined;
      let welcoming: Promise<void> | undefined;
      let status: Active["status"] = "connecting";
      const connection = yield* Effect.tryPromise({
        try: () =>
          transport.connect({
            credentials: c.credentials!,
            signal: c.abort.signal,
            receive: async (message) => {
              // Keep the same socket during activation: a fast reply can beat the HTTP receipt.
              if (welcoming && message.senderId === scanner) await welcoming;
              if (live) return run(receiveActive(live.id, live.channel, message));
              return run(candidateReceive(c, message));
            },
            status: (state) => {
              status = state;
              if (live) return activeStatus(live.id, live.channel, state);
              if (candidates.get(c.id) === c && !c.abort.signal.aborted && state === "failed") {
                c.status = "failed";
                void run(changed);
              }
            },
          }),
        catch: () => unavailable,
      });
      const welcome = connection.welcome;
      const start = yield* lock.withPermit(
        Effect.gen(function* () {
          if (!(yield* valid(c))) {
            connection.close();
            return false;
          }
          c.connection = connection;
          const quick = !!scanner && !!welcome && c.status === "connecting";
          if (!quick) c.status = "waiting";
          yield* changed;
          return quick;
        }),
      );
      if (!start || !scanner || !welcome) return;
      const challenge = c.challenge;
      const current = () =>
        c.connection === connection && c.status === "connecting" && c.challenge === challenge;
      const ready = Promise.withResolvers<void>();
      welcoming = ready.promise;
      yield* Effect.gen(function* () {
        const since = yield* Clock.currentTimeMillis;
        const receipt = yield* Effect.tryPromise({
          try: (signal) =>
            welcome(
              scanner,
              c.ownerAgent
                ? "已连接 Work Hub。本人私聊将使用 Bot 当前的 Agent，可能产生费用。发送 /model 查看模型，审批请回 Work Hub。"
                : "已连接 Work Hub。发送「帮助」可查看可用命令。",
              c.id,
              {
                signal,
                authorize: () =>
                  run(
                    lock.withPermit(
                      valid(c).pipe(Effect.map((authorized) => authorized && current())),
                    ),
                  ),
              },
            ),
          catch: () => unavailable,
        }).pipe(Effect.timeout("10 seconds"), Effect.result);
        yield* lock.withPermit(
          Effect.gen(function* () {
            if (!current() || !(yield* valid(c))) return;
            if (receipt._tag === "Failure" || !receipt.success.chatId) {
              c.status = "waiting";
              yield* changed;
              return;
            }
            // The outbound sender tenant is the app's. Only the scanner's inbound DM establishes theirs.
            const { id, revision } = yield* bind(
              c,
              {
                senderId: scanner,
                chatId: receipt.success.chatId,
                tenantId: "",
              },
              since,
            );
            const channel: Active = { revision, abort: c.abort, connection, status };
            live = { id, channel };
            active.set(id, channel);
            if (channel.status === "online") yield* options.onReady ?? Effect.void;
            candidates.delete(c.id);
            c.credentials = null;
            c.connection = null;
            yield* changed;
          }),
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            welcoming = undefined;
            ready.resolve();
          }),
        ),
      );
    },
    (effect, c) =>
      effect.pipe(
        Effect.catch(() =>
          lock.withPermit(
            Effect.sync(() => {
              if (candidates.get(c.id) === c) {
                c.url = null;
                c.status = "failed";
                void run(changed);
              }
            }),
          ),
        ),
      ),
  );
  const startCandidate = Effect.fn("ChannelSetup.startCandidate")(
    function* (c: Candidate) {
      const transport = options.transports[c.platform];
      if (!transport) return yield* unavailable;
      if (!c.credentials) {
        if (!transport.register) return yield* unavailable;
        const credentials = yield* Effect.tryPromise({
          try: () =>
            transport.register!({
              ...(c.appId ? { appId: c.appId } : {}),
              ...(c.quickConnect ? { quickConnect: true } : {}),
              ...(c.reactionsOnly ? { reactionsOnly: true } : {}),
              signal: c.abort.signal,
              onCode: (url, seconds) => {
                if (
                  candidates.get(c.id) === c &&
                  !c.abort.signal.aborted &&
                  c.status === "authorizing"
                ) {
                  c.url = url;
                  void run(
                    Clock.currentTimeMillis.pipe(
                      Effect.flatMap((now) =>
                        Effect.sync(() => {
                          if (candidates.get(c.id) === c && !c.abort.signal.aborted)
                            c.expires = Math.min(c.expires, now + Math.max(0, seconds) * 1000);
                        }),
                      ),
                      Effect.andThen(changed),
                    ),
                  );
                }
              },
            }),
          catch: () => unavailable,
        });
        c.url = null;
        const accepted = yield* lock.withPermit(
          Effect.gen(function* () {
            if (!(yield* valid(c)) || (c.appId && c.appId !== credentials.appId)) return false;
            // An incremental permission grant must never replace the channel credentials or owner.
            if (c.reactionsOnly && c.channelId) {
              const [row] = yield* currentRow(c.channelId);
              if (
                !row ||
                !row.enabled ||
                row.revision !== c.revision ||
                row.app_id !== credentials.appId
              )
                return yield* conflict;
              const live = active.get(c.channelId);
              if (live) live.reactionPermissionMissing = false;
              closeCandidate(c);
              yield* changed;
              return false;
            }
            const [existing] =
              yield* sql<Row>`SELECT * FROM bot_im_channels WHERE platform = ${c.platform} AND app_id = ${credentials.appId} AND removed = 0`;
            if (
              existing ||
              [...candidates.values()].some(
                (other) =>
                  other !== c && other.platform === c.platform && other.appId === credentials.appId,
              )
            ) {
              c.status = "conflict";
              yield* changed;
              return false;
            }
            c.appId = credentials.appId;
            c.credentials = { appId: credentials.appId, secret: credentials.secret };
            if (c.quickConnect && credentials.scannerId) c.scannerId = credentials.scannerId;
            c.status = "connecting";
            yield* changed;
            return true;
          }),
        );
        if (!accepted) return;
      }
      yield* connectCandidate(c);
    },
    (effect, c) =>
      effect.pipe(
        Effect.catch(() =>
          lock.withPermit(
            Effect.sync(() => {
              if (candidates.get(c.id) === c) {
                c.url = null;
                c.status = "failed";
                void run(changed);
              }
            }),
          ),
        ),
      ),
  );
  const startActive = Effect.fn("ChannelSetup.startActive")(function* (
    row: Row,
    credentials: ChannelCredentials,
    a: Active,
  ) {
    const transport = options.transports[row.platform];
    if (!transport || active.get(row.id) !== a || a.abort.signal.aborted) return;
    yield* Effect.tryPromise({
      try: () =>
        transport.connect({
          credentials,
          receive: (message) => run(receiveActive(row.id, a, message)),
          signal: a.abort.signal,
          status: (state) => activeStatus(row.id, a, state),
        }),
      catch: () => unavailable,
    }).pipe(
      Effect.match({
        onFailure: () => {
          if (active.get(row.id) === a) {
            a.status = "failed";
            void run(changed);
          }
        },
        onSuccess: (connection) => {
          if (active.get(row.id) !== a || a.abort.signal.aborted) connection.close();
          else {
            a.connection = connection;
            if (a.status === "online") void run(options.onReady ?? Effect.void);
          }
        },
      }),
    );
  });
  const refreshLocked = Effect.fn("ChannelSetup.refreshLocked")(function* () {
    yield* clean();
    yield* cleanupSecrets();
    const enabled = yield* options.profiles.readEnabled;
    const rows =
      yield* sql<Row>`SELECT c.* FROM bot_im_channels c JOIN bot_profiles b ON b.id = c.bot_id WHERE c.removed = 0 AND c.enabled = 1 AND b.deleted_at IS NULL AND b.archived_at IS NULL AND b.paused = 0`;
    const wanted = new Map((enabled ? rows : []).map((row) => [row.id, row]));
    for (const [id, a] of active)
      if (!wanted.has(id) || wanted.get(id)?.revision !== a.revision) closeActive(id);
    for (const row of wanted.values()) {
      if (
        active.has(row.id) ||
        [...candidates.values()].some((c) => c.channelId === row.id && !c.reactionsOnly)
      )
        continue;
      const secret = yield* secrets.get(`bot-im-${row.id}`);
      if (Option.isNone(secret)) continue;
      const credentials = { appId: row.app_id, secret: new TextDecoder().decode(secret.value) };
      const a: Active = {
        revision: row.revision,
        abort: makeAbort(),
        connection: null,
        status: "connecting",
      };
      active.set(row.id, a);
      yield* startActive(row, credentials, a).pipe(Effect.forkIn(scope));
    }
  });
  const refresh = lock.withPermit(refreshLocked()).pipe(Effect.mapError(sanitize));
  const beginClose = (id: string, revision: number, session: string) =>
    lock
      .withPermit(
        Effect.gen(function* () {
          yield* owner(session);
          const [row] = yield* currentRow(id);
          if (!row || row.revision !== revision || closing.has(id)) return yield* conflict;
          closing.set(id, session);
        }),
      )
      .pipe(Effect.mapError(sanitize));
  const withClosing = <A, E, R>(
    input: { channelId: string; revision: number },
    session: string,
    effect: Effect.Effect<A, E, R>,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      beginClose(input.channelId, input.revision, session).pipe(
        Effect.andThen(
          restore(effect).pipe(Effect.ensuring(Effect.sync(() => closing.delete(input.channelId)))),
        ),
      ),
    );
  yield* Effect.sleep("5 seconds").pipe(
    Effect.andThen(Effect.suspend(() => (candidates.size > 0 ? refresh : Effect.void))),
    Effect.ignore,
    Effect.forever,
    Effect.forkIn(scope),
  );
  const command = (input: BotMessagingInput, session: string) =>
    lock
      .withPermit(
        Effect.gen(function* () {
          yield* owner(session);
          if (yield* clean()) yield* refreshLocked();
          if (input.action === "begin") {
            yield* options.profiles.requireActive(input.botId);
            if (
              !options.transports[input.platform] ||
              (!!input.secret && !input.appId) ||
              (input.quickConnect && (input.platform !== "feishu" || input.appId || input.secret))
            )
              return yield* error("invalid", "Invalid messaging credentials.");
            if (
              candidates.size >= maxCandidates ||
              [...candidates.values()].some(
                (c) =>
                  c.session === session ||
                  c.botId === input.botId ||
                  (input.appId && c.platform === input.platform && c.appId === input.appId),
              )
            )
              return yield* conflict;
            if (input.appId) {
              const [row] =
                yield* sql<Row>`SELECT * FROM bot_im_channels WHERE platform = ${input.platform} AND app_id = ${input.appId} AND removed = 0`;
              if (row) return yield* conflict;
            }
            expired.delete(session);
            const c: Candidate = {
              id: NodeCrypto.randomUUID(),
              botId: input.botId,
              platform: input.platform,
              session,
              appId: input.appId ?? null,
              quickConnect: !!input.quickConnect,
              ownerAgent: !!input.ownerAgent,
              channelId: null,
              revision: null,
              expires: (yield* Clock.currentTimeMillis) + ttl,
              status: input.secret ? "connecting" : "authorizing",
              url: null,
              credentials:
                input.appId && input.secret ? { appId: input.appId, secret: input.secret } : null,
              sender: null,
              code: null,
              challenge: `WH-${NodeCrypto.randomBytes(12).toString("hex")}`,
              attempts: 0,
              abort: makeAbort(),
              connection: null,
            };
            candidates.set(c.id, c);
            yield* startCandidate(c).pipe(Effect.forkIn(scope));
            yield* changed;
            return;
          }
          if (input.action === "cancel" || input.action === "reset" || input.action === "confirm") {
            const c = candidates.get(input.setupId);
            if (
              !c &&
              input.action === "cancel" &&
              expired.get(session)?.setup.id === input.setupId
            ) {
              expired.delete(session);
              yield* changed;
              return;
            }
            if (!c || c.session !== session || !(yield* valid(c))) return yield* forbidden;
            if (input.action === "reset") {
              if (c.reactionsOnly) return yield* conflict;
              c.url = null;
              c.challenge = `WH-${NodeCrypto.randomBytes(12).toString("hex")}`;
              c.code = null;
              c.sender = null;
              c.attempts = 0;
              c.expires = (yield* Clock.currentTimeMillis) + ttl;
              c.status = c.connection ? "waiting" : c.credentials ? "connecting" : "authorizing";
              if (!c.connection) {
                c.abort.abort();
                const next = { ...c, abort: makeAbort() };
                candidates.set(c.id, next);
                yield* startCandidate(next).pipe(Effect.forkIn(scope));
              }
              yield* changed;
              return;
            }
            if (input.action === "cancel") {
              closeCandidate(c);
              yield* refreshLocked();
              yield* changed;
              return;
            }
            if (input.action !== "confirm") return yield* conflict;
            if (c.status !== "confirm" || !c.code || !c.sender || !c.credentials || !c.appId)
              return yield* conflict;
            if (input.code !== c.code) {
              c.attempts++;
              if (c.attempts >= maxAttempts) closeCandidate(c);
              yield* changed;
              return yield* forbidden;
            }
            c.code = null;
            const sender = c.sender;
            if (c.channelId) {
              const [updated] = yield* sql.withTransaction(
                Effect.gen(function* () {
                  if (!(yield* valid(c))) return [];
                  return yield* sql<{
                    id: string;
                  }>`UPDATE bot_im_channels SET verified_at = ${yield* Clock.currentTimeMillis} WHERE id = ${c.channelId} AND revision = ${c.revision} AND removed = 0 AND tenant_id = ${sender.tenantId} AND sender_id = ${sender.senderId} AND chat_id = ${sender.chatId} AND EXISTS (SELECT 1 FROM bot_profiles b WHERE b.id = bot_im_channels.bot_id AND b.paused = 0 AND b.archived_at IS NULL AND b.deleted_at IS NULL) RETURNING id`;
                }),
              );
              if (!updated) return yield* conflict;
            } else {
              yield* bind(c, sender, yield* Clock.currentTimeMillis);
            }
            closeCandidate(c);
            yield* refreshLocked();
            yield* changed;
            return;
          }
          if (input.action === "read" || input.action === "configure" || input.action === "resend")
            return yield* error("invalid", "Unsupported messaging command.");
          if (!("channelId" in input)) return yield* conflict;
          const [row] = yield* currentRow(input.channelId);
          if (!row || row.revision !== input.revision) return yield* conflict;
          if (input.action === "test" || input.action === "authorize-reactions") {
            if (!row.tenant_id) return yield* forbidden;
            const reactionsOnly = input.action === "authorize-reactions";
            if (reactionsOnly && (row.platform !== "feishu" || !row.owner_agent || !row.enabled))
              return yield* forbidden;
            yield* options.profiles.requireActive(row.bot_id);
            if (
              candidates.size >= maxCandidates ||
              [...candidates.values()].some(
                (c) => c.session === session || c.botId === row.bot_id || c.channelId === row.id,
              )
            )
              return yield* conflict;
            let credentials: ChannelCredentials | null = null;
            if (!reactionsOnly) {
              const secret = yield* secrets.get(`bot-im-${row.id}`);
              if (Option.isNone(secret)) return yield* unavailable;
              credentials = { appId: row.app_id, secret: new TextDecoder().decode(secret.value) };
              closeActive(row.id);
            }
            expired.delete(session);
            const c: Candidate = {
              id: NodeCrypto.randomUUID(),
              botId: row.bot_id,
              platform: row.platform,
              session,
              appId: row.app_id,
              channelId: row.id,
              revision: row.revision,
              expires: (yield* Clock.currentTimeMillis) + ttl,
              status: reactionsOnly ? "authorizing" : "connecting",
              url: null,
              reactionsOnly,
              credentials,
              sender: null,
              code: null,
              challenge: `WH-${NodeCrypto.randomBytes(12).toString("hex")}`,
              attempts: 0,
              abort: makeAbort(),
              connection: null,
            };
            candidates.set(c.id, c);
            yield* startCandidate(c).pipe(Effect.forkIn(scope));
            yield* changed;
            return;
          }
          for (const c of candidates.values()) if (c.channelId === row.id) closeCandidate(c);
          closeActive(row.id);
          if (input.action === "enable") {
            yield* options.profiles.requireActive(row.bot_id);
            yield* sql`UPDATE bot_im_channels SET enabled = 1, revision = revision + 1 WHERE id = ${row.id} AND revision = ${row.revision}`;
          }
          if (input.action === "disable")
            yield* sql`UPDATE bot_im_channels SET enabled = 0, revision = revision + 1 WHERE id = ${row.id} AND revision = ${row.revision}`;
          if (input.action === "remove")
            yield* sql`UPDATE bot_im_channels SET enabled = 0, removed = 1, revision = revision + 1 WHERE id = ${row.id} AND revision = ${row.revision}`;
          yield* refreshLocked();
          yield* changed;
        }),
      )
      .pipe(Effect.mapError(sanitize));
  const snapshot = (session: string) =>
    lock
      .withPermit(
        Effect.gen(function* () {
          if (yield* clean()) yield* refreshLocked();
          if (!(yield* sources.authorized(session))) return null;
          const c = [...candidates.values()].find((candidate) => candidate.session === session);
          if (!c) {
            const item = expired.get(session);
            if (!item || item.seen) return null;
            item.seen = true;
            return item.setup;
          }
          return {
            id: c.id,
            botId: c.botId,
            platform: c.platform,
            appId: c.appId,
            status: c.status,
            url: c.url,
            expiresAt: DateTime.formatIso(DateTime.makeUnsafe(c.expires)),
            challenge: c.challenge,
            sender: c.sender ? `•••${c.sender.senderId.slice(-4)}` : null,
            channelId: c.channelId,
            ...(c.reactionsOnly ? { reactionsOnly: true as const } : {}),
          } satisfies BotMessagingSetup;
        }),
      )
      .pipe(Effect.orElseSucceed(() => null));
  const connectionFor = (id: string, revision: number, chatId: string, routeId: string | null) =>
    lock.withPermit(
      Effect.gen(function* () {
        const [row] = yield* currentRow(id);
        const a = active.get(id);
        if (
          !row ||
          !row.enabled ||
          !row.tenant_id ||
          row.revision !== revision ||
          (!routeId && row.chat_id !== chatId) ||
          !a ||
          a.revision !== revision ||
          !a.connection ||
          a.abort.signal.aborted ||
          !(yield* options.profiles.readEnabled)
        )
          return yield* forbidden;
        yield* options.profiles.requireActive(row.bot_id);
        if (active.get(id) !== a || a.abort.signal.aborted) return yield* forbidden;
        if (!routeId)
          return { connection: a.connection, receiver: { senderId: row.sender_id, group: false } };
        const now = yield* Clock.currentTimeMillis;
        const [route] = yield* sql<{
          sender_id: string;
          is_group: number;
        }>`SELECT sender_id,is_group FROM bot_im_allowed WHERE id=${routeId} AND channel_id=${id} AND chat_id=${chatId} AND (expires_at=0 OR expires_at>${now})`;
        if (!route) return yield* forbidden;
        return {
          connection: a.connection,
          receiver: { senderId: route.sender_id, group: Boolean(route.is_group) },
        };
      }),
    );
  const send = (
    id: string,
    revision: number,
    chatId: string,
    text: string,
    uuid: string,
    routeId: string | null = null,
  ) =>
    connectionFor(id, revision, chatId, routeId).pipe(
      Effect.flatMap(({ connection, receiver }) =>
        Effect.tryPromise({
          try: (signal) =>
            connection.send(chatId, text, uuid, {
              signal,
              receiver,
              authorize: () =>
                run(
                  connectionFor(id, revision, chatId, routeId).pipe(
                    Effect.flatMap((candidate) =>
                      candidate.connection !== connection ||
                      candidate.receiver.senderId !== receiver.senderId ||
                      candidate.receiver.group !== receiver.group
                        ? Effect.succeed(false)
                        : sql`SELECT 1 FROM bot_im_outbox o JOIN bot_im_sendable d ON d.id=o.id
                            WHERE o.id=${uuid} AND o.channel_id=${id} AND o.revision=${revision}
                              AND o.route_id IS ${routeId} AND o.state='sending'`.pipe(
                            Effect.map((rows) => rows.length === 1),
                          ),
                    ),
                    Effect.orElseSucceed(() => false),
                  ),
                ),
            }),
          catch: () => unavailable,
        }).pipe(Effect.timeout("5 seconds")),
      ),
      Effect.mapError(sanitize),
    );
  const react = Effect.fn("ChannelSetup.react")(function* (
    target: {
      channel_id: string;
      revision: number;
      chat_id: string;
      sender_id: string;
      event_id: string;
    },
    change: Parameters<NonNullable<ChannelConnection["react"]>>[1],
    authorized: Effect.Effect<boolean, BotError>,
  ) {
    if (!("remove" in change) && closing.has(target.channel_id)) return yield* forbidden;
    const current = connectionFor(target.channel_id, target.revision, target.chat_id, null);
    const { connection, receiver } = yield* current;
    const apply = connection.react;
    if (!apply || receiver.senderId !== target.sender_id) return yield* forbidden;
    const permission = (missing: boolean) =>
      Effect.suspend(() => {
        const live = active.get(target.channel_id);
        if (!live || live.connection !== connection || !!live.reactionPermissionMissing === missing)
          return Effect.void;
        live.reactionPermissionMissing = missing;
        return changed;
      });
    return yield* Effect.tryPromise({
      try: (signal) =>
        apply(target.event_id, change, {
          signal,
          authorize: () =>
            run(
              current.pipe(
                Effect.flatMap((latest) =>
                  latest.connection === connection &&
                  latest.receiver.senderId === target.sender_id &&
                  ("remove" in change || !closing.has(target.channel_id))
                    ? Effect.gen(function* () {
                        const session = closing.get(target.channel_id);
                        if (session && !(yield* sources.authorized(session))) return false;
                        return yield* authorized;
                      })
                    : Effect.succeed(false),
                ),
                Effect.orElseSucceed(() => false),
              ),
            ),
        }),
      catch: (cause) => (isReactionError(cause) ? cause : unavailable),
    }).pipe(
      Effect.timeout("8 seconds"),
      Effect.tap(() => permission(false)),
      Effect.tapError((error) =>
        isReactionError(error) && error.reason === "permission" ? permission(true) : Effect.void,
      ),
      Effect.tapError((error) =>
        Effect.annotateCurrentSpan({
          "reaction.failure": isReactionError(error) ? error.reason : "unavailable",
          ...(isReactionError(error) && error.code !== undefined
            ? { "reaction.code": error.code }
            : {}),
        }),
      ),
    );
  }, Effect.mapError(sanitize));
  const download = Effect.fn("ChannelSetup.download")(function* (
    id: string,
    revision: number,
    chatId: string,
    messageId: string,
    media: NonNullable<ChannelMessage["media"]>,
  ) {
    const { connection } = yield* connectionFor(id, revision, chatId, null);
    const download = connection.download;
    if (!download) return yield* forbidden;
    return yield* Effect.tryPromise({
      try: (signal) => download(messageId, media, signal),
      catch: () => unavailable,
    }).pipe(Effect.timeout("12 seconds"));
  }, Effect.mapError(sanitize));
  return {
    download,
    withClosing,
    react,
    command,
    snapshot,
    status: (id: string) => {
      const a = active.get(id);
      return a?.status === "online" && !a.connection ? "connecting" : (a?.status ?? "failed");
    },
    reactionPermissionMissing: (id: string) => active.get(id)?.reactionPermissionMissing === true,
    send,
    refresh,
  };
});
