// @effect-diagnostics nodeBuiltinImport:off - setup identifiers and challenges require unpredictable values.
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
  abort: AbortController;
  connection: ChannelConnection | null;
  status: "connecting" | "failed" | "online";
};

export const makeChannelSetup = Effect.fn("ChannelSetup.make")(function* (options: {
  profiles: Pick<BotProfiles["Service"], "requireActive" | "readEnabled">;
  transports: Partial<Record<BotMessagingChannel["platform"], ChannelTransport>>;
  notify: Effect.Effect<void>;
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
      const connection = yield* Effect.tryPromise({
        try: () =>
          transport.connect({
            credentials: c.credentials!,
            signal: c.abort.signal,
            receive: (message) => run(candidateReceive(c, message)),
            status: (state) => {
              if (candidates.get(c.id) === c && !c.abort.signal.aborted && state === "failed") {
                c.status = "failed";
                void run(changed);
              }
            },
          }),
        catch: () => unavailable,
      });
      yield* lock.withPermit(
        Effect.gen(function* () {
          if (!(yield* valid(c))) {
            connection.close();
            return;
          }
          c.connection = connection;
          c.status = "waiting";
          yield* changed;
        }),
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
            c.credentials = credentials;
            c.status = "connecting";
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
    const receive = (message: ChannelMessage) =>
      run(
        Effect.gen(function* () {
          if (
            active.get(row.id) !== a ||
            a.abort.signal.aborted ||
            message.topicId ||
            message.tenantId !== row.tenant_id
          )
            return;
          const [latest] = yield* currentRow(row.id);
          if (
            !latest ||
            !latest.enabled ||
            latest.revision !== a.revision ||
            !(yield* options.profiles.readEnabled)
          )
            return;
          yield* options.profiles.requireActive(latest.bot_id);
          if (active.get(row.id) !== a || a.abort.signal.aborted) return;
          yield* options.receive(row.id, a.revision, message);
        }).pipe(Effect.mapError(() => unavailable)),
      );
    yield* Effect.tryPromise({
      try: () =>
        transport.connect({
          credentials,
          receive,
          signal: a.abort.signal,
          status: (state) => {
            if (active.get(row.id) === a && !a.abort.signal.aborted) {
              a.status = state;
              void run(changed);
            }
          },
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
          else a.connection = connection;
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
      if (active.has(row.id) || [...candidates.values()].some((c) => c.channelId === row.id))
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
            if (!options.transports[input.platform] || (!!input.secret && !input.appId))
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
            const credentials = c.credentials;
            const appId = c.appId;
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
              const id = NodeCrypto.randomUUID();
              yield* sql`INSERT INTO bot_im_secrets (id) VALUES (${id})`;
              const persisted = yield* Effect.gen(function* () {
                yield* secrets.create(`bot-im-${id}`, new TextEncoder().encode(credentials.secret));
                const [inserted] = yield* sql.withTransaction(
                  Effect.gen(function* () {
                    if (!(yield* valid(c))) return [];
                    return yield* sql<{
                      id: string;
                    }>`INSERT INTO bot_im_channels (id, bot_id, platform, app_id, tenant_id, sender_id, chat_id, verified_at) SELECT ${id}, ${c.botId}, ${c.platform}, ${appId}, ${sender.tenantId}, ${sender.senderId}, ${sender.chatId}, ${yield* Clock.currentTimeMillis} WHERE EXISTS (SELECT 1 FROM bot_profiles b WHERE b.id = ${c.botId} AND b.paused = 0 AND b.archived_at IS NULL AND b.deleted_at IS NULL) RETURNING id`;
                  }),
                );
                if (!inserted) return yield* conflict;
              }).pipe(Effect.result);
              if (persisted._tag === "Failure") {
                const removed = yield* secrets.remove(`bot-im-${id}`).pipe(Effect.result);
                if (removed._tag === "Success")
                  yield* sql`DELETE FROM bot_im_secrets WHERE id = ${id}`;
                return yield* persisted.failure;
              }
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
          if (input.action === "test") {
            yield* options.profiles.requireActive(row.bot_id);
            if (
              candidates.size >= maxCandidates ||
              [...candidates.values()].some(
                (c) => c.session === session || c.botId === row.bot_id || c.channelId === row.id,
              )
            )
              return yield* conflict;
            const secret = yield* secrets.get(`bot-im-${row.id}`);
            if (Option.isNone(secret)) return yield* unavailable;
            closeActive(row.id);
            const c: Candidate = {
              id: NodeCrypto.randomUUID(),
              botId: row.bot_id,
              platform: row.platform,
              session,
              appId: row.app_id,
              channelId: row.id,
              revision: row.revision,
              expires: (yield* Clock.currentTimeMillis) + ttl,
              status: "connecting",
              url: null,
              credentials: { appId: row.app_id, secret: new TextDecoder().decode(secret.value) },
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
    command,
    snapshot,
    status: (id: string) => active.get(id)?.status ?? "failed",
    send,
    refresh,
  };
});
