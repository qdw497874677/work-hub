// @effect-diagnostics nodeBuiltinImport:off -- Request IDs must be unguessable.
import * as NodeCrypto from "node:crypto";
import {
  BotError,
  BotRemoteOutgoing,
  BotRemotePacket,
  type BotId,
  type BotRemoteAction,
  type BotRemoteListing,
  type BotRemotePayload,
  type BotRemotePeer,
  type BotRemoteResponse,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type { BotCarrier } from "../personalCluster/botCarrier.ts";
import type { BotProfiles } from "./BotProfiles.ts";
import { remoteDigest } from "./BotRemoteDigest.ts";

type Action = Extract<BotRemoteAction, { type: "refresh" | "send" | "stop" | "accept" | "retry" }>;
type Row = {
  command_id: string;
  request_id: string;
  digest: string;
  peer_id: string;
  authority: string;
  source_bot_id: BotId;
  source_label: string;
  publication_id: string;
  target_bot_id: BotId;
  target_label: string;
  operation: "consult" | "delegate";
  text: string;
  acceptance: string | null;
  queue_if_offline: number;
  attempted: number;
  missing: number;
  created_at: string;
  state: string;
  thread_id: string | null;
  reply: string | null;
};
type TickRow = Row & { row_id: number };
type DirectoryRow = {
  peer_id: string;
  authority: string;
  publication_id: string;
  bot_id: BotId;
  label: string;
};
const error = (reason: BotError["reason"], detail: string) => new BotError({ reason, detail });
const unavailable = error("unavailable", "Remote Bot storage is unavailable.");
const conflict = error("conflict", "Remote Bot request does not match the original.");
const missing = error("not-found", "Remote Bot request not found.");
const peerUnavailable = error("unavailable", "The pinned remote device is unavailable.");
const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError(() => unavailable));
const payloadOf = (row: Row): BotRemotePayload => ({
  sourceBotId: row.source_bot_id,
  sourceLabel: row.source_label,
  publicationId: row.publication_id,
  operation: row.operation,
  text: row.text,
  acceptance: row.acceptance,
});
const decodeOutgoing = Schema.decodeUnknownEffect(BotRemoteOutgoing);
const encodePacket = Schema.encodeEffect(Schema.fromJsonString(BotRemotePacket));
const outgoing = (row: Row) =>
  decodeOutgoing({
    peerId: row.peer_id,
    authority: row.authority,
    requestId: row.request_id,
    digest: row.digest,
    ...payloadOf(row),
    targetBotId: row.target_bot_id,
    targetLabel: row.target_label,
    createdAt: row.created_at,
    state: row.state,
    canRetry: row.state === "uncertain" && row.missing === 1,
    threadId: row.thread_id,
    reply: row.reply,
  });

export const makeRemoteOutbox = Effect.fn("BotRemoteOutbox.make")(function* (deps: {
  profiles: Pick<BotProfiles["Service"], "withAdmission" | "requireActive">;
  carrier: BotCarrier;
  notify: Effect.Effect<void>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const tickLock = yield* Semaphore.make(1);
  let cursor = 0;
  const findPeer = (peerId: string, authority: string) =>
    deps.carrier.peers().find((peer) => peer.peerId === peerId && peer.authority === authority);
  const connected = (peerId: string, authority: string) => {
    const peer = findPeer(peerId, authority);
    return peer?.connected ? peer : undefined;
  };
  const lookup = Effect.fn("BotRemoteOutbox.lookup")(function* (requestId: string, digest: string) {
    const [row] = yield* database(
      sql<Row>`SELECT * FROM bot_remote_outbox WHERE request_id = ${requestId}`,
    );
    if (!row) return yield* missing;
    if (row.digest !== digest) return yield* conflict;
    return row;
  });
  const refresh = Effect.fn("BotRemoteOutbox.refresh")(function* (
    action: Extract<Action, { type: "refresh" }>,
  ) {
    const peer = connected(action.peerId, action.authority);
    if (!peer) return yield* peerUnavailable;
    const entries: BotRemoteListing[] = [];
    const cursors = new Set<string>();
    let cursor: string | null = null;
    do {
      const response: BotRemoteResponse = yield* deps.carrier.call(peer, {
        type: "directory",
        cursor,
      });
      if (response.type !== "directory" || entries.length + response.entries.length > 1024)
        return yield* error("invalid", "Invalid remote Bot directory.");
      entries.push(...response.entries);
      cursor = response.cursor;
      if (cursor !== null && cursors.has(cursor))
        return yield* error("invalid", "Invalid remote Bot directory cursor.");
      if (cursor !== null) cursors.add(cursor);
    } while (cursor !== null);
    if (!connected(action.peerId, action.authority)) return yield* peerUnavailable;
    if (new Set(entries.map((entry) => entry.publicationId)).size !== entries.length)
      return yield* error("invalid", "Invalid remote Bot directory.");
    const changed = yield* database(
      sql.withTransaction(
        Effect.gen(function* () {
          const current =
            yield* sql<DirectoryRow>`SELECT * FROM bot_remote_directory WHERE peer_id = ${action.peerId} ORDER BY publication_id`;
          const byId = new Map(entries.map((entry) => [entry.publicationId, entry]));
          if (
            current.length === entries.length &&
            current.every((row) => {
              const entry = byId.get(row.publication_id);
              return (
                row.authority === action.authority &&
                row.bot_id === entry?.botId &&
                row.label === entry?.label
              );
            })
          )
            return false;
          yield* sql`DELETE FROM bot_remote_directory WHERE peer_id = ${action.peerId}`;
          for (const entry of entries)
            yield* sql`INSERT INTO bot_remote_directory (peer_id, authority, publication_id, bot_id, label)
        VALUES (${action.peerId}, ${action.authority}, ${entry.publicationId}, ${entry.botId}, ${entry.label})`;
          return true;
        }),
      ),
    );
    if (changed) yield* deps.notify;
  });
  const send = Effect.fn("BotRemoteOutbox.send")(function* (
    action: Extract<Action, { type: "send" }>,
  ) {
    if (action.operation === "delegate" && !action.acceptance?.trim())
      return yield* error("invalid", "Delegation requires acceptance criteria.");
    const existing = yield* database(
      sql<Row>`SELECT * FROM bot_remote_outbox WHERE command_id = ${action.commandId}`,
    );
    if (existing[0]) {
      const row = existing[0];
      if (
        row.peer_id !== action.peerId ||
        row.authority !== action.authority ||
        row.source_bot_id !== action.sourceBotId ||
        row.publication_id !== action.publicationId ||
        row.operation !== action.operation ||
        row.text !== action.text ||
        row.acceptance !== action.acceptance ||
        Boolean(row.queue_if_offline) !== action.queueIfOffline
      )
        return yield* conflict;
      return;
    }
    const peer = findPeer(action.peerId, action.authority);
    if (!peer || (!peer.connected && !action.queueIfOffline)) return yield* peerUnavailable;
    const inserted = yield* deps.profiles.withAdmission(
      Effect.gen(function* () {
        const [raced] = yield* database(
          sql<Row>`SELECT * FROM bot_remote_outbox WHERE command_id = ${action.commandId}`,
        );
        if (raced) {
          if (
            raced.peer_id !== action.peerId ||
            raced.authority !== action.authority ||
            raced.source_bot_id !== action.sourceBotId ||
            raced.publication_id !== action.publicationId ||
            raced.operation !== action.operation ||
            raced.text !== action.text ||
            raced.acceptance !== action.acceptance ||
            Boolean(raced.queue_if_offline) !== action.queueIfOffline
          )
            return yield* conflict;
          return false;
        }
        const currentPeer = findPeer(action.peerId, action.authority);
        if (!currentPeer || (!currentPeer.connected && !action.queueIfOffline))
          return yield* peerUnavailable;
        const bot = yield* deps.profiles.requireActive(action.sourceBotId);
        const [listing] =
          yield* database(sql<DirectoryRow>`SELECT * FROM bot_remote_directory WHERE peer_id = ${action.peerId}
        AND authority = ${action.authority} AND publication_id = ${action.publicationId}`);
        if (!listing) return yield* error("not-found", "Refresh the remote Bot directory first.");
        const payload: BotRemotePayload = {
          sourceBotId: bot.id,
          sourceLabel: bot.displayName,
          publicationId: action.publicationId,
          operation: action.operation,
          text: action.text,
          acceptance: action.acceptance,
        };
        const requestId = NodeCrypto.randomUUID();
        const digest = remoteDigest(payload);
        const packet: BotRemotePacket = { type: "submit", requestId, digest, payload };
        const encoded = yield* encodePacket(packet).pipe(
          Effect.mapError(() => error("invalid", "Invalid remote Bot request.")),
        );
        if (Buffer.byteLength(encoded, "utf8") > 6 * 1024)
          return yield* error("invalid", "Remote Bot request is too large.");
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* database(sql`INSERT INTO bot_remote_outbox (command_id, request_id, digest, peer_id, authority, source_bot_id,
        source_label, publication_id, target_bot_id, target_label, operation, text, acceptance, queue_if_offline, created_at, state)
        VALUES (${action.commandId}, ${requestId}, ${digest}, ${action.peerId}, ${action.authority}, ${bot.id}, ${bot.displayName},
          ${action.publicationId}, ${listing.bot_id}, ${listing.label}, ${action.operation}, ${action.text}, ${action.acceptance},
          ${action.queueIfOffline ? 1 : 0}, ${now}, 'queued')`);
        return true;
      }),
    );
    if (inserted) yield* deps.notify;
  });
  const act = Effect.fn("BotRemoteOutbox.act")(function* (action: Action) {
    if (action.type === "refresh") return yield* refresh(action);
    if (action.type === "send") return yield* send(action);
    const row = yield* lookup(action.requestId, action.digest);
    let changed = false;
    if (action.type === "accept") {
      if ((row.state !== "completed" && row.state !== "accepted") || !row.reply?.trim())
        return yield* conflict;
      const updated = yield* database(
        sql<{
          request_id: string;
        }>`UPDATE bot_remote_outbox SET state = 'accepted' WHERE request_id = ${row.request_id} AND state = 'completed' AND reply IS NOT NULL AND length(trim(reply)) > 0 RETURNING request_id`,
      );
      changed = updated.length > 0;
      if (!changed && row.state === "completed") {
        const current = yield* lookup(action.requestId, action.digest);
        if (current.state !== "accepted" || !current.reply?.trim()) return yield* conflict;
      }
    } else if (action.type === "stop") {
      const updated = yield* database(sql<{
        request_id: string;
      }>`UPDATE bot_remote_outbox SET state = CASE WHEN attempted = 0 THEN 'stopped' ELSE 'stopping' END
        WHERE request_id = ${row.request_id} AND state IN ('queued', 'uncertain', 'pending', 'running', 'revoked-running') RETURNING request_id`);
      changed = updated.length > 0;
    } else {
      if (row.state !== "uncertain" || row.missing !== 1) return yield* conflict;
      changed = yield* deps.profiles.withAdmission(
        Effect.gen(function* () {
          yield* deps.profiles.requireActive(row.source_bot_id);
          const updated = yield* database(
            sql<{
              request_id: string;
            }>`UPDATE bot_remote_outbox SET state = 'queued', missing = 0 WHERE request_id = ${row.request_id} AND state = 'uncertain' AND missing = 1 RETURNING request_id`,
          );
          return updated.length > 0;
        }),
      );
    }
    if (changed) yield* deps.notify;
  });
  const read = Effect.gen(function* () {
    const directory = yield* database(
      sql<DirectoryRow>`SELECT * FROM bot_remote_directory ORDER BY label, publication_id`,
    );
    const active = yield* database(sql<Row>`SELECT * FROM bot_remote_outbox
      WHERE state IN ('queued', 'uncertain', 'pending', 'running', 'revoked-running', 'stopping') ORDER BY created_at DESC, request_id DESC`);
    const closed = yield* database(sql<Row>`SELECT * FROM bot_remote_outbox
      WHERE state NOT IN ('queued', 'uncertain', 'pending', 'running', 'revoked-running', 'stopping') ORDER BY created_at DESC, request_id DESC LIMIT 500`);
    return {
      directory: directory
        .filter((row) => findPeer(row.peer_id, row.authority) !== undefined)
        .map((row) => ({
          peerId: row.peer_id,
          authority: row.authority,
          publicationId: row.publication_id,
          botId: row.bot_id,
          label: row.label,
        })),
      outgoing: yield* database(Effect.forEach([...active, ...closed], outgoing)),
    };
  });
  const stopAll = Effect.fn("BotRemoteOutbox.stopAll")(function* (botId: BotId) {
    yield* database(sql`UPDATE bot_remote_outbox SET state = CASE WHEN attempted = 0 THEN 'stopped' ELSE 'stopping' END
      WHERE source_bot_id = ${botId} AND state IN ('queued', 'uncertain', 'pending', 'running', 'revoked-running', 'stopping')`);
  });
  const process = Effect.fn("BotRemoteOutbox.process")(function* (row: Row, peer: BotRemotePeer) {
    let packet: BotRemotePacket;
    if (row.state === "queued") {
      const claimed = yield* deps.profiles.withAdmission(
        Effect.gen(function* () {
          const active = yield* deps.profiles.requireActive(row.source_bot_id).pipe(Effect.result);
          if (active._tag === "Failure") {
            if (active.failure.reason !== "unavailable") {
              const updated = yield* database(sql<{
                request_id: string;
              }>`UPDATE bot_remote_outbox SET state = CASE WHEN attempted = 0 THEN 'stopped' ELSE 'stopping' END
                WHERE request_id = ${row.request_id} AND state = 'queued' RETURNING request_id`);
              if (updated.length > 0) yield* deps.notify;
            }
            return false;
          }
          const updated = yield* database(sql<{
            request_id: string;
          }>`UPDATE bot_remote_outbox SET state = 'uncertain', attempted = 1
          WHERE request_id = ${row.request_id} AND state = 'queued' RETURNING request_id`);
          return updated.length > 0;
        }),
      );
      if (!claimed) return;
      yield* deps.notify;
      packet = {
        type: "submit",
        requestId: row.request_id,
        digest: row.digest,
        payload: payloadOf(row),
      };
    } else {
      packet = {
        type: row.state === "stopping" ? "stop" : "status",
        requestId: row.request_id,
        digest: row.digest,
      };
    }
    const result = yield* deps.carrier.call(peer, packet).pipe(Effect.result);
    if (result._tag === "Failure") return;
    const response = result.success;
    if (
      !connected(row.peer_id, row.authority) ||
      response.type !== "receipt" ||
      response.requestId !== row.request_id ||
      response.digest !== row.digest
    )
      return;
    if (response.state === "missing") {
      if (packet.type === "status") {
        const updated = yield* database(sql<{
          request_id: string;
        }>`UPDATE bot_remote_outbox SET missing = 1
        WHERE request_id = ${row.request_id} AND state = 'uncertain' AND missing = 0 RETURNING request_id`);
        if (updated.length > 0) yield* deps.notify;
      }
      return;
    }
    const state =
      row.state === "stopping" &&
      (response.state === "pending" ||
        response.state === "running" ||
        response.state === "revoked-running")
        ? "stopping"
        : response.state;
    const reply = response.state === "completed" ? response.reply : null;
    const threadId = response.state === "revoked-running" ? null : response.threadId;
    const updated = yield* database(sql<{
      request_id: string;
    }>`UPDATE bot_remote_outbox SET state = ${state}, missing = 0, reply = ${reply}, thread_id = ${threadId}
      WHERE request_id = ${row.request_id} AND state = ${row.state === "queued" ? "uncertain" : row.state}
        AND (state IS NOT ${state} OR missing != 0 OR reply IS NOT ${reply} OR thread_id IS NOT ${threadId}) RETURNING request_id`);
    if (updated.length > 0) yield* deps.notify;
  });
  const tick = tickLock.withPermit(
    Effect.gen(function* () {
      let rows = yield* database(sql<TickRow>`SELECT rowid AS row_id, * FROM bot_remote_outbox
        WHERE state IN ('queued', 'uncertain', 'pending', 'running', 'revoked-running', 'stopping') AND rowid > ${cursor} ORDER BY rowid LIMIT 8`);
      if (rows.length === 0 && cursor !== 0) {
        cursor = 0;
        rows = yield* database(sql<TickRow>`SELECT rowid AS row_id, * FROM bot_remote_outbox
          WHERE state IN ('queued', 'uncertain', 'pending', 'running', 'revoked-running', 'stopping') ORDER BY rowid LIMIT 8`);
      }
      yield* Effect.forEach(
        rows,
        (row) =>
          Effect.gen(function* () {
            const peer = connected(row.peer_id, row.authority);
            if (peer) yield* process(row, peer);
            else if (row.state === "queued" && row.queue_if_offline === 0) {
              const updated = yield* database(sql<{
                request_id: string;
              }>`UPDATE bot_remote_outbox SET state = 'uncertain', missing = CASE WHEN attempted = 0 THEN 1 ELSE 0 END
              WHERE request_id = ${row.request_id} AND state = 'queued' RETURNING request_id`);
              if (updated.length > 0) yield* deps.notify;
            }
          }),
        { concurrency: 4, discard: true },
      );
      if (rows.length > 0) cursor = rows[rows.length - 1]!.row_id;
      return rows.length > 0;
    }),
  );
  return { act, read, tick, stopAll };
});
