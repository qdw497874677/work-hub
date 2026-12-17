import { expect, it } from "@effect/vitest";
import { AuthStandardClientScopes, BotId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { makeTidySources, tidyOwner, tidySourceMigration } from "./BotTidySources.ts";

it("admits only supported full-scope owner principals", () => {
  for (const subject of [
    "one-time-token",
    "administrative-bootstrap",
    "cloud-connect",
    "desktop-bootstrap",
  ]) {
    expect(tidyOwner({ subject, scopes: AuthStandardClientScopes })).toBe(true);
    expect(tidyOwner({ subject, scopes: AuthStandardClientScopes.slice(1) })).toBe(false);
  }
  for (const subject of [
    "mcp-client",
    "managed-relay-bootstrap",
    "reusable-dev-token",
    "member:owner",
    "owner",
  ]) {
    expect(tidyOwner({ subject, scopes: AuthStandardClientScopes })).toBe(false);
  }
});

it.effect(
  "checks immutable provenance and current authorization, and pages without skipping eligible messages",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* tidySourceMigration;
      yield* sql`CREATE TABLE auth_sessions (session_id TEXT PRIMARY KEY, subject TEXT, scopes TEXT, expires_at TEXT, revoked_at TEXT)`;
      yield* sql`CREATE TABLE bot_chats (thread_id TEXT PRIMARY KEY, bot_id TEXT)`;
      yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, paused INTEGER)`;
      yield* sql`CREATE TABLE bot_room_members (thread_id TEXT)`;
      yield* sql`CREATE TABLE bot_work_workers (thread_id TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, archived_at TEXT, deleted_at TEXT, payload_json TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, created_at TEXT, payload_json TEXT)`;
      yield* sql`CREATE TABLE orchestration_command_receipts (command_id TEXT PRIMARY KEY, aggregate_kind TEXT, aggregate_id TEXT, command_type TEXT, status TEXT)`;
      yield* sql`CREATE TABLE orchestration_events (command_id TEXT, stream_id TEXT, aggregate_kind TEXT, application_event_version INTEGER, event_type TEXT, payload_json TEXT)`;
      const scopes = JSON.stringify(AuthStandardClientScopes);
      yield* sql`INSERT INTO auth_sessions VALUES ('owner', 'one-time-token', ${scopes}, '9999-01-01T00:00:00.000Z', NULL), ('limited', 'one-time-token', '[]', '9999-01-01T00:00:00.000Z', NULL), ('expired', 'one-time-token', ${scopes}, '1960-01-01T00:00:00.000Z', NULL), ('mcp', 'mcp-client', ${scopes}, '9999-01-01T00:00:00.000Z', NULL)`;
      yield* sql`INSERT INTO bot_profiles VALUES ('bot', NULL, NULL, 0), ('other', NULL, NULL, 0)`;
      yield* sql`INSERT INTO bot_chats VALUES ('chat', 'bot'), ('other-chat', 'other')`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('chat', NULL, NULL, '{}'), ('other-chat', NULL, NULL, '{}')`;
      const sources = yield* makeTidySources;
      expect(yield* sources.authorized("owner")).toBe(true);
      for (const id of ["limited", "expired", "mcp", "absent"])
        expect(yield* sources.authorized(id)).toBe(false);
      yield* sql`UPDATE auth_sessions SET expires_at = '1970-01-01T00:00:00Z' WHERE session_id = 'owner'`;
      expect(yield* sources.authorized("owner")).toBe(false);
      yield* sql`UPDATE auth_sessions SET expires_at = '1970-01-01T01:00:00+01:00' WHERE session_id = 'owner'`;
      expect(yield* sources.authorized("owner")).toBe(false);
      yield* sql`UPDATE auth_sessions SET expires_at = '9999-01-01T00:00:00.000Z' WHERE session_id = 'owner'`;
      const add = (
        id: string,
        text: string,
        overrides: Record<string, unknown> = {},
        thread = "chat",
      ) =>
        Effect.gen(function* () {
          const payload = JSON.stringify({
            id,
            threadId: thread,
            runId: null,
            nodeId: null,
            role: "user",
            createdBy: "user",
            creationSource: "web",
            text,
            attachments: [],
            streaming: false,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            ...overrides,
          });
          const command = `cmd-${id}`;
          yield* sql`INSERT INTO orchestration_v2_projection_messages VALUES (${id}, ${thread}, 'user', '2026-01-01T00:00:00.000Z', ${payload})`;
          yield* sql`INSERT INTO orchestration_command_receipts VALUES (${command}, 'thread', ${thread}, 'message.dispatch', 'accepted')`;
          yield* sql`INSERT INTO orchestration_events VALUES (${command}, ${thread}, 'thread', 2, 'message.updated', ${payload})`;
          yield* sources.record("owner", ThreadId.make(thread), id, command, text);
        });
      yield* add("first", "Remember my writing style.");
      yield* add("admission", "Admission proof.");
      yield* sql`DELETE FROM bot_tidy_sources WHERE message_id = 'admission'`;
      yield* sql`UPDATE orchestration_command_receipts SET status = 'rejected' WHERE command_id = 'cmd-admission'`;
      yield* sources.record(
        "owner",
        ThreadId.make("chat"),
        "admission",
        "cmd-admission",
        "Admission proof.",
      );
      expect(
        yield* sql`SELECT seq FROM bot_tidy_sources WHERE message_id = 'admission'`,
      ).toHaveLength(0);
      yield* sql`UPDATE orchestration_command_receipts SET status = 'accepted' WHERE command_id = 'cmd-admission'`;
      yield* sql`UPDATE orchestration_events SET payload_json = json_set(payload_json, '$.text', 'different') WHERE command_id = 'cmd-admission'`;
      yield* sources.record(
        "owner",
        ThreadId.make("chat"),
        "admission",
        "cmd-admission",
        "Admission proof.",
      );
      expect(
        yield* sql`SELECT seq FROM bot_tidy_sources WHERE message_id = 'admission'`,
      ).toHaveLength(0);
      yield* sql`DELETE FROM orchestration_events WHERE command_id = 'cmd-admission'`;
      yield* sources.record(
        "owner",
        ThreadId.make("chat"),
        "admission",
        "cmd-admission",
        "Admission proof.",
      );
      expect(
        yield* sql`SELECT seq FROM bot_tidy_sources WHERE message_id = 'admission'`,
      ).toHaveLength(0);
      yield* add("guest", "guest message", { context: { guest: { id: "guest" } } });
      yield* add("schedule", "scheduled message", { scheduledTaskId: "schedule" });
      yield* add("agent", "agent message", { createdBy: "agent" });
      yield* add("forward", "forwarded message", { senderThreadId: "chat" });
      yield* add("workflow", "workflow message", { workflowScript: true });
      yield* add("sensitive", "password is private");
      yield* add("remote", "remote message", { creationSource: "mcp" });
      yield* add("other", "other bot content", {}, "other-chat");
      yield* add("huge", "a ".repeat(20_001));
      yield* add("second", "b ".repeat(12_500));
      yield* add("third", "c ".repeat(10_000));
      const first = yield* sources.collect(BotId.make("bot"), 0, 0);
      expect(first.messages.map((m) => m.text.length)).toEqual([26, 25_000]);
      expect(first.more).toBe(true);
      const second = yield* sources.collect(BotId.make("bot"), first.cursor, 0);
      expect(second.messages.map((m) => m.text.length)).toEqual([20_000]);
      expect(second.more).toBe(false);
      const proof = first.messages[0]!;
      yield* sources.record("owner", ThreadId.make("chat"), "first", "cmd-first", "different text");
      expect(yield* sources.resolve(BotId.make("other"), proof.seq)).toBe(null);
      expect((yield* sources.resolve(BotId.make("bot"), proof.seq))?.text).toBe(proof.text);
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_set(payload_json, '$.text', 'edited') WHERE message_id = 'first'`;
      expect(yield* sources.resolve(BotId.make("bot"), proof.seq)).toBe(null);
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = (SELECT payload_json FROM orchestration_events WHERE command_id = 'cmd-first') WHERE message_id = 'first'`;
      yield* sql`DELETE FROM orchestration_events WHERE command_id = 'cmd-first'`;
      yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id = 'cmd-first'`;
      expect((yield* sources.resolve(BotId.make("bot"), proof.seq))?.text).toBe(proof.text);
      expect((yield* sources.collect(BotId.make("bot"), 0, 0)).messages[0]?.text).toBe(proof.text);
      yield* sql`UPDATE auth_sessions SET revoked_at = 'now' WHERE session_id = 'owner'`;
      expect(yield* sources.resolve(BotId.make("bot"), proof.seq)).toBe(null);
      yield* sql`UPDATE auth_sessions SET revoked_at = NULL WHERE session_id = 'owner'`;
      yield* sql`UPDATE bot_profiles SET paused = 1 WHERE id = 'bot'`;
      expect(yield* sources.resolve(BotId.make("bot"), proof.seq)).toBe(null);
      yield* sql`UPDATE bot_profiles SET paused = 0 WHERE id = 'bot'`;
      yield* sql`UPDATE bot_profiles SET archived_at = 'now' WHERE id = 'bot'`;
      expect(yield* sources.resolve(BotId.make("bot"), proof.seq)).toBe(null);
      yield* sql`UPDATE bot_profiles SET archived_at = NULL WHERE id = 'bot'`;
      yield* sql`UPDATE bot_chats SET bot_id = 'other' WHERE thread_id = 'chat'`;
      expect(yield* sources.resolve(BotId.make("other"), proof.seq)).toBe(null);
      yield* sql`UPDATE bot_chats SET bot_id = 'bot' WHERE thread_id = 'chat'`;
      yield* sql`INSERT INTO bot_room_members VALUES ('chat')`;
      expect(yield* sources.resolve(BotId.make("bot"), proof.seq)).toBe(null);
      yield* sql`DELETE FROM bot_room_members WHERE thread_id = 'chat'`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = 'now' WHERE thread_id = 'chat'`;
      expect(yield* sources.resolve(BotId.make("bot"), proof.seq)).toBe(null);
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'chat'`;
      for (const payload of [
        '{"guestShare":{"id":"guest"}}',
        '{"linkOrigin":{"environmentId":"remote"}}',
        '{"lineage":{"parentThreadId":"parent"}}',
        '{"lineage":{"sideChat":true}}',
        '{"lineage":{"workflowStep":true}}',
        '{"delegatedFrom":{}}',
        '{"workflowRun":{}}',
      ]) {
        yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${payload} WHERE thread_id = 'chat'`;
        expect(yield* sources.resolve(BotId.make("bot"), proof.seq)).toBe(null);
      }
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{}' WHERE thread_id = 'chat'`;
      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'first'`;
      expect(yield* sources.resolve(BotId.make("bot"), proof.seq)).toBe(null);

      for (let index = 0; index < 21; index++) {
        const thread = `batch-${index}`;
        yield* sql`INSERT INTO bot_chats VALUES (${thread}, 'bot')`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${thread}, NULL, NULL, '{}')`;
        yield* add(`batch-message-${index}`, `message ${index}`, {}, thread);
      }
      const batch = yield* sources.collect(BotId.make("bot"), second.cursor, 0);
      expect(batch.messages).toHaveLength(20);
      expect(batch.more).toBe(true);
      const last = yield* sources.collect(BotId.make("bot"), batch.cursor, 0);
      expect(last.messages).toHaveLength(1);
      expect(last.more).toBe(false);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
