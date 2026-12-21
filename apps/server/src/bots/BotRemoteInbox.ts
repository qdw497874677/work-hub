// oxlint-disable effecttsgo/node-builtin-import -- Request identifiers and reservations must survive restart.
import * as NodeCrypto from "node:crypto";
import {
  BotError,
  BotId,
  BOT_REMOTE_CHUNK_BYTES,
  BotRemotePayload,
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  type BotRemoteAction,
  type BotRemotePacket,
  type BotRemotePeer,
  type BotRemoteResponse,
  type BotRemoteSnapshot,
  ModelSelection,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { BotCarrier } from "../personalCluster/botCarrier.ts";
import type { BotProfiles } from "./BotProfiles.ts";
import type { makeBotThreads } from "./BotThreads.ts";
import { botWorkerIds, type makeBotWork } from "./BotWork.ts";
import { remoteDigest } from "./BotRemoteDigest.ts";
import {
  REMOTE_FILE_TTL_MS,
  validManifest,
  validRemoteContent,
  type RemoteFiles,
} from "./BotRemoteFile.ts";

type Dependencies = {
  profiles: BotProfiles["Service"];
  native: Effect.Success<typeof makeBotThreads>;
  work: Effect.Success<ReturnType<typeof makeBotWork>>;
  carrier: BotCarrier;
  notify: Effect.Effect<void>;
  onSlotReleased?: (threadId: ThreadId) => Effect.Effect<void>;
  files?: RemoteFiles;
};
type Publication = {
  id: string;
  peer_id: string;
  authority: string;
  bot_id: string;
  project_id: string;
  label: string;
  model_json: string;
  runtime_mode: string;
  grant_mode: string;
  active: number;
};
type Row = {
  authority: string;
  request_id: string;
  digest: string;
  peer_id: string;
  publication_id: string | null;
  payload_json: string | null;
  target_bot_id: string | null;
  target_label: string | null;
  project_id: string | null;
  state:
    | "pending"
    | "consented"
    | "transferring"
    | "running"
    | "completed"
    | "stopped"
    | "failed"
    | "denied"
    | "revoked"
    | "revoked-running";
  grant_id: string | null;
  created_at: string;
  dispatch_command: string | null;
  thread_id: string | null;
  message_id: string | null;
  work_id: string | null;
  stop_requested: number;
  dispatch_attempts: number;
  reply: string | null;
  file_base64: string | null;
  file_deadline: number | null;
};
const error = (reason: BotError["reason"], detail: string) => new BotError({ reason, detail });
const storage = () => error("unavailable", "Remote Bot storage is unavailable.");
const isBotError = Schema.is(BotError);
const payloadJson = Schema.fromJsonString(BotRemotePayload);
const modelJson = Schema.fromJsonString(ModelSelection);
const packetJson = Schema.fromJsonString(Schema.Unknown);
const token = () => NodeCrypto.randomUUID();
const hash = (...parts: string[]) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const known = (carrier: BotCarrier, peer: Pick<BotRemotePeer, "peerId" | "authority">) =>
  carrier.peers().some((p) => p.peerId === peer.peerId && p.authority === peer.authority);
const boundedReply = (text: string | null) => {
  if (!text?.trim()) return null;
  const trimmed = text.trim();
  return trimmed.length <= 1900 ? trimmed : `${trimmed.slice(0, 1880)}\n… [truncated]`;
};

export const canStartRemoteWorker = Effect.fn("BotRemoteInbox.canStartRemoteWorker")(
  function* (
    sql: SqlClient.SqlClient,
    carrier: BotCarrier | undefined,
    input: {
      threadId: ThreadId;
      messageId: MessageId;
      modelSelection: ModelSelection;
      runtimeMode: RuntimeMode;
      enabled: boolean;
    },
  ) {
    const [row] = yield* sql<
      Row & {
        model_json: string;
        runtime_mode: string;
        publication_active: number;
        grant_active: number | null;
        bot_model: string;
        bot_mode: string;
        paused: number;
        archived_at: string | null;
        deleted_at: string | null;
        project_active: number;
        current_grant: string | null;
        grant_mode: string;
      }
    >`SELECT i.*, p.model_json, p.runtime_mode, p.active AS publication_active, g.active AS grant_active,
      b.model_selection_json AS bot_model, b.runtime_mode AS bot_mode, b.paused, b.archived_at, b.deleted_at,
      CASE WHEN pr.project_id IS NOT NULL AND pr.archived_at IS NULL AND pr.deleted_at IS NULL THEN 1 ELSE 0 END AS project_active,
      pg.mode AS current_grant, p.grant_mode
      FROM bot_remote_inbox i LEFT JOIN bot_remote_publications p ON p.id = i.publication_id
      LEFT JOIN bot_remote_grants g ON g.id = i.grant_id LEFT JOIN bot_profiles b ON b.id = i.target_bot_id
      LEFT JOIN projection_projects pr ON pr.project_id = i.project_id LEFT JOIN bot_project_grants pg ON pg.bot_id = i.target_bot_id AND pg.project_id = i.project_id
      WHERE i.thread_id = ${input.threadId}`;
    if (!row) return true;
    return (
      row.message_id === input.messageId &&
      input.enabled &&
      carrier !== undefined &&
      known(carrier, { peerId: row.peer_id, authority: row.authority }) &&
      row.state === "running" &&
      row.stop_requested === 0 &&
      row.publication_active === 1 &&
      (row.grant_id === null || row.grant_active === 1) &&
      row.paused === 0 &&
      row.archived_at === null &&
      row.deleted_at === null &&
      row.project_active === 1 &&
      row.current_grant === row.grant_mode &&
      row.runtime_mode === input.runtimeMode &&
      row.bot_mode === input.runtimeMode &&
      row.model_json === (yield* Schema.encodeEffect(modelJson)(input.modelSelection))
    );
  },
  Effect.orElseSucceed(() => false),
);

export const makeRemoteInbox = Effect.fn("BotRemoteInbox.make")(function* (deps: Dependencies) {
  const sql = yield* SqlClient.SqlClient;
  const db = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError((e) => (isBotError(e) ? e : storage())));
  const get = (authority: string, requestId: string) =>
    sql<Row>`SELECT * FROM bot_remote_inbox WHERE authority = ${authority} AND request_id = ${requestId}`.pipe(
      Effect.map((rows) => rows[0]),
    );
  const validPublication = Effect.fn("BotRemoteInbox.validPublication")(function* (
    publication: Publication,
  ) {
    if (
      !publication.active ||
      !known(deps.carrier, { peerId: publication.peer_id, authority: publication.authority })
    )
      return false;
    const bot = yield* Effect.result(deps.profiles.requireActive(BotId.make(publication.bot_id)));
    if (bot._tag === "Failure") return false;
    const grant = yield* deps.profiles.getGrant(
      BotId.make(publication.bot_id),
      ProjectId.make(publication.project_id),
    );
    const [project] = yield* sql<{
      project_id: string;
    }>`SELECT project_id FROM projection_projects WHERE project_id = ${publication.project_id} AND deleted_at IS NULL AND archived_at IS NULL`;
    return (
      project !== undefined &&
      grant === publication.grant_mode &&
      bot.success.runtimeMode === publication.runtime_mode &&
      (yield* Schema.encodeEffect(modelJson)(
        bot.success.policy?.workerModel ?? bot.success.modelSelection,
      )) === publication.model_json
    );
  });
  const receipt = (row: Row): Extract<BotRemoteResponse, { type: "receipt" }> => ({
    type: "receipt",
    requestId: row.request_id,
    digest: row.digest,
    state: row.state,
    reply: row.state === "completed" ? row.reply : null,
    threadId: null,
    ...(row.state === "transferring"
      ? { nextOffset: Buffer.from(row.file_base64 ?? "", "base64").length }
      : {}),
  });
  const safeReceipt = Effect.fn("BotRemoteInbox.safeReceipt")(function* (row: Row) {
    if (row.publication_id === null) return receipt(row);
    const [pub] =
      yield* sql<Publication>`SELECT * FROM bot_remote_publications WHERE id = ${row.publication_id}`;
    const [grant] =
      row.grant_id === null
        ? [undefined]
        : yield* sql<{
            active: number;
          }>`SELECT active FROM bot_remote_grants WHERE id = ${row.grant_id}`;
    const authorized =
      row.state !== "revoked" &&
      row.state !== "revoked-running" &&
      (row.grant_id === null || grant?.active === 1) &&
      pub !== undefined &&
      (yield* validPublication(pub));
    if (authorized || row.state === "stopped") return receipt(row);
    return {
      type: "receipt" as const,
      requestId: row.request_id,
      digest: row.digest,
      threadId: null,
      state:
        row.state === "running" || row.state === "revoked-running"
          ? ("revoked-running" as const)
          : ("revoked" as const),
      reply: null,
    };
  });
  const receive = (
    peer: BotRemotePeer,
    packet: BotRemotePacket,
  ): Effect.Effect<BotRemoteResponse, BotError> =>
    db(
      deps.profiles.withAdmission(
        Effect.gen(function* () {
          if (!known(deps.carrier, peer))
            return yield* error("forbidden", "Remote device is no longer authorized.");
          if (
            new TextEncoder().encode(yield* Schema.encodeEffect(packetJson)(packet)).length > 8000
          )
            return yield* error("invalid", "Remote request is too large.");
          if (packet.type === "directory") {
            const rows =
              yield* sql<Publication>`SELECT * FROM bot_remote_publications WHERE authority = ${peer.authority} AND peer_id = ${peer.peerId} AND active = 1 AND id > ${packet.cursor ?? ""} ORDER BY id LIMIT 17`;
            const visible: Publication[] = [];
            for (const p of rows.slice(0, 16)) if (yield* validPublication(p)) visible.push(p);
            return {
              type: "directory" as const,
              entries: visible.map((p) => ({
                publicationId: p.id,
                botId: BotId.make(p.bot_id),
                label: p.label,
              })),
              cursor: rows.length > 16 ? rows[15]!.id : null,
            };
          }
          if (
            packet.requestId.length > 128 ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
              packet.requestId,
            ) ||
            !/^[a-f0-9]{64}$/.test(packet.digest)
          )
            return yield* error("invalid", "Invalid remote request identity.");
          let prior = yield* get(peer.authority, packet.requestId);
          if (prior && (prior.digest !== packet.digest || prior.peer_id !== peer.peerId))
            return yield* error("conflict", "Remote request identity is already in use.");
          if (
            prior?.state === "transferring" &&
            (prior.file_deadline === null ||
              prior.file_deadline <= (yield* Clock.currentTimeMillis))
          ) {
            yield* sql`UPDATE bot_remote_inbox SET state = 'failed' WHERE authority = ${prior.authority} AND request_id = ${prior.request_id} AND state = 'transferring'`;
            yield* deps.notify;
            prior = yield* get(peer.authority, packet.requestId);
          }
          if (packet.type === "stop") {
            if (!prior) {
              yield* sql`INSERT INTO bot_remote_inbox (authority, request_id, digest, peer_id, state, created_at, stop_requested) VALUES (${peer.authority}, ${packet.requestId}, ${packet.digest}, ${peer.peerId}, 'stopped', ${DateTime.formatIso(yield* DateTime.now)}, 1)`;
              yield* deps.notify;
              return {
                type: "receipt" as const,
                requestId: packet.requestId,
                digest: packet.digest,
                state: "stopped" as const,
                reply: null,
                threadId: null,
              };
            }
            const unlaunched =
              prior.state === "pending" ||
              prior.state === "transferring" ||
              prior.state === "consented";
            if (unlaunched)
              yield* sql`UPDATE bot_remote_inbox SET state = 'stopped', stop_requested = 1 WHERE authority = ${peer.authority} AND request_id = ${packet.requestId}`;
            else if (
              (prior.state === "running" || prior.state === "revoked-running") &&
              prior.thread_id !== null &&
              prior.message_id !== null &&
              prior.dispatch_command !== null
            )
              yield* sql`UPDATE bot_remote_inbox SET stop_requested = 1 WHERE authority = ${peer.authority} AND request_id = ${packet.requestId}`;
            if (
              unlaunched ||
              ((prior.state === "running" || prior.state === "revoked-running") &&
                prior.stop_requested === 0)
            )
              yield* deps.notify;
            const updated = (yield* get(peer.authority, packet.requestId))!;
            return yield* safeReceipt(updated);
          }
          if (packet.type === "chunk") {
            if (!prior) return yield* error("invalid", "Remote request is missing.");
            if (prior.state === "pending")
              return yield* error("forbidden", "File transfer requires approval.");
            if (prior.state !== "transferring") return yield* safeReceipt(prior);
            const [pub] =
              yield* sql<Publication>`SELECT * FROM bot_remote_publications WHERE id = ${prior.publication_id}`;
            if (!pub || !(yield* validPublication(pub))) {
              yield* sql`UPDATE bot_remote_inbox SET state = 'revoked' WHERE authority = ${prior.authority} AND request_id = ${prior.request_id} AND state = 'transferring'`;
              yield* deps.notify;
              return yield* safeReceipt((yield* get(peer.authority, packet.requestId))!);
            }
            if (!prior.payload_json || !deps.files)
              return yield* error("invalid", "Remote file is unavailable.");
            const payload = yield* Schema.decodeEffect(payloadJson)(prior.payload_json);
            if (
              !payload.file ||
              !validManifest(payload.file) ||
              remoteDigest(payload) !== prior.digest
            )
              return yield* error("invalid", "Invalid remote file manifest.");
            const current = prior.file_base64 ?? "";
            const offset = Buffer.from(current, "base64").length;
            if (!Number.isSafeInteger(packet.offset) || packet.offset < 0)
              return yield* error("invalid", "Invalid remote file offset.");
            if (packet.offset > offset) return yield* safeReceipt(prior);
            const chunk = Buffer.from(packet.data, "base64");
            const remaining = payload.file.sizeBytes - packet.offset;
            if (
              packet.data.length > 4096 ||
              chunk.toString("base64") !== packet.data ||
              remaining <= 0 ||
              chunk.length !== Math.min(BOT_REMOTE_CHUNK_BYTES, remaining)
            )
              return yield* error("invalid", "Invalid remote file chunk.");
            if (packet.offset < offset) {
              const previous = Buffer.from(current, "base64");
              if (
                packet.offset + chunk.length > offset ||
                !previous.subarray(packet.offset, packet.offset + chunk.length).equals(chunk)
              )
                return yield* error("conflict", "Remote file chunk conflicts with received bytes.");
              return yield* safeReceipt(prior);
            }
            const complete = chunk.length === remaining;
            const base64 = current + packet.data;
            const state = complete
              ? validRemoteContent(payload.file, base64)
                ? "running"
                : "failed"
              : "transferring";
            const deadline = (yield* Clock.currentTimeMillis) + REMOTE_FILE_TTL_MS;
            yield* sql`UPDATE bot_remote_inbox SET state = ${state}, file_base64 = ${state === "failed" ? null : base64}, file_deadline = ${deadline} WHERE authority = ${prior.authority} AND request_id = ${prior.request_id} AND state = 'transferring'`;
            if (state !== "transferring") yield* deps.notify;
            return yield* safeReceipt((yield* get(peer.authority, packet.requestId))!);
          }
          if (prior) {
            if (packet.type === "submit" && remoteDigest(packet.payload) !== prior.digest)
              return yield* error("conflict", "Remote request differs from its reservation.");
            return yield* safeReceipt(prior);
          }
          if (packet.type === "status")
            return {
              type: "receipt" as const,
              requestId: packet.requestId,
              digest: packet.digest,
              state: "missing" as const,
              reply: null,
              threadId: null,
            };
          if (packet.type !== "submit") return yield* error("invalid", "Invalid remote packet.");
          const payload = packet.payload;
          if (
            remoteDigest(payload) !== packet.digest ||
            (payload.file !== undefined && (!deps.files || !validManifest(payload.file))) ||
            (payload.operation !== "consult" && !payload.acceptance?.trim()) ||
            (payload.operation === "handoff" && payload.file !== undefined)
          )
            return yield* error("invalid", "Invalid remote request.");
          const [pub] =
            yield* sql<Publication>`SELECT * FROM bot_remote_publications WHERE id = ${payload.publicationId} AND authority = ${peer.authority} AND peer_id = ${peer.peerId}`;
          if (pub && !pub.active) {
            yield* sql`INSERT INTO bot_remote_inbox (authority, request_id, digest, peer_id, publication_id, payload_json, target_bot_id, target_label, project_id, state, created_at)
              VALUES (${peer.authority}, ${packet.requestId}, ${packet.digest}, ${peer.peerId}, ${pub.id}, ${yield* Schema.encodeEffect(payloadJson)(payload)}, ${pub.bot_id}, ${pub.label}, ${pub.project_id}, 'revoked', ${DateTime.formatIso(yield* DateTime.now)})`;
            yield* deps.notify;
            return yield* safeReceipt((yield* get(peer.authority, packet.requestId))!);
          }
          if (!pub || !(yield* validPublication(pub)))
            return yield* error("forbidden", "Remote publication is unavailable.");
          const [grant] = yield* sql<{
            id: string;
          }>`SELECT id FROM bot_remote_grants WHERE publication_id = ${pub.id} AND authority = ${peer.authority} AND peer_id = ${peer.peerId} AND source_bot_id = ${payload.sourceBotId} AND source_label = ${payload.sourceLabel} AND operation = ${payload.operation} AND active = 1 LIMIT 1`;
          const effectiveGrant =
            payload.file || payload.operation === "handoff" ? undefined : grant;
          const command = effectiveGrant
            ? CommandId.make(`bot-remote-dispatch:${hash(peer.authority, packet.requestId)}`)
            : null;
          const ids = command ? botWorkerIds(command) : null;
          yield* sql`INSERT INTO bot_remote_inbox (authority, request_id, digest, peer_id, publication_id, payload_json, target_bot_id, target_label, project_id, state, grant_id, created_at, dispatch_command, thread_id, message_id)
      VALUES (${peer.authority}, ${packet.requestId}, ${packet.digest}, ${peer.peerId}, ${pub.id}, ${yield* Schema.encodeEffect(payloadJson)(payload)}, ${pub.bot_id}, ${pub.label}, ${pub.project_id}, ${effectiveGrant ? "running" : "pending"}, ${effectiveGrant?.id ?? null}, ${DateTime.formatIso(yield* DateTime.now)}, ${command}, ${ids?.threadId ?? null}, ${ids?.messageId ?? null})`;
          yield* deps.notify;
          return receipt((yield* get(peer.authority, packet.requestId))!);
        }),
      ),
    );
  const act = (
    action: Extract<BotRemoteAction, { type: "publish" | "unpublish" | "revoke" | "decide" }>,
  ): Effect.Effect<void, BotError> =>
    db(
      deps.profiles.withAdmission(
        Effect.gen(function* () {
          if (action.type === "publish") {
            if (!known(deps.carrier, action))
              return yield* error("forbidden", "Remote device is unavailable.");
            const bot = yield* deps.profiles.requireActive(action.botId);
            const grant = yield* deps.profiles.getGrant(action.botId, action.projectId);
            const [project] = yield* sql<{
              project_id: string;
            }>`SELECT project_id FROM projection_projects WHERE project_id = ${action.projectId} AND archived_at IS NULL AND deleted_at IS NULL`;
            if (!grant || !project)
              return yield* error("forbidden", "An active project grant is required.");
            const [existing] =
              yield* sql<Publication>`SELECT * FROM bot_remote_publications WHERE authority = ${action.authority} AND bot_id = ${action.botId} AND project_id = ${action.projectId} AND active = 1`;
            if (!existing) {
              const [count] = yield* sql<{
                count: number;
              }>`SELECT count(*) AS count FROM bot_remote_publications WHERE active = 1`;
              if ((count?.count ?? 0) >= 200)
                return yield* error("conflict", "Publication limit reached.");
              yield* sql`INSERT INTO bot_remote_publications (id, peer_id, authority, bot_id, project_id, label, model_json, runtime_mode, grant_mode)
        VALUES (${token()}, ${action.peerId}, ${action.authority}, ${action.botId}, ${action.projectId}, ${bot.displayName.slice(0, 80)}, ${yield* Schema.encodeEffect(modelJson)(bot.policy?.workerModel ?? bot.modelSelection)}, ${bot.runtimeMode}, ${grant})`;
            }
          } else if (action.type === "unpublish") {
            yield* sql`UPDATE bot_remote_publications SET active = 0 WHERE id = ${action.publicationId} AND active = 1`;
          } else if (action.type === "revoke") {
            yield* sql`UPDATE bot_remote_grants SET active = 0 WHERE id = ${action.grantId} AND active = 1`;
          } else {
            const row = yield* get(action.authority, action.requestId);
            if (
              !row ||
              row.peer_id !== action.peerId ||
              row.digest !== action.digest ||
              row.state !== "pending" ||
              !row.publication_id ||
              !row.payload_json
            )
              return yield* error("conflict", "Remote request is no longer pending.");
            const [pub] =
              yield* sql<Publication>`SELECT * FROM bot_remote_publications WHERE id = ${row.publication_id}`;
            if (!pub || !(yield* validPublication(pub)))
              return yield* error("forbidden", "Remote publication is unavailable.");
            if (action.decision === "deny") {
              yield* sql`UPDATE bot_remote_inbox SET state = 'denied' WHERE authority = ${row.authority} AND request_id = ${row.request_id} AND state = 'pending'`;
            } else {
              const payload = yield* Schema.decodeEffect(payloadJson)(row.payload_json);
              if (
                remoteDigest(payload) !== row.digest ||
                (payload.file && (!deps.files || !validManifest(payload.file)))
              )
                return yield* error("invalid", "Invalid remote request.");
              if (payload.operation === "handoff" || action.decision === "handoff-once") {
                if (
                  payload.operation !== "handoff" ||
                  action.decision !== "handoff-once" ||
                  payload.file ||
                  !payload.acceptance?.trim()
                )
                  return yield* error("forbidden", "Handoff requires explicit one-time consent.");
                yield* sql`UPDATE bot_remote_inbox SET state = 'consented'
                  WHERE authority = ${row.authority} AND request_id = ${row.request_id} AND state = 'pending'`;
                return yield* deps.notify;
              }
              if (
                (payload.file && action.decision !== "file-once") ||
                (!payload.file && action.decision === "file-once")
              )
                return yield* error("forbidden", "Files require one-time approval.");
              const command = CommandId.make(
                `bot-remote-dispatch:${hash(row.authority, row.request_id)}`,
              );
              const ids = botWorkerIds(command);
              yield* sql.withTransaction(
                Effect.gen(function* () {
                  let grantId: string | null = null;
                  if (action.decision === "always") {
                    const [existing] = yield* sql<{
                      id: string;
                    }>`SELECT id FROM bot_remote_grants WHERE publication_id = ${pub.id} AND authority = ${row.authority} AND peer_id = ${row.peer_id} AND source_bot_id = ${payload.sourceBotId} AND source_label = ${payload.sourceLabel} AND operation = ${payload.operation} AND active = 1`;
                    if (existing) grantId = existing.id;
                    else {
                      const [count] = yield* sql<{
                        count: number;
                      }>`SELECT count(*) AS count FROM bot_remote_grants WHERE active = 1`;
                      if ((count?.count ?? 0) >= 200)
                        return yield* error("conflict", "Grant limit reached.");
                      grantId = token();
                      yield* sql`INSERT INTO bot_remote_grants (id, publication_id, authority, peer_id, source_bot_id, source_label, operation) VALUES (${grantId}, ${pub.id}, ${row.authority}, ${row.peer_id}, ${payload.sourceBotId}, ${payload.sourceLabel}, ${payload.operation})`;
                    }
                  }
                  const deadline = payload.file
                    ? (yield* Clock.currentTimeMillis) + REMOTE_FILE_TTL_MS
                    : null;
                  yield* sql`UPDATE bot_remote_inbox SET state = ${payload.file ? "transferring" : "running"}, file_base64 = ${payload.file ? "" : null}, file_deadline = ${deadline}, grant_id = ${grantId}, dispatch_command = ${command}, thread_id = ${ids.threadId}, message_id = ${ids.messageId} WHERE authority = ${row.authority} AND request_id = ${row.request_id} AND state = 'pending'`;
                }),
              );
            }
          }
          yield* deps.notify;
        }),
      ),
    );
  const incoming = (rows: ReadonlyArray<Row>) =>
    Effect.forEach(rows, (r) =>
      Schema.decodeEffect(payloadJson)(r.payload_json!).pipe(
        Effect.map((payload) => ({
          ...payload,
          peerId: r.peer_id,
          authority: r.authority,
          requestId: r.request_id,
          digest: r.digest,
          targetBotId: BotId.make(r.target_bot_id!),
          targetLabel: r.target_label!,
          projectId: ProjectId.make(r.project_id!),
          state: r.state,
          createdAt: r.created_at,
          threadId:
            r.thread_id && r.state !== "revoked-running" && r.state !== "revoked"
              ? ThreadId.make(r.thread_id)
              : null,
          reply: r.state === "completed" ? r.reply : null,
        })),
      ),
    );
  const read: Effect.Effect<
    Pick<BotRemoteSnapshot, "incoming" | "grants" | "publications">,
    BotError
  > = db(
    Effect.gen(function* () {
      const pubs =
        yield* sql<Publication>`SELECT * FROM bot_remote_publications WHERE active = 1 ORDER BY rowid DESC LIMIT 200`;
      const grants = yield* sql<{
        id: string;
        publication_id: string;
        authority: string;
        peer_id: string;
        source_bot_id: string;
        source_label: string;
        operation: "consult" | "delegate";
      }>`SELECT * FROM bot_remote_grants WHERE active = 1 ORDER BY rowid DESC LIMIT 200`;
      const rows =
        yield* sql<Row>`SELECT authority, request_id, digest, peer_id, publication_id, payload_json, target_bot_id, target_label, project_id, state, grant_id, created_at, dispatch_command, thread_id, message_id, work_id, stop_requested, dispatch_attempts, reply FROM bot_remote_inbox WHERE payload_json IS NOT NULL ORDER BY rowid DESC LIMIT 200`;
      return {
        publications: pubs.map((p) => ({
          peerId: p.peer_id,
          authority: p.authority,
          publicationId: p.id,
          botId: BotId.make(p.bot_id),
          projectId: ProjectId.make(p.project_id),
          label: p.label,
        })),
        grants: grants.map((g) => ({
          peerId: g.peer_id,
          authority: g.authority,
          grantId: g.id,
          publicationId: g.publication_id,
          sourceBotId: BotId.make(g.source_bot_id),
          sourceLabel: g.source_label,
          operation: g.operation,
        })),
        incoming: yield* incoming(rows),
      };
    }),
  );
  const readPending: typeof read = db(
    Effect.gen(function* () {
      const rows =
        yield* sql<Row>`SELECT authority, request_id, digest, peer_id, publication_id, payload_json, target_bot_id, target_label, project_id, state, grant_id, created_at, dispatch_command, thread_id, message_id, work_id, stop_requested, dispatch_attempts, reply FROM bot_remote_inbox WHERE state = 'pending' AND payload_json IS NOT NULL ORDER BY rowid DESC LIMIT 200`;
      return { publications: [], grants: [], incoming: yield* incoming(rows) };
    }),
  );
  let lastRow = 0;
  const finishUnlaunched = Effect.fn("BotRemoteInbox.finishUnlaunched")(function* (
    row: Row,
    state: "failed" | "stopped" | "revoked",
  ) {
    if (!row.dispatch_command || !row.thread_id || !row.message_id) return false;
    const command = row.dispatch_command;
    const threadId = row.thread_id;
    const messageId = row.message_id;
    const launchCommand = botWorkerIds(CommandId.make(command)).launchCommand;
    const finished = yield* sql.withTransaction(
      Effect.gen(function* () {
        const [receipt] = yield* sql<{
          aggregate_kind: string;
          aggregate_id: string;
          command_type: string;
          status: string;
        }>`SELECT aggregate_kind, aggregate_id, command_type, status FROM orchestration_command_receipts WHERE command_id = ${launchCommand}`;
        const [message] =
          yield* sql`SELECT 1 FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId} AND message_id = ${messageId}`;
        const [run] =
          yield* sql`SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} AND json_extract(payload_json, '$.userMessageId') = ${messageId}`;
        const [worker] = yield* sql<{
          thread_id: string;
          message_id: string;
          state: string;
          run_id: string | null;
        }>`SELECT thread_id, message_id, state, run_id FROM bot_work_workers WHERE command_id = ${command}`;
        if (
          (receipt &&
            (receipt.aggregate_kind !== "thread" ||
              receipt.aggregate_id !== threadId ||
              receipt.command_type !== "thread.create" ||
              receipt.status !== "rejected")) ||
          message ||
          run ||
          (worker &&
            (worker.thread_id !== threadId ||
              worker.message_id !== messageId ||
              worker.run_id !== null ||
              (worker.state !== "pending" && worker.state !== "failed")))
        )
          return false;
        if (row.payload_json) {
          const payload = yield* Schema.decodeEffect(payloadJson)(row.payload_json);
          if (payload.file) {
            if (!deps.files || !validManifest(payload.file) || remoteDigest(payload) !== row.digest)
              return yield* error("invalid", "Cannot safely discard remote file.");
            yield* deps.files.discard(ThreadId.make(threadId), payload.file);
          }
        } else if (row.file_base64 !== null) {
          return yield* error("invalid", "Cannot safely discard remote file.");
        }
        yield* sql`UPDATE bot_work_workers SET state = 'failed', delivery_error = 'Worker launch was not accepted.' WHERE command_id = ${command} AND thread_id = ${threadId} AND message_id = ${messageId} AND state = 'pending' AND run_id IS NULL`;
        yield* sql`UPDATE bot_remote_inbox SET state = ${receipt ? (state === "revoked" ? "revoked" : "failed") : state}, reply = NULL, stop_requested = 0 WHERE authority = ${row.authority} AND request_id = ${row.request_id} AND state IN ('running', 'revoked-running')`;
        return worker?.state === "pending" ? "released" : "finished";
      }),
    );
    if (finished === "released" && deps.onSlotReleased)
      yield* deps.onSlotReleased(ThreadId.make(threadId));
    return finished !== false;
  });
  const tick: Effect.Effect<boolean, BotError> = db(
    deps.profiles.withAdmission(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const expired = yield* sql<{
          request_id: string;
        }>`UPDATE bot_remote_inbox SET state = 'failed' WHERE state = 'transferring' AND (file_deadline IS NULL OR file_deadline <= ${now}) RETURNING request_id`;
        let changed = expired.length > 0;
        for (const peer of deps.carrier.peers()) {
          const invalidated = yield* sql<{
            request_id: string;
          }>`UPDATE bot_remote_inbox SET state = 'revoked' WHERE state = 'transferring' AND peer_id = ${peer.peerId} AND authority != ${peer.authority} RETURNING request_id`;
          changed ||= invalidated.length > 0;
        }
        if (changed) yield* deps.notify;
        const [partial] = yield* sql<{
          present: number;
        }>`SELECT 1 AS present FROM bot_remote_inbox WHERE state = 'transferring' LIMIT 1`;
        let [row] = yield* sql<
          Row & { cursor: number }
        >`SELECT *, rowid AS cursor FROM bot_remote_inbox WHERE state IN ('running', 'revoked-running') AND thread_id IS NOT NULL AND message_id IS NOT NULL AND dispatch_command IS NOT NULL AND rowid > ${lastRow} ORDER BY rowid LIMIT 1`;
        if (!row)
          [row] = yield* sql<
            Row & { cursor: number }
          >`SELECT *, rowid AS cursor FROM bot_remote_inbox WHERE state IN ('running', 'revoked-running') AND thread_id IS NOT NULL AND message_id IS NOT NULL AND dispatch_command IS NOT NULL ORDER BY rowid LIMIT 1`;
        if (
          !row ||
          !row.thread_id ||
          !row.message_id ||
          !row.dispatch_command ||
          !row.payload_json ||
          !row.target_bot_id ||
          !row.project_id
        )
          return changed || partial !== undefined;
        lastRow = row.cursor;
        const threadId = ThreadId.make(row.thread_id);
        const messageId = MessageId.make(row.message_id);
        const ids = botWorkerIds(CommandId.make(row.dispatch_command));
        const [launchReceipt] = yield* sql<{
          aggregate_kind: string;
          aggregate_id: string;
          command_type: string;
          status: string;
        }>`SELECT aggregate_kind, aggregate_id, command_type, status FROM orchestration_command_receipts WHERE command_id = ${ids.launchCommand}`;
        if (
          launchReceipt &&
          (launchReceipt.aggregate_kind !== "thread" ||
            launchReceipt.aggregate_id !== threadId ||
            launchReceipt.command_type !== "thread.create" ||
            (launchReceipt.status !== "accepted" && launchReceipt.status !== "rejected"))
        )
          return yield* error("conflict", "Remote launch receipt does not match its reservation.");
        if (launchReceipt?.status === "rejected") {
          if (yield* finishUnlaunched(row, row.state === "revoked-running" ? "revoked" : "failed"))
            yield* deps.notify;
          return true;
        }
        const found = launchReceipt ? yield* deps.native.findRun(threadId, messageId) : null;
        if (row.stop_requested === 1) {
          if (found && found.state === "pending") {
            yield* deps.native.cancel({
              threadId,
              runId: found.runId,
              commandId: CommandId.make(`bot-remote-stop:${hash(row.authority, row.request_id)}`),
            });
          } else if (!launchReceipt) {
            if (
              yield* finishUnlaunched(row, row.state === "revoked-running" ? "revoked" : "stopped")
            )
              yield* deps.notify;
          } else if (found) {
            const [pub] =
              yield* sql<Publication>`SELECT * FROM bot_remote_publications WHERE id = ${row.publication_id}`;
            const authorized =
              row.state !== "revoked-running" &&
              pub !== undefined &&
              (yield* validPublication(pub));
            const reply =
              authorized && found?.state === "completed" ? boundedReply(found.reply) : null;
            const state = !authorized
              ? found.state === "stopped"
                ? "stopped"
                : "revoked"
              : found?.state === "completed"
                ? reply
                  ? "completed"
                  : "failed"
                : found?.state === "failed"
                  ? "failed"
                  : "stopped";
            yield* sql`UPDATE bot_remote_inbox SET state = ${state}, reply = ${reply}, stop_requested = 0 WHERE authority = ${row.authority} AND request_id = ${row.request_id}`;
            yield* deps.notify;
          }
          return true;
        }
        if (row.state === "revoked-running") {
          if (!launchReceipt) {
            if (yield* finishUnlaunched(row, "revoked")) yield* deps.notify;
          } else if (found && found.state !== "pending") {
            yield* sql`UPDATE bot_remote_inbox SET state = ${found.state === "stopped" ? "stopped" : "revoked"}, reply = NULL WHERE authority = ${row.authority} AND request_id = ${row.request_id} AND state = 'revoked-running'`;
            yield* deps.notify;
          }
          return true;
        }
        const [pub] =
          yield* sql<Publication>`SELECT * FROM bot_remote_publications WHERE id = ${row.publication_id}`;
        if (!pub || !(yield* validPublication(pub))) {
          if (!launchReceipt && (yield* finishUnlaunched(row, "revoked"))) {
            yield* deps.notify;
            return true;
          }
          yield* sql`UPDATE bot_remote_inbox SET state = 'revoked-running', reply = NULL WHERE authority = ${row.authority} AND request_id = ${row.request_id}`;
          yield* deps.notify;
          return true;
        }
        if (found && found.state !== "pending") {
          const reply = found.state === "completed" ? boundedReply(found.reply) : null;
          const state = found.state === "completed" && reply === null ? "failed" : found.state;
          yield* sql`UPDATE bot_remote_inbox SET state = ${state}, reply = ${reply} WHERE authority = ${row.authority} AND request_id = ${row.request_id} AND state = 'running'`;
          yield* deps.notify;
          return true;
        }
        if (!found) {
          if (launchReceipt) return true;
          if (row.dispatch_attempts >= 3) {
            if (yield* finishUnlaunched(row, "failed")) yield* deps.notify;
            return true;
          }
          yield* sql`UPDATE bot_remote_inbox SET dispatch_attempts = dispatch_attempts + 1 WHERE authority = ${row.authority} AND request_id = ${row.request_id} AND state = 'running'`;
          const payload = yield* Schema.decodeEffect(payloadJson)(row.payload_json);
          if (
            payload.operation === "handoff" ||
            remoteDigest(payload) !== row.digest ||
            (payload.file &&
              (!deps.files ||
                row.file_base64 === null ||
                !validManifest(payload.file) ||
                !validRemoteContent(payload.file, row.file_base64)))
          ) {
            yield* finishUnlaunched(row, "failed");
            yield* deps.notify;
            return true;
          }
          const attachments =
            payload.file && deps.files
              ? [yield* deps.files.materialize(threadId, payload.file, row.file_base64!)]
              : undefined;
          const created = yield* deps.work
            .createLocked({
              commandId: CommandId.make(`bot-remote-create:${hash(row.authority, row.request_id)}`),
              botId: BotId.make(row.target_bot_id),
              projectId: ProjectId.make(row.project_id),
              title:
                payload.operation === "consult"
                  ? "Remote consultation question"
                  : "Remote delegated work",
              acceptance:
                payload.operation === "consult"
                  ? "Answer the question only; do not delegate further."
                  : payload.acceptance!,
              source: null,
            })
            .pipe(Effect.result);
          if (created._tag === "Failure") {
            if (created.failure.reason !== "unavailable") {
              yield* finishUnlaunched(row, "failed");
              yield* deps.notify;
            }
            return true;
          }
          const item = created.success;
          yield* sql`UPDATE bot_remote_inbox SET work_id = ${item.id} WHERE authority = ${row.authority} AND request_id = ${row.request_id} AND state = 'running'`;
          const current = yield* get(row.authority, row.request_id);
          const [currentPub] =
            yield* sql<Publication>`SELECT * FROM bot_remote_publications WHERE id = ${row.publication_id}`;
          const [currentGrant] = current?.grant_id
            ? yield* sql<{
                active: number;
              }>`SELECT active FROM bot_remote_grants WHERE id = ${current.grant_id}`
            : [undefined];
          if (
            !current ||
            current.state !== "running" ||
            current.stop_requested !== 0 ||
            !currentPub ||
            !(yield* validPublication(currentPub)) ||
            (current.grant_id !== null && currentGrant?.active !== 1) ||
            (payload.file &&
              (current.file_base64 !== row.file_base64 ||
                !validRemoteContent(payload.file, current.file_base64 ?? "")))
          )
            return true;
          const dispatched = yield* deps.work
            .dispatchLocked(
              {
                commandId: CommandId.make(row.dispatch_command),
                workId: item.id,
                text: payload.text,
                mode: "worktree",
                expectedRuntimeMode: pub.runtime_mode as RuntimeMode,
              },
              attachments,
            )
            .pipe(Effect.result);
          if (dispatched._tag === "Failure") {
            const [worker] = yield* sql<{
              state: string;
              run_id: string | null;
            }>`SELECT state, run_id FROM bot_work_workers WHERE command_id = ${row.dispatch_command}`;
            if (
              dispatched.failure.reason !== "unavailable" ||
              (worker?.state === "failed" && worker.run_id === null)
            ) {
              yield* finishUnlaunched(row, "failed");
            }
          }
          yield* deps.notify;
        }
        return true;
      }),
    ),
  );
  return { receive, act, read, readPending, tick };
});
