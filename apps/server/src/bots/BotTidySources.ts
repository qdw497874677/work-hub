// oxlint-disable effecttsgo/node-builtin-import -- source proofs use deterministic hashes.
import * as NodeCrypto from "node:crypto";
import {
  AuthStandardClientScopes,
  OrchestrationV2ConversationMessageJson,
  type BotId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { isSensitive, type TidySource } from "./BotTidyTypes.ts";

export const tidyOwner = (session: {
  readonly subject: string;
  readonly scopes: readonly string[];
}) =>
  ["one-time-token", "administrative-bootstrap", "cloud-connect", "desktop-bootstrap"].includes(
    session.subject,
  ) && AuthStandardClientScopes.every((scope) => session.scopes.includes(scope));

export const tidySourceMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE bot_tidy_sources (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL UNIQUE,
    command_id TEXT NOT NULL UNIQUE,
    text_sha256 TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX bot_tidy_sources_thread_seq ON bot_tidy_sources(thread_id, seq)`;
  yield* sql`CREATE INDEX bot_tidy_sources_bot_seq ON bot_tidy_sources(bot_id, seq)`;
});

const digest = (text: string) => NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");
const decodeMessage = Schema.decodeEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);

interface SourceRow {
  readonly seq: number;
  readonly thread_id: string;
  readonly message_id: string;
  readonly command_id: string;
  readonly session_id: string;
  readonly text_sha256: string;
  readonly payload: string;
  readonly created_at: string;
  readonly subject: string;
  readonly scopes: string;
  readonly expires_at: string;
}

const ownerSession = (
  session: { readonly subject: string; readonly scopes: string; readonly expires_at: string },
  now: number,
) => {
  try {
    const scopes: unknown = JSON.parse(session.scopes);
    return (
      Number.isFinite(Date.parse(session.expires_at)) &&
      Date.parse(session.expires_at) > now &&
      Array.isArray(scopes) &&
      scopes.every((scope) => typeof scope === "string") &&
      tidyOwner({ subject: session.subject, scopes })
    );
  } catch {
    return false;
  }
};

export const makeTidySources = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const authorized = Effect.fn("BotTidySources.authorized")(function* (sessionId: string) {
    const now = yield* Clock.currentTimeMillis;
    const [session] = yield* sql<{
      subject: string;
      scopes: string;
      expires_at: string;
    }>`SELECT subject, scopes, expires_at FROM auth_sessions
      WHERE session_id = ${sessionId} AND revoked_at IS NULL`;
    return session !== undefined && ownerSession(session, now);
  });

  // The event is checked on admission; retention may later remove it.
  const rows = (where: Statement.Fragment) => sql<SourceRow>`
    SELECT s.seq, s.thread_id, s.message_id, s.command_id, s.session_id, s.text_sha256,
      m.payload_json AS payload, m.created_at, a.subject, a.scopes, a.expires_at
    FROM bot_tidy_sources s
    JOIN bot_chats c ON c.thread_id = s.thread_id AND c.bot_id = s.bot_id
    JOIN bot_profiles b ON b.id = c.bot_id AND b.deleted_at IS NULL AND b.archived_at IS NULL AND b.paused = 0
    JOIN auth_sessions a ON a.session_id = s.session_id AND a.revoked_at IS NULL
    JOIN orchestration_v2_projection_threads t ON t.thread_id = s.thread_id
      AND t.archived_at IS NULL AND t.deleted_at IS NULL
      AND json_valid(t.payload_json) AND json_extract(t.payload_json, '$.linkOrigin') IS NULL
      AND json_extract(t.payload_json, '$.guestShare') IS NULL
      AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NULL
      AND COALESCE(json_extract(t.payload_json, '$.lineage.sideChat'), 0) = 0
      AND COALESCE(json_extract(t.payload_json, '$.lineage.workflowStep'), 0) = 0
      AND json_extract(t.payload_json, '$.delegatedFrom') IS NULL
      AND json_extract(t.payload_json, '$.workflowRun') IS NULL
      AND COALESCE(json_extract(t.payload_json, '$.handoff.state'), '') NOT IN ('departing', 'departed')
    JOIN orchestration_v2_projection_messages m ON m.message_id = s.message_id
      AND m.thread_id = s.thread_id AND m.role = 'user'
    WHERE ${where} AND NOT EXISTS (SELECT 1 FROM bot_room_members rm WHERE rm.thread_id = s.thread_id)
      AND NOT EXISTS (SELECT 1 FROM bot_work_workers w WHERE w.thread_id = s.thread_id)
    ORDER BY s.seq ASC LIMIT 256`;

  const validate = Effect.fn("BotTidySources.validate")(function* (
    row: SourceRow,
    now: number,
    payload = row.payload,
  ) {
    if (!ownerSession(row, now)) return null;
    const decoded = yield* decodeMessage(payload).pipe(Effect.result);
    if (decoded._tag === "Failure") return null;
    const m = decoded.success;
    const safe = (message: typeof m) =>
      message.id === row.message_id &&
      message.threadId === row.thread_id &&
      message.role === "user" &&
      message.createdBy === "user" &&
      (message.creationSource === "web" || message.creationSource === "mobile") &&
      message.context?.guest == null &&
      message.senderThreadId === undefined &&
      message.linkedSender === undefined &&
      message.scheduledTaskId === undefined &&
      message.notification === undefined &&
      message.idleCompaction === undefined &&
      message.workflowScript !== true &&
      message.delegatedCompletion === undefined &&
      message.attachments.length === 0 &&
      message.text.trim().length > 0 &&
      message.text.length <= 40_000 &&
      !isSensitive(message.text);
    if (!safe(m) || digest(m.text) !== row.text_sha256) return null;
    return { seq: row.seq, threadId: m.threadId, text: m.text } satisfies TidySource;
  });

  const record = Effect.fn("BotTidySources.record")(function* (
    sessionId: string,
    threadId: ThreadId,
    messageId: string,
    commandId: string,
    text: string,
  ) {
    yield* Effect.gen(function* () {
      if (!text.trim() || isSensitive(text) || !(yield* authorized(sessionId))) return;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const inserted = yield* sql<{
            seq: number;
          }>`INSERT INTO bot_tidy_sources (session_id, bot_id, thread_id, message_id, command_id, text_sha256)
          SELECT ${sessionId}, bot_id, ${threadId}, ${messageId}, ${commandId}, ${digest(text)} FROM bot_chats WHERE thread_id = ${threadId}
          ON CONFLICT DO NOTHING RETURNING seq`;
          if (inserted.length === 0) return;
          const [row] = yield* rows(
            sql`s.message_id = ${messageId} AND s.command_id = ${commandId} AND s.session_id = ${sessionId} AND s.text_sha256 = ${digest(text)}`,
          );
          const [event] = yield* sql<{ payload: string }>`SELECT e.payload_json AS payload
            FROM orchestration_command_receipts r
            JOIN orchestration_events e ON e.command_id = r.command_id AND e.stream_id = r.aggregate_id
              AND e.aggregate_kind = 'thread' AND e.application_event_version = 2
              AND e.event_type = 'message.updated' AND json_valid(e.payload_json)
              AND json_extract(e.payload_json, '$.id') = ${messageId}
            WHERE r.command_id = ${commandId} AND r.aggregate_kind = 'thread'
              AND r.aggregate_id = ${threadId} AND r.command_type = 'message.dispatch' AND r.status = 'accepted'
            LIMIT 1`;
          const now = yield* Clock.currentTimeMillis;
          if (
            !row ||
            !event ||
            !(yield* validate(row, now)) ||
            !(yield* validate(row, now, event.payload))
          ) {
            yield* sql`DELETE FROM bot_tidy_sources WHERE message_id = ${messageId} AND command_id = ${commandId} AND session_id = ${sessionId} AND text_sha256 = ${digest(text)}`;
          }
        }),
      );
    }).pipe(Effect.ignore);
  });

  const resolve = Effect.fn("BotTidySources.resolve")(function* (botId: BotId, seq: number) {
    const [row] = yield* rows(sql`c.bot_id = ${botId} AND s.seq = ${seq}`);
    return row ? yield* validate(row, yield* Clock.currentTimeMillis) : null;
  });

  const collect = Effect.fn("BotTidySources.collect")(function* (
    botId: BotId,
    cursor: number,
    sinceMs: number,
  ) {
    const candidates = yield* rows(sql`c.bot_id = ${botId} AND s.seq > ${cursor}`);
    const now = yield* Clock.currentTimeMillis;
    const messages: TidySource[] = [];
    const threads = new Set<string>();
    let next = cursor;
    let size = 0;
    for (const row of candidates) {
      if (!Number.isFinite(Date.parse(row.created_at)) || Date.parse(row.created_at) < sinceMs) {
        next = row.seq;
        continue;
      }
      const source = yield* validate(row, now);
      if (!source) {
        next = row.seq;
        continue;
      }
      if (
        (!threads.has(source.threadId) && threads.size >= 20) ||
        size + source.text.length > 40_000
      ) {
        return { messages, cursor: next, more: true };
      }
      threads.add(source.threadId);
      size += source.text.length;
      messages.push(source);
      next = row.seq;
    }
    return { messages, cursor: next, more: candidates.length === 256 };
  });
  return { record, collect, resolve, authorized };
});
