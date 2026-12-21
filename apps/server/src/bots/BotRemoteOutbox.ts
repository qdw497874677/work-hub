// oxlint-disable effecttsgo/node-builtin-import -- Request IDs must be unguessable.
import * as NodeCrypto from "node:crypto";
import {
  BotError,
  BOT_REMOTE_CHUNK_BYTES,
  botRemoteFileMimeType,
  BotRemoteFile,
  BotRemoteOutgoing,
  BotRemotePacket,
  BotRoomId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  type BotId,
  type BotRemoteAction,
  type BotRemoteListing,
  type BotRemotePayload,
  type BotRemotePeer,
  type BotRemoteResponse,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type { BotCarrier } from "../personalCluster/botCarrier.ts";
import {
  canSendRemoteHandoff,
  finishRemoteHandoff,
  reserveRemoteHandoff,
} from "./BotCoordination.ts";
import type { BotProfiles } from "./BotProfiles.ts";
import { remoteDigest } from "./BotRemoteDigest.ts";
import { finishRemoteRoom, reserveRemoteRoom } from "./BotRemoteRoom.ts";
import {
  REMOTE_FILE_TTL_MS,
  validManifest,
  validRemoteContent,
  type RemoteFiles,
} from "./BotRemoteFile.ts";

type Send = Extract<BotRemoteAction, { commandId: string }>;
type Action = Send | Extract<BotRemoteAction, { type: "refresh" | "stop" | "accept" | "retry" }>;
const originJson = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ originRoomId: BotRoomId }),
    Schema.Struct({ originThreadId: ThreadId, revision: NonNegativeInt, projectId: ProjectId }),
  ]),
);
const decodeOrigin = Schema.decodeEffect(originJson);
const encodeOrigin = Schema.encodeEffect(originJson);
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
  operation: BotRemotePayload["operation"];
  origin_json: string | null;
  text: string;
  acceptance: string | null;
  queue_if_offline: number;
  attempted: number;
  missing: number;
  created_at: string;
  state: string;
  thread_id: string | null;
  reply: string | null;
  file_json: string | null;
  upload_id: string | null;
  file_deadline: number | null;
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
const isBotError = Schema.is(BotError);
const conflict = error("conflict", "Remote Bot request does not match the original.");
const missing = error("not-found", "Remote Bot request not found.");
const peerUnavailable = error("unavailable", "The pinned remote device is unavailable.");
const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError(() => unavailable));
const decodeFile = Schema.decodeUnknownEffect(Schema.fromJsonString(BotRemoteFile));
const encodeFile = Schema.encodeEffect(Schema.fromJsonString(BotRemoteFile));
const payloadOf = Effect.fn("BotRemoteOutbox.payloadOf")(function* (row: Row) {
  const file =
    row.file_json === null
      ? undefined
      : yield* decodeFile(row.file_json).pipe(Effect.mapError(() => unavailable));
  return {
    sourceBotId: row.source_bot_id,
    sourceLabel: row.source_label,
    publicationId: row.publication_id,
    operation: row.operation,
    text: row.text,
    acceptance: row.acceptance,
    ...(file ? { file } : {}),
  } satisfies BotRemotePayload;
});
const decodeOutgoing = Schema.decodeUnknownEffect(BotRemoteOutgoing);
const encodePacket = Schema.encodeEffect(Schema.fromJsonString(BotRemotePacket));
const outgoing = Effect.fn("BotRemoteOutbox.outgoing")(function* (row: Row) {
  const payload = yield* payloadOf(row);
  const origin = row.origin_json === null ? null : yield* decodeOrigin(row.origin_json);
  return yield* decodeOutgoing({
    ...(origin && "originThreadId" in origin ? { originThreadId: origin.originThreadId } : {}),
    ...(origin && "originRoomId" in origin ? { originRoomId: origin.originRoomId } : {}),
    peerId: row.peer_id,
    authority: row.authority,
    requestId: row.request_id,
    digest: row.digest,
    ...payload,
    targetBotId: row.target_bot_id,
    targetLabel: row.target_label,
    createdAt: row.created_at,
    state: row.state,
    canRetry:
      row.state === "uncertain" &&
      row.missing === 1 &&
      (row.file_json === null || row.file_deadline !== null),
    threadId: row.thread_id,
    reply: row.reply,
  });
});

export const makeRemoteOutbox = Effect.fn("BotRemoteOutbox.make")(function* (deps: {
  profiles: Pick<BotProfiles["Service"], "withAdmission" | "requireActive">;
  carrier: BotCarrier;
  notify: Effect.Effect<void>;
  files?: RemoteFiles;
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
  const expireFiles = Effect.fn("BotRemoteOutbox.expireFiles")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const expired = yield* database(sql<{ request_id: string }>`UPDATE bot_remote_outbox
      SET state = CASE WHEN attempted = 0 THEN 'failed' WHEN state = 'queued' THEN 'uncertain' ELSE state END,
          file_base64 = NULL, file_deadline = NULL, missing = 0
      WHERE file_base64 IS NOT NULL AND file_deadline <= ${now} AND state IN ('queued', 'uncertain', 'pending', 'transferring') RETURNING request_id`);
    if (expired.length > 0) yield* deps.notify;
  });
  const revokeReplaced = Effect.fn("BotRemoteOutbox.revokeReplaced")(function* () {
    const peers = deps.carrier.peers();
    const staged = yield* database(
      sql<{
        peer_id: string;
        authority: string;
      }>`SELECT DISTINCT peer_id, authority FROM bot_remote_outbox WHERE file_base64 IS NOT NULL AND state IN ('queued', 'uncertain', 'pending', 'transferring')`,
    );
    for (const row of staged) {
      if (peers.some((peer) => peer.peerId === row.peer_id && peer.authority !== row.authority)) {
        const updated = yield* database(
          sql<{
            request_id: string;
          }>`UPDATE bot_remote_outbox SET state = 'revoked' WHERE peer_id = ${row.peer_id} AND authority = ${row.authority} AND file_base64 IS NOT NULL AND state IN ('queued', 'uncertain', 'pending', 'transferring') RETURNING request_id`,
        );
        if (updated.length > 0) yield* deps.notify;
      }
    }
  });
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
  const send = Effect.fn("BotRemoteOutbox.send")(function* (action: Send) {
    const fromMessaging = action.commandId.startsWith("im-device:");
    if (fromMessaging && (action.type !== "send" || action.operation !== "consult"))
      return yield* conflict;
    const attachment = "attachment" in action ? action.attachment : undefined;
    const origin =
      action.type === "room-consult"
        ? { originRoomId: action.roomId }
        : action.type === "offer-handoff"
          ? {
              originThreadId: action.threadId,
              revision: action.expectedRevision,
              projectId: action.expectedProjectId,
            }
          : null;
    const originData = origin ? yield* database(encodeOrigin(origin)) : null;
    const matches = (row: Row) =>
      row.origin_json === originData &&
      row.peer_id === action.peerId &&
      row.authority === action.authority &&
      row.source_bot_id === action.sourceBotId &&
      row.publication_id === action.publicationId &&
      row.operation === action.operation &&
      row.text === action.text &&
      row.acceptance === action.acceptance &&
      Boolean(row.queue_if_offline) === action.queueIfOffline;
    if ((action.type === "send-file") !== Boolean(attachment))
      return yield* error("invalid", "File action and attachment must match.");
    if (action.operation !== "consult" && !action.acceptance?.trim())
      return yield* error("invalid", "Acceptance criteria are required.");
    const sameFile = Effect.fn("BotRemoteOutbox.sameFile")(function* (row: Row) {
      if (!attachment) return row.upload_id === null && row.file_json === null;
      if (!row.file_json) return false;
      const file = yield* decodeFile(row.file_json).pipe(Effect.mapError(() => unavailable));
      const metadataMatches =
        file.name === attachment.name &&
        file.mimeType === botRemoteFileMimeType(attachment.name) &&
        file.sizeBytes === attachment.sizeBytes;
      if (!metadataMatches) return false;
      if (row.upload_id === attachment.id) return true;
      if (!deps.files) return yield* error("unavailable", "Remote file staging is unavailable.");
      const refreshed = yield* deps.files.stage(attachment);
      return (
        validRemoteContent(refreshed.file, refreshed.base64) &&
        refreshed.file.name === file.name &&
        refreshed.file.mimeType === file.mimeType &&
        refreshed.file.sizeBytes === file.sizeBytes &&
        refreshed.file.sha256 === file.sha256
      );
    });
    const existing = yield* database(
      sql<Row>`SELECT * FROM bot_remote_outbox WHERE command_id = ${action.commandId}`,
    );
    if (existing[0]) {
      if (!matches(existing[0]) || !(yield* sameFile(existing[0]))) return yield* conflict;
      return;
    }
    const peer = findPeer(action.peerId, action.authority);
    if (!peer || (!peer.connected && !action.queueIfOffline)) return yield* peerUnavailable;
    if (attachment && !deps.files)
      return yield* error("unavailable", "Remote file staging is unavailable.");
    const staged = attachment && deps.files ? yield* deps.files.stage(attachment) : undefined;
    if (
      staged &&
      (!attachment ||
        !validManifest(staged.file) ||
        !validRemoteContent(staged.file, staged.base64) ||
        staged.file.name !== attachment.name ||
        staged.file.mimeType !== botRemoteFileMimeType(attachment.name) ||
        staged.file.sizeBytes !== attachment.sizeBytes)
    )
      return yield* error("invalid", "Invalid remote file.");
    const fileJson = staged
      ? yield* encodeFile(staged.file).pipe(
          Effect.mapError(() => error("invalid", "Invalid remote file.")),
        )
      : null;
    const inserted = yield* deps.profiles.withAdmission(
      Effect.gen(function* () {
        const [raced] = yield* database(
          sql<Row>`SELECT * FROM bot_remote_outbox WHERE command_id = ${action.commandId}`,
        );
        if (raced) {
          if (!matches(raced) || raced.file_json !== fileJson) return yield* conflict;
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
          ...(staged ? { file: staged.file } : {}),
        };
        const requestId = NodeCrypto.randomUUID();
        const digest = remoteDigest(payload);
        const packet: BotRemotePacket = { type: "submit", requestId, digest, payload };
        const encoded = yield* encodePacket(packet).pipe(
          Effect.mapError(() => error("invalid", "Invalid remote Bot request.")),
        );
        if (Buffer.byteLength(encoded, "utf8") > 6 * 1024)
          return yield* error("invalid", "Remote Bot request is too large.");
        const nowMillis = yield* Clock.currentTimeMillis;
        const now = DateTime.formatIso(yield* DateTime.now);
        const insert = sql`INSERT INTO bot_remote_outbox (command_id, request_id, digest, peer_id, authority, source_bot_id,
        source_label, publication_id, target_bot_id, target_label, operation, text, acceptance, queue_if_offline, created_at, state, file_json, file_base64, upload_id, file_deadline, origin_json)
        VALUES (${action.commandId}, ${requestId}, ${digest}, ${action.peerId}, ${action.authority}, ${bot.id}, ${bot.displayName},
          ${action.publicationId}, ${listing.bot_id}, ${listing.label}, ${action.operation}, ${action.text}, ${action.acceptance},
          ${action.queueIfOffline ? 1 : 0}, ${now}, 'queued', ${fileJson}, ${staged?.base64 ?? null}, ${attachment?.id ?? null}, ${staged ? nowMillis + REMOTE_FILE_TTL_MS : null}, ${originData})`;
        if (origin || fromMessaging) {
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* insert;
                if (!origin) {
                  // A device picker can stay open past expiry or owner dismissal.
                  const [live] = yield* sql`SELECT 1 FROM bot_im_channels
                    WHERE device_request=${action.commandId.slice("im-device:".length)}
                      AND bot_id=${bot.id} AND enabled=1 AND removed=0 AND human=0
                      AND device_until>${yield* Clock.currentTimeMillis}`;
                  if (!live) return yield* conflict;
                } else if ("originRoomId" in origin)
                  yield* reserveRemoteRoom(sql, requestId, origin.originRoomId);
                else
                  yield* reserveRemoteHandoff(
                    sql,
                    requestId,
                    origin.originThreadId,
                    origin.revision,
                    origin.projectId,
                  );
              }),
            )
            .pipe(Effect.mapError((cause) => (isBotError(cause) ? cause : unavailable)));
        } else yield* database(insert);
        return true;
      }),
    );
    if (inserted) yield* deps.notify;
  });
  const act = Effect.fn("BotRemoteOutbox.act")(function* (action: Action) {
    if (action.type === "refresh") return yield* refresh(action);
    if ("commandId" in action) return yield* send(action);
    yield* expireFiles();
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
        WHERE request_id = ${row.request_id} AND state IN ('queued', 'uncertain', 'pending', 'transferring', 'running', 'revoked-running') RETURNING request_id`);
      changed = updated.length > 0;
    } else {
      if (
        row.state !== "uncertain" ||
        row.missing !== 1 ||
        (row.file_json !== null && row.file_deadline === null)
      )
        return yield* conflict;
      changed = yield* deps.profiles.withAdmission(
        Effect.gen(function* () {
          yield* deps.profiles.requireActive(row.source_bot_id);
          const updated = yield* database(
            sql<{
              request_id: string;
            }>`UPDATE bot_remote_outbox SET state = 'queued', missing = 0 WHERE request_id = ${row.request_id} AND state = 'uncertain' AND missing = 1 AND (file_json IS NULL OR (file_base64 IS NOT NULL AND file_deadline IS NOT NULL)) RETURNING request_id`,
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
    const active =
      yield* database(sql<Row>`SELECT command_id, request_id, digest, peer_id, authority, source_bot_id, source_label,
      publication_id, target_bot_id, target_label, operation, text, acceptance, queue_if_offline, attempted, missing,
      created_at, state, thread_id, reply, file_json, upload_id, file_deadline, origin_json FROM bot_remote_outbox
      WHERE state IN ('queued', 'uncertain', 'pending', 'transferring', 'running', 'revoked-running', 'stopping') ORDER BY created_at DESC, request_id DESC`);
    const closed =
      yield* database(sql<Row>`SELECT command_id, request_id, digest, peer_id, authority, source_bot_id, source_label,
      publication_id, target_bot_id, target_label, operation, text, acceptance, queue_if_offline, attempted, missing,
      created_at, state, thread_id, reply, file_json, upload_id, file_deadline, origin_json FROM bot_remote_outbox
      WHERE state NOT IN ('queued', 'uncertain', 'pending', 'transferring', 'running', 'revoked-running', 'stopping') ORDER BY created_at DESC, request_id DESC LIMIT 500`);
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
      WHERE source_bot_id = ${botId} AND state IN ('queued', 'uncertain', 'pending', 'transferring', 'running', 'revoked-running', 'stopping')`);
  });
  const transfer = Effect.fn("BotRemoteOutbox.transfer")(function* (row: Row, nextOffset: number) {
    if (!row.file_json) return;
    const file = yield* decodeFile(row.file_json).pipe(Effect.mapError(() => unavailable));
    const [stored] = yield* database(
      sql<{
        file_base64: string | null;
      }>`SELECT file_base64 FROM bot_remote_outbox WHERE request_id = ${row.request_id} AND state = 'transferring'`,
    );
    if (
      !stored?.file_base64 ||
      !validManifest(file) ||
      !validRemoteContent(file, stored.file_base64)
    )
      return;
    const bytes = Buffer.from(stored.file_base64, "base64");
    let offset = nextOffset;
    for (let i = 0; i < 12; i++) {
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset >= bytes.length ||
        offset % BOT_REMOTE_CHUNK_BYTES !== 0
      )
        return;
      yield* expireFiles();
      yield* revokeReplaced();
      const allowed = yield* deps.profiles.withAdmission(
        Effect.gen(function* () {
          const active = yield* deps.profiles.requireActive(row.source_bot_id).pipe(Effect.result);
          if (active._tag === "Failure") return false;
          const current = yield* database(
            sql<{
              request_id: string;
            }>`SELECT request_id FROM bot_remote_outbox WHERE request_id = ${row.request_id} AND digest = ${row.digest} AND state = 'transferring' AND file_base64 IS NOT NULL AND file_deadline IS NOT NULL`,
          );
          return current.length > 0;
        }),
      );
      yield* expireFiles();
      yield* revokeReplaced();
      const [current] = yield* database(
        sql<{
          request_id: string;
        }>`SELECT request_id FROM bot_remote_outbox WHERE request_id = ${row.request_id} AND state = 'transferring' AND file_base64 IS NOT NULL AND file_deadline IS NOT NULL`,
      );
      const peer = connected(row.peer_id, row.authority);
      if (!allowed || !peer || !current) return;
      const end = Math.min(offset + BOT_REMOTE_CHUNK_BYTES, bytes.length);
      const result = yield* deps.carrier
        .call(peer, {
          type: "chunk",
          requestId: row.request_id,
          digest: row.digest,
          offset,
          data: bytes.subarray(offset, end).toString("base64"),
        })
        .pipe(Effect.result);
      if (result._tag === "Failure" || !connected(row.peer_id, row.authority)) {
        yield* revokeReplaced();
        return;
      }
      const response = result.success;
      if (
        response.type !== "receipt" ||
        response.requestId !== row.request_id ||
        response.digest !== row.digest ||
        response.state === "missing" ||
        response.state === "consented"
      )
        return;
      if (response.state !== "transferring") {
        const reply = response.state === "completed" ? response.reply : null;
        const threadId = response.state === "revoked-running" ? null : response.threadId;
        const updated = yield* database(
          sql<{
            request_id: string;
          }>`UPDATE bot_remote_outbox SET state = ${response.state}, reply = ${reply}, thread_id = ${threadId}, missing = 0 WHERE request_id = ${row.request_id} AND state = 'transferring' RETURNING request_id`,
        );
        if (updated.length > 0) yield* deps.notify;
        return;
      }
      if (response.nextOffset !== end) return;
      const now = yield* Clock.currentTimeMillis;
      yield* database(
        sql`UPDATE bot_remote_outbox SET file_deadline = ${now + REMOTE_FILE_TTL_MS} WHERE request_id = ${row.request_id} AND state = 'transferring' AND file_deadline > ${now}`,
      );
      offset = response.nextOffset;
    }
  });
  const checkHandoff = Effect.fn("BotRemoteOutbox.checkHandoff")(function* (row: Row) {
    if (row.operation !== "handoff" || (yield* database(canSendRemoteHandoff(sql, row.request_id))))
      return true;
    const changed = yield* database(sql`UPDATE bot_remote_outbox
      SET state = CASE WHEN attempted = 0 THEN 'stopped' ELSE 'stopping' END
      WHERE request_id = ${row.request_id} AND state IN ('queued', 'uncertain', 'pending') RETURNING request_id`);
    if (changed.length > 0) yield* deps.notify;
    return false;
  });
  const process = Effect.fn("BotRemoteOutbox.process")(function* (row: Row, peer: BotRemotePeer) {
    yield* expireFiles();
    yield* revokeReplaced();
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
          if (!(yield* checkHandoff(row))) return false;
          const updated = yield* database(sql<{
            request_id: string;
          }>`UPDATE bot_remote_outbox SET state = 'uncertain', attempted = 1
          WHERE request_id = ${row.request_id} AND state = 'queued' AND (file_json IS NULL OR (file_base64 IS NOT NULL AND file_deadline IS NOT NULL)) RETURNING request_id`);
          return updated.length > 0;
        }),
      );
      if (!claimed) return;
      yield* deps.notify;
      packet = {
        type: "submit",
        requestId: row.request_id,
        digest: row.digest,
        payload: yield* payloadOf(row),
      };
    } else {
      packet = {
        type: row.state === "stopping" ? "stop" : "status",
        requestId: row.request_id,
        digest: row.digest,
      };
    }
    if (!connected(row.peer_id, row.authority)) {
      yield* revokeReplaced();
      return;
    }
    yield* expireFiles();
    yield* revokeReplaced();
    if (packet.type === "submit") {
      const [current] = yield* database(
        sql<{
          request_id: string;
        }>`SELECT request_id FROM bot_remote_outbox WHERE request_id = ${row.request_id} AND state = 'uncertain' AND (file_json IS NULL OR (file_base64 IS NOT NULL AND file_deadline IS NOT NULL))`,
      );
      if (!current || !(yield* checkHandoff(row))) return;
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
        }>`UPDATE bot_remote_outbox SET state = CASE WHEN file_json IS NOT NULL AND file_deadline IS NULL THEN 'failed' ELSE state END, missing = CASE WHEN file_json IS NOT NULL AND file_deadline IS NULL THEN 0 ELSE 1 END
        WHERE request_id = ${row.request_id} AND ((state = 'uncertain' AND missing = 0) OR (state IN ('pending', 'transferring') AND file_json IS NOT NULL AND file_deadline IS NULL)) RETURNING request_id`);
        if (updated.length > 0) yield* deps.notify;
      }
      return;
    }
    if (row.operation === "handoff") {
      if (
        response.state === "completed" ||
        response.state === "running" ||
        response.state === "revoked-running" ||
        response.state === "transferring"
      )
        return;
    } else if (response.state === "consented") return;
    const state =
      row.state === "stopping" &&
      (response.state === "pending" ||
        response.state === "consented" ||
        response.state === "running" ||
        response.state === "transferring" ||
        response.state === "revoked-running")
        ? "stopping"
        : response.state;
    const reply = response.state === "completed" ? response.reply : null;
    const threadId = response.state === "revoked-running" ? null : response.threadId;
    const update = sql<{
      request_id: string;
    }>`UPDATE bot_remote_outbox SET state = ${state}, missing = 0, reply = ${reply}, thread_id = ${threadId}
      WHERE request_id = ${row.request_id} AND state = ${row.state === "queued" ? "uncertain" : row.state}
        AND (state IS NOT ${state} OR missing != 0 OR reply IS NOT ${reply} OR thread_id IS NOT ${threadId}) RETURNING request_id`;
    const updated =
      row.origin_json && (state === "consented" || state === "completed")
        ? yield* deps.profiles.withAdmission(
            database(
              sql.withTransaction(
                Effect.gen(function* () {
                  if (!connected(row.peer_id, row.authority)) return [];
                  const changed = yield* update;
                  if (changed.length === 0) return changed;
                  if (state === "consented") {
                    const transferred = yield* finishRemoteHandoff(sql, row.request_id);
                    yield* sql`UPDATE bot_remote_outbox SET state = ${transferred ? "transferred" : "failed"}
              WHERE request_id = ${row.request_id} AND state = 'consented'`;
                  } else if (row.state !== "stopping") {
                    yield* finishRemoteRoom(sql, row.request_id);
                  }
                  return changed;
                }),
              ),
            ),
          )
        : yield* database(update);
    if (updated.length > 0) yield* deps.notify;
    if (
      packet.type === "status" &&
      response.state === "transferring" &&
      response.nextOffset !== undefined &&
      row.state !== "stopping"
    ) {
      yield* transfer(row, response.nextOffset);
    }
  });
  const tick = tickLock.withPermit(
    Effect.gen(function* () {
      yield* expireFiles();
      yield* revokeReplaced();
      let rows =
        yield* database(sql<TickRow>`SELECT rowid AS row_id, command_id, request_id, digest, peer_id, authority, source_bot_id, source_label,
        publication_id, target_bot_id, target_label, operation, text, acceptance, queue_if_offline, attempted, missing,
        created_at, state, thread_id, reply, file_json, upload_id, file_deadline, origin_json FROM bot_remote_outbox
        WHERE state IN ('queued', 'uncertain', 'pending', 'transferring', 'running', 'revoked-running', 'stopping') AND rowid > ${cursor} ORDER BY rowid LIMIT 8`);
      if (rows.length === 0 && cursor !== 0) {
        cursor = 0;
        rows =
          yield* database(sql<TickRow>`SELECT rowid AS row_id, command_id, request_id, digest, peer_id, authority, source_bot_id, source_label,
          publication_id, target_bot_id, target_label, operation, text, acceptance, queue_if_offline, attempted, missing,
          created_at, state, thread_id, reply, file_json, upload_id, file_deadline, origin_json FROM bot_remote_outbox
          WHERE state IN ('queued', 'uncertain', 'pending', 'transferring', 'running', 'revoked-running', 'stopping') ORDER BY rowid LIMIT 8`);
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
