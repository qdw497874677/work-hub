import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  BotError,
  BotId,
  BotWorkId,
  ChatAttachmentId,
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import { remoteInboxMigration } from "../persistence/Migrations/BotRemoteInboxSchema.ts";
import { inboxFilesMigration } from "../persistence/Migrations/156_BotRemoteFiles.ts";
import { canStartRemoteWorker, makeRemoteInbox } from "./BotRemoteInbox.ts";
import { remoteDigest } from "./BotRemoteDigest.ts";
import type { BotProfiles } from "./BotProfiles.ts";
import type { makeBotThreads } from "./BotThreads.ts";
import { botWorkerIds, type makeBotWork } from "./BotWork.ts";

it.effect(
  "requires one-time approval, verifies transfer retries, and dispatches only verified files",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, model_selection_json TEXT, runtime_mode TEXT, policy_json TEXT, paused INTEGER, archived_at TEXT, deleted_at TEXT)`;
      yield* sql`CREATE TABLE bot_project_grants (bot_id TEXT, project_id TEXT, mode TEXT)`;
      yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, archived_at TEXT, deleted_at TEXT)`;
      yield* sql`CREATE TABLE orchestration_command_receipts (command_id TEXT, aggregate_kind TEXT, aggregate_id TEXT, command_type TEXT, status TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_messages (thread_id TEXT, message_id TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, payload_json TEXT)`;
      yield* sql`CREATE TABLE bot_work_workers (command_id TEXT, thread_id TEXT, message_id TEXT, state TEXT, run_id TEXT, delivery_error TEXT)`;
      yield* remoteInboxMigration;
      yield* inboxFilesMigration;
      const model = { instanceId: ProviderInstanceId.make("test"), model: "model" };
      yield* sql`INSERT INTO bot_profiles VALUES ('bot', ${JSON.stringify(model)}, 'full-access', NULL, 0, NULL, NULL)`;
      yield* sql`INSERT INTO bot_project_grants VALUES ('bot', 'project', 'worktree')`;
      yield* sql`INSERT INTO projection_projects VALUES ('project', NULL, NULL)`;
      yield* sql`INSERT INTO bot_remote_publications VALUES ('pub', 'peer', 'authority', 'bot', 'project', 'Bot', ${JSON.stringify(model)}, 'full-access', 'worktree', 1)`;
      yield* sql`INSERT INTO bot_remote_grants VALUES ('grant', 'pub', 'authority', 'peer', 'source', 'Source', 'consult', 1)`;
      const peer = { peerId: "peer", authority: "authority", connected: true };
      let peers = [peer];
      const carrier = {
        peers: () => peers,
        call: () => Effect.die("unused"),
        register: () => Effect.void,
      };
      const profiles = {
        withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
        requireActive: () =>
          Effect.succeed({
            id: BotId.make("bot"),
            runtimeMode: "full-access",
            modelSelection: model,
          }),
        getGrant: () => Effect.succeed("worktree" as const),
      } as unknown as BotProfiles["Service"];
      const native = {
        findRun: () => Effect.succeed(null),
        cancel: () => Effect.void,
      } as unknown as Effect.Success<typeof makeBotThreads>;
      let dispatches = 0;
      let received = "";
      let discarded = 0;
      let discardFails = false;
      const attachment = {
        type: "file" as const,
        id: ChatAttachmentId.make("attachment"),
        name: "note.txt",
        mimeType: "text/plain",
        sizeBytes: 4000,
      };
      const files = {
        stage: () => Effect.die("unused"),
        materialize: (_thread: ThreadId, _file: unknown, base64: string) =>
          Effect.sync(() => {
            received = base64;
            return attachment;
          }),
        discard: () =>
          discardFails
            ? Effect.fail(new BotError({ reason: "unavailable", detail: "test" }))
            : Effect.sync(() => {
                discarded++;
              }),
      };
      const work = {
        createLocked: () => Effect.succeed({ id: BotWorkId.make("work") }),
        dispatchLocked: (_input: unknown, attachments: readonly unknown[]) =>
          Effect.sync(() => {
            expect(attachments).toEqual([attachment]);
            dispatches++;
          }),
      } as unknown as Effect.Success<ReturnType<typeof makeBotWork>>;
      const inbox = yield* makeRemoteInbox({
        profiles,
        native,
        work,
        carrier,
        files,
        notify: Effect.void,
      });
      const bytes = Buffer.alloc(4000, 65);
      const file = {
        name: "note.txt",
        mimeType: "text/plain",
        sizeBytes: bytes.length,
        sha256: "0be9c4ddcb61a41f9ab4b420833c13b2f30312fac1231defce7b972b710c7d5e",
      };
      const payload = {
        sourceBotId: BotId.make("source"),
        sourceLabel: "Source",
        publicationId: "pub",
        operation: "consult" as const,
        text: "Question?",
        acceptance: null,
        file,
      };
      const digest = remoteDigest(payload);
      const requestId = "00000000-0000-4000-8000-000000000011";
      const submit = { type: "submit" as const, requestId, digest, payload };
      const chunk = {
        type: "chunk" as const,
        requestId,
        digest,
        offset: 0,
        data: bytes.subarray(0, 3072).toString("base64"),
      };
      expect(yield* inbox.receive(peer, submit)).toMatchObject({ state: "pending" });
      const denyId = "00000000-0000-4000-8000-000000000020";
      yield* inbox.receive(peer, { ...submit, requestId: denyId });
      yield* inbox.act({ type: "decide", ...peer, requestId: denyId, digest, decision: "deny" });
      expect(
        yield* inbox.receive(peer, { type: "status", requestId: denyId, digest }),
      ).toMatchObject({ state: "denied" });
      expect((yield* inbox.receive(peer, chunk).pipe(Effect.result))._tag).toBe("Failure");
      expect(
        (yield* inbox
          .act({ type: "decide", ...peer, requestId, digest, decision: "always" })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      expect(
        (yield* inbox
          .act({ type: "decide", ...peer, requestId, digest, decision: "once" })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      yield* inbox.act({ type: "decide", ...peer, requestId, digest, decision: "file-once" });
      expect(yield* inbox.tick).toBe(true);
      expect(yield* inbox.receive(peer, chunk)).toMatchObject({
        state: "transferring",
        nextOffset: 3072,
      });
      expect(
        (yield* inbox
          .receive(peer, { ...chunk, data: Buffer.alloc(3072, 66).toString("base64") })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      const restarted = yield* makeRemoteInbox({
        profiles,
        native,
        work,
        carrier,
        files,
        notify: Effect.void,
      });
      expect(yield* restarted.receive(peer, { type: "status", requestId, digest })).toMatchObject({
        state: "transferring",
        nextOffset: 3072,
      });
      expect(yield* inbox.receive(peer, chunk)).toMatchObject({
        state: "transferring",
        nextOffset: 3072,
      });
      expect(yield* inbox.receive(peer, { ...chunk, offset: 3999 })).toMatchObject({
        state: "transferring",
        nextOffset: 3072,
      });
      expect(
        (yield* inbox.receive(peer, { ...chunk, digest: "0".repeat(64) }).pipe(Effect.result))._tag,
      ).toBe("Failure");
      expect(
        (yield* inbox.receive(peer, { ...chunk, offset: 3072, data: "!!!!" }).pipe(Effect.result))
          ._tag,
      ).toBe("Failure");
      expect(
        yield* inbox.receive(peer, {
          ...chunk,
          offset: 3072,
          data: bytes.subarray(3072).toString("base64"),
        }),
      ).toMatchObject({ state: "running" });
      yield* inbox.tick;
      expect(dispatches).toBe(1);
      expect(received).toBe(bytes.toString("base64"));

      const badId = "00000000-0000-4000-8000-000000000012";
      yield* inbox.receive(peer, { ...submit, requestId: badId });
      yield* inbox.act({
        type: "decide",
        ...peer,
        requestId: badId,
        digest,
        decision: "file-once",
      });
      yield* inbox.receive(peer, { ...chunk, requestId: badId });
      const bad = Buffer.alloc(bytes.length - 3072, 66).toString("base64");
      expect(
        yield* inbox.receive(peer, { ...chunk, requestId: badId, offset: 3072, data: bad }),
      ).toMatchObject({ state: "failed" });
      const [failed] = yield* sql<{
        file_base64: string | null;
      }>`SELECT file_base64 FROM bot_remote_inbox WHERE request_id = ${badId}`;
      expect(failed?.file_base64).toBeNull();

      const stopId = "00000000-0000-4000-8000-000000000013";
      yield* inbox.receive(peer, { ...submit, requestId: stopId });
      yield* inbox.act({
        type: "decide",
        ...peer,
        requestId: stopId,
        digest,
        decision: "file-once",
      });
      yield* inbox.receive(peer, { ...chunk, requestId: stopId });
      expect(yield* inbox.receive(peer, { type: "stop", requestId: stopId, digest })).toMatchObject(
        { state: "stopped" },
      );
      expect(
        yield* inbox.receive(peer, {
          ...chunk,
          requestId: stopId,
          offset: 3072,
          data: bytes.subarray(3072).toString("base64"),
        }),
      ).toMatchObject({ state: "stopped" });
      const [stopped] = yield* sql<{
        file_base64: string | null;
      }>`SELECT file_base64 FROM bot_remote_inbox WHERE request_id = ${stopId}`;
      expect(stopped?.file_base64).toBeNull();

      const textPayload = {
        sourceBotId: payload.sourceBotId,
        sourceLabel: payload.sourceLabel,
        publicationId: payload.publicationId,
        operation: payload.operation,
        text: payload.text,
        acceptance: payload.acceptance,
      };
      const textId = "00000000-0000-4000-8000-000000000015";
      const textDigest = remoteDigest(textPayload);
      yield* inbox.receive(peer, {
        type: "submit",
        requestId: textId,
        digest: textDigest,
        payload: textPayload,
      });
      // The existing grant authorizes text automatically; remove it to exercise a pending decision.
      yield* sql`UPDATE bot_remote_grants SET active = 0 WHERE id = 'grant'`;
      const pendingTextId = "00000000-0000-4000-8000-000000000016";
      yield* inbox.receive(peer, {
        type: "submit",
        requestId: pendingTextId,
        digest: textDigest,
        payload: textPayload,
      });
      expect(
        (yield* inbox
          .act({
            type: "decide",
            ...peer,
            requestId: pendingTextId,
            digest: textDigest,
            decision: "file-once",
          })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      yield* inbox.act({
        type: "decide",
        ...peer,
        requestId: pendingTextId,
        digest: textDigest,
        decision: "deny",
      });

      const expireId = "00000000-0000-4000-8000-000000000017";
      yield* inbox.receive(peer, { ...submit, requestId: expireId });
      yield* inbox.act({
        type: "decide",
        ...peer,
        requestId: expireId,
        digest,
        decision: "file-once",
      });
      yield* inbox.receive(peer, { ...chunk, requestId: expireId });
      peers = [];
      yield* TestClock.adjust("23 hours");
      yield* inbox.receive(peer, chunk).pipe(Effect.result);
      const [beforeExpiry] = yield* sql<{
        state: string;
      }>`SELECT state FROM bot_remote_inbox WHERE request_id = ${expireId}`;
      expect(beforeExpiry?.state).toBe("transferring");
      expect(yield* inbox.tick).toBe(true);
      const [offline] = yield* sql<{
        state: string;
      }>`SELECT state FROM bot_remote_inbox WHERE request_id = ${expireId}`;
      expect(offline?.state).toBe("transferring");
      peers = [peer];
      yield* inbox.receive(peer, { ...chunk, requestId: expireId });
      yield* TestClock.adjust("2 hours");
      expect(
        yield* inbox.receive(peer, {
          ...chunk,
          requestId: expireId,
          offset: 3072,
          data: bytes.subarray(3072).toString("base64"),
        }),
      ).toMatchObject({ state: "failed" });
      const expireTickId = "00000000-0000-4000-8000-000000000021";
      yield* inbox.receive(peer, { ...submit, requestId: expireTickId });
      yield* inbox.act({
        type: "decide",
        ...peer,
        requestId: expireTickId,
        digest,
        decision: "file-once",
      });
      yield* inbox.receive(peer, { ...chunk, requestId: expireTickId });
      peers = [];
      yield* TestClock.adjust("25 hours");
      const restartedExpired = yield* makeRemoteInbox({
        profiles,
        native,
        work,
        carrier,
        files,
        notify: Effect.void,
      });
      yield* restartedExpired.tick;
      const [expired] = yield* sql<{
        state: string;
        file_base64: string | null;
      }>`SELECT state, file_base64 FROM bot_remote_inbox WHERE request_id = ${expireTickId}`;
      expect(expired).toEqual({ state: "failed", file_base64: null });
      peers = [peer];

      const changedId = "00000000-0000-4000-8000-000000000018";
      yield* inbox.receive(peer, { ...submit, requestId: changedId });
      yield* inbox.act({
        type: "decide",
        ...peer,
        requestId: changedId,
        digest,
        decision: "file-once",
      });
      peers = [{ ...peer, authority: "new-authority" }];
      yield* inbox.tick;
      const [changed] = yield* sql<{
        state: string;
        file_base64: string | null;
      }>`SELECT state, file_base64 FROM bot_remote_inbox WHERE request_id = ${changedId}`;
      expect(changed).toEqual({ state: "revoked", file_base64: null });
      peers = [peer];

      // A verified but unlaunched file stays retryable if discard fails.
      const cleanupId = "00000000-0000-4000-8000-000000000019";
      yield* inbox.receive(peer, { ...submit, requestId: cleanupId });
      yield* inbox.act({
        type: "decide",
        ...peer,
        requestId: cleanupId,
        digest,
        decision: "file-once",
      });
      yield* inbox.receive(peer, { ...chunk, requestId: cleanupId });
      yield* inbox.receive(peer, {
        ...chunk,
        requestId: cleanupId,
        offset: 3072,
        data: bytes.subarray(3072).toString("base64"),
      });
      yield* inbox.receive(peer, { type: "stop", requestId: cleanupId, digest });
      discardFails = true;
      // Other rows may be selected first by the round-robin tick.
      for (let i = 0; i < 4; i++) yield* inbox.tick.pipe(Effect.result);
      const [stillRunning] = yield* sql<{
        state: string;
      }>`SELECT state FROM bot_remote_inbox WHERE request_id = ${cleanupId}`;
      expect(stillRunning?.state).toBe("running");
      discardFails = false;
      for (let i = 0; i < 4; i++) yield* inbox.tick.pipe(Effect.result);
      const [cleaned] = yield* sql<{
        state: string;
        file_base64: string | null;
      }>`SELECT state, file_base64 FROM bot_remote_inbox WHERE request_id = ${cleanupId}`;
      expect(cleaned).toEqual({ state: "stopped", file_base64: null });
      expect(discarded).toBeGreaterThan(0);

      const acceptedId = "00000000-0000-4000-8000-000000000022";
      yield* inbox.receive(peer, { ...submit, requestId: acceptedId });
      yield* inbox.act({
        type: "decide",
        ...peer,
        requestId: acceptedId,
        digest,
        decision: "file-once",
      });
      yield* inbox.receive(peer, { ...chunk, requestId: acceptedId });
      yield* inbox.receive(peer, {
        ...chunk,
        requestId: acceptedId,
        offset: 3072,
        data: bytes.subarray(3072).toString("base64"),
      });
      const [reserved] = yield* sql<{
        dispatch_command: string;
        thread_id: string;
      }>`SELECT dispatch_command, thread_id FROM bot_remote_inbox WHERE request_id = ${acceptedId}`;
      const launchCommand = botWorkerIds(CommandId.make(reserved!.dispatch_command)).launchCommand;
      yield* sql`INSERT INTO orchestration_command_receipts VALUES (${launchCommand}, 'thread', ${reserved!.thread_id}, 'thread.create', 'accepted')`;
      yield* inbox.receive(peer, { type: "stop", requestId: acceptedId, digest });
      const discardedBeforeAccepted = discarded;
      for (let i = 0; i < 4; i++) yield* inbox.tick.pipe(Effect.result);
      expect(discarded).toBe(discardedBeforeAccepted);
      const [accepted] = yield* sql<{
        state: string;
        file_base64: string | null;
      }>`SELECT state, file_base64 FROM bot_remote_inbox WHERE request_id = ${acceptedId}`;
      expect(accepted?.state).toBe("running");
      expect(accepted?.file_base64).not.toBeNull();

      const revokedId = "00000000-0000-4000-8000-000000000014";
      yield* inbox.receive(peer, { ...submit, requestId: revokedId });
      yield* inbox.act({
        type: "decide",
        ...peer,
        requestId: revokedId,
        digest,
        decision: "file-once",
      });
      yield* inbox.receive(peer, { ...chunk, requestId: revokedId });
      yield* inbox.act({ type: "unpublish", publicationId: "pub" });
      expect(
        yield* inbox.receive(peer, {
          ...chunk,
          requestId: revokedId,
          offset: 3072,
          data: bytes.subarray(3072).toString("base64"),
        }),
      ).toMatchObject({ state: "revoked" });
      const [revoked] = yield* sql<{
        file_base64: string | null;
      }>`SELECT file_base64 FROM bot_remote_inbox WHERE request_id = ${revokedId}`;
      expect(revoked?.file_base64).toBeNull();
      expect(dispatches).toBe(1);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "reserves each remote request once and invalidates provider admission on privilege changes",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, model_selection_json TEXT, runtime_mode TEXT, policy_json TEXT, paused INTEGER, archived_at TEXT, deleted_at TEXT)`;
      yield* sql`CREATE TABLE bot_project_grants (bot_id TEXT, project_id TEXT, mode TEXT)`;
      yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, archived_at TEXT, deleted_at TEXT)`;
      yield* remoteInboxMigration;
      yield* inboxFilesMigration;
      const model = { instanceId: ProviderInstanceId.make("test"), model: "model" };
      const json = JSON.stringify(model);
      yield* sql`INSERT INTO bot_profiles VALUES ('bot', ${json}, 'full-access', NULL, 0, NULL, NULL)`;
      yield* sql`INSERT INTO bot_project_grants VALUES ('bot', 'project', 'worktree')`;
      yield* sql`INSERT INTO projection_projects VALUES ('project', NULL, NULL)`;
      yield* sql`INSERT INTO bot_remote_publications VALUES ('pub', 'peer', 'authority', 'bot', 'project', 'Bot', ${json}, 'full-access', 'worktree', 1)`;
      yield* sql`INSERT INTO bot_remote_inbox (authority, request_id, digest, peer_id, publication_id, target_bot_id, project_id, state, created_at, thread_id, message_id) VALUES ('authority', 'request', 'digest', 'peer', 'pub', 'bot', 'project', 'running', '2026-01-01T00:00:00.000Z', 'thread', 'message')`;
      const duplicate =
        yield* sql`INSERT INTO bot_remote_inbox (authority, request_id, digest, peer_id, state, created_at) VALUES ('authority', 'request', 'other', 'peer', 'pending', '2026-01-01T00:00:00.000Z')`.pipe(
          Effect.result,
        );
      expect(duplicate._tag).toBe("Failure");
      const carrier = {
        peers: () => [{ peerId: "peer", authority: "authority", connected: true }],
        call: () => Effect.die("unused"),
        register: () => Effect.void,
      };
      const input = {
        threadId: ThreadId.make("thread"),
        messageId: MessageId.make("message"),
        modelSelection: model,
        runtimeMode: "full-access" as const,
        enabled: true,
      };
      expect(yield* canStartRemoteWorker(sql, carrier, input)).toBe(true);
      expect(yield* canStartRemoteWorker(sql, carrier, { ...input, enabled: false })).toBe(false);
      expect(
        yield* canStartRemoteWorker(sql, carrier, { ...input, messageId: MessageId.make("other") }),
      ).toBe(false);
      expect(
        yield* canStartRemoteWorker(sql, undefined, {
          ...input,
          threadId: ThreadId.make("local"),
          enabled: false,
        }),
      ).toBe(true);
      yield* sql`UPDATE bot_profiles SET policy_json = '{"workerLimit":1}' WHERE id = 'bot'`;
      expect(yield* canStartRemoteWorker(sql, carrier, input)).toBe(false);
      const [row] = yield* sql<{
        state: string;
        reply: string | null;
      }>`SELECT state, reply FROM bot_remote_inbox WHERE request_id = 'request'`;
      expect(row).toEqual({ state: "revoked-running", reply: null });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "deduplicates submissions, persists stop tombstones and revokes approved work before dispatch",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, model_selection_json TEXT, runtime_mode TEXT, policy_json TEXT, paused INTEGER, archived_at TEXT, deleted_at TEXT)`;
      yield* sql`CREATE TABLE bot_project_grants (bot_id TEXT, project_id TEXT, mode TEXT)`;
      yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, archived_at TEXT, deleted_at TEXT)`;
      yield* sql`CREATE TABLE orchestration_command_receipts (command_id TEXT, aggregate_kind TEXT, aggregate_id TEXT, command_type TEXT, status TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_messages (thread_id TEXT, message_id TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, payload_json TEXT)`;
      yield* sql`CREATE TABLE bot_work_workers (command_id TEXT, thread_id TEXT, message_id TEXT, state TEXT, run_id TEXT, delivery_error TEXT)`;
      yield* remoteInboxMigration;
      yield* inboxFilesMigration;
      const model = { instanceId: ProviderInstanceId.make("test"), model: "model" };
      const bot = {
        id: BotId.make("bot"),
        handle: "bot",
        displayName: "Bot",
        avatar: "",
        purpose: "",
        paused: false,
        modelSelection: model,
        runtimeMode: "full-access" as const,
        homeThreadId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      yield* sql`INSERT INTO bot_profiles VALUES ('bot', ${JSON.stringify(model)}, 'full-access', NULL, 0, NULL, NULL)`;
      yield* sql`INSERT INTO bot_project_grants VALUES ('bot', 'project', 'worktree')`;
      yield* sql`INSERT INTO projection_projects VALUES ('project', NULL, NULL)`;
      const peer = { peerId: "peer", authority: "authority", connected: true };
      const carrier = {
        peers: () => [peer],
        call: () => Effect.die("unused"),
        register: () => Effect.void,
      };
      const profiles = {
        withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
        requireActive: () => Effect.succeed(bot),
        getGrant: () => Effect.succeed("worktree" as const),
      } as unknown as BotProfiles["Service"];
      let dispatches = 0;
      const native = {
        findRun: () => Effect.succeed(null),
        cancel: () => Effect.void,
      } as unknown as Effect.Success<typeof makeBotThreads>;
      const work = {
        createLocked: () => Effect.die("unexpected create"),
        dispatchLocked: () =>
          Effect.sync(() => {
            dispatches++;
          }),
      } as unknown as Effect.Success<ReturnType<typeof makeBotWork>>;
      const inbox = yield* makeRemoteInbox({
        profiles,
        native,
        work,
        carrier,
        notify: Effect.void,
      });
      yield* inbox.act({
        type: "publish",
        ...peer,
        botId: bot.id,
        projectId: ProjectId.make("project"),
      });
      const publication = (yield* inbox.read).publications[0]!;
      const payload = {
        sourceBotId: BotId.make("source"),
        sourceLabel: "Source",
        publicationId: publication.publicationId,
        operation: "consult" as const,
        text: "Question?",
        acceptance: null,
      };
      const digest = remoteDigest(payload);
      const submit = {
        type: "submit" as const,
        requestId: "00000000-0000-4000-8000-000000000001",
        digest,
        payload,
      };
      expect(yield* inbox.receive(peer, submit)).toMatchObject({ state: "pending" });
      yield* sql`INSERT INTO bot_remote_inbox (authority, request_id, digest, peer_id, publication_id, payload_json, target_bot_id, target_label, project_id, state, created_at)
        SELECT authority, 'history-' || n, digest, peer_id, publication_id, payload_json, target_bot_id, target_label, project_id, 'failed', created_at
        FROM bot_remote_inbox, (WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n < 205) SELECT n FROM numbers)
        WHERE request_id = ${submit.requestId}`;
      expect((yield* inbox.readPending).incoming).toHaveLength(1);
      expect((yield* inbox.readPending).publications).toHaveLength(0);
      expect(yield* inbox.receive(peer, submit)).toMatchObject({ state: "pending" });
      const otherId = "00000000-0000-4000-8000-000000000088";
      yield* inbox.receive(peer, { ...submit, requestId: otherId });
      yield* inbox.act({
        type: "decide",
        ...peer,
        requestId: submit.requestId,
        digest,
        decision: "always",
      });
      yield* inbox.act({ type: "decide", ...peer, requestId: otherId, digest, decision: "always" });
      expect((yield* inbox.read).grants).toHaveLength(1);
      const [managedGrant] = (yield* inbox.read).grants;
      yield* sql`INSERT INTO bot_remote_grants (id, publication_id, authority, peer_id, source_bot_id, source_label, operation)
        SELECT 'limit-' || n, ${publication.publicationId}, ${peer.authority}, ${peer.peerId}, 'source-' || n, 'Source', 'consult'
        FROM (WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n < 199) SELECT n FROM numbers)`;
      expect((yield* inbox.read).grants).toHaveLength(200);
      yield* inbox.act({ type: "revoke", grantId: managedGrant!.grantId });
      expect((yield* inbox.read).grants).toHaveLength(199);
      const duplicateGrant =
        yield* sql`INSERT INTO bot_remote_grants SELECT 'duplicate', publication_id, authority, peer_id, source_bot_id, source_label, operation, active FROM bot_remote_grants WHERE active = 1 LIMIT 1`.pipe(
          Effect.result,
        );
      expect(duplicateGrant._tag).toBe("Failure");
      expect(
        (yield* inbox
          .receive(peer, { ...submit, payload: { ...payload, text: "different" } })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      yield* inbox.act({ type: "unpublish", publicationId: publication.publicationId });
      expect(
        yield* inbox.receive(peer, {
          type: "status",
          requestId: "00000000-0000-4000-8000-000000000001",
          digest,
        }),
      ).toMatchObject({ state: "revoked-running" });
      expect(yield* inbox.tick).toBe(true);
      expect(yield* inbox.tick).toBe(true);
      expect(yield* inbox.tick).toBe(false);
      expect(
        yield* inbox.receive(peer, {
          ...submit,
          requestId: "00000000-0000-4000-8000-000000000099",
        }),
      ).toMatchObject({ state: "revoked", reply: null });
      expect(
        yield* inbox.receive(peer, {
          type: "status",
          requestId: "00000000-0000-4000-8000-000000000099",
          digest,
        }),
      ).toMatchObject({ state: "revoked" });
      expect((yield* inbox.readPending).incoming).toHaveLength(0);
      expect(dispatches).toBe(0);
      expect(
        yield* inbox.receive(peer, {
          type: "stop",
          requestId: "00000000-0000-4000-8000-000000000003",
          digest,
        }),
      ).toMatchObject({ state: "stopped" });
      expect(
        yield* inbox.receive(peer, {
          ...submit,
          requestId: "00000000-0000-4000-8000-000000000003",
        }),
      ).toMatchObject({
        state: "stopped",
      });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("recovers the same isolated dispatch and reports only the original final run", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, model_selection_json TEXT, runtime_mode TEXT, policy_json TEXT, paused INTEGER, archived_at TEXT, deleted_at TEXT)`;
    yield* sql`CREATE TABLE bot_project_grants (bot_id TEXT, project_id TEXT, mode TEXT)`;
    yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, archived_at TEXT, deleted_at TEXT)`;
    yield* sql`CREATE TABLE orchestration_command_receipts (command_id TEXT, aggregate_kind TEXT, aggregate_id TEXT, command_type TEXT, status TEXT)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_messages (thread_id TEXT, message_id TEXT)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, payload_json TEXT)`;
    yield* sql`CREATE TABLE bot_work_workers (command_id TEXT, thread_id TEXT, message_id TEXT, state TEXT, run_id TEXT, delivery_error TEXT)`;
    yield* remoteInboxMigration;
    yield* inboxFilesMigration;
    const model = { instanceId: ProviderInstanceId.make("test"), model: "model" };
    const bot = {
      id: BotId.make("bot"),
      handle: "bot",
      displayName: "Bot",
      avatar: "",
      purpose: "",
      paused: false,
      modelSelection: model,
      runtimeMode: "full-access" as const,
      homeThreadId: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    yield* sql`INSERT INTO bot_profiles VALUES ('bot', ${JSON.stringify(model)}, 'full-access', NULL, 0, NULL, NULL)`;
    yield* sql`INSERT INTO bot_project_grants VALUES ('bot', 'project', 'worktree')`;
    yield* sql`INSERT INTO projection_projects VALUES ('project', NULL, NULL)`;
    const peer = { peerId: "peer", authority: "authority", connected: true };
    const carrier = {
      peers: () => [peer],
      call: () => Effect.die("unused"),
      register: () => Effect.void,
    };
    let enabled = true;
    let grant: "worktree" | null = "worktree";
    const profiles = {
      withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
      requireActive: () =>
        enabled
          ? Effect.succeed(bot)
          : Effect.fail(new BotError({ reason: "disabled", detail: "Disabled" })),
      getGrant: () => Effect.succeed(grant),
    } as unknown as BotProfiles["Service"];
    let complete = false;
    let answer: string | null = "answer";
    let dispatches = 0;
    let nativeState: "pending" | "stopped" | "completed" = "pending";
    let cancelled = 0;
    const native = {
      findRun: (threadId: ThreadId) =>
        Effect.sync(() => ({
          runId: RunId.make("run"),
          state: complete ? "completed" : threadId === stoppedThread ? nativeState : "pending",
          reply: complete ? answer : null,
        })),
      cancel: () =>
        Effect.sync(() => {
          cancelled++;
        }),
    } as unknown as Effect.Success<typeof makeBotThreads>;
    const work = {
      createLocked: (input: { source: unknown; acceptance: string }) =>
        Effect.sync(() => {
          expect(input.source).toBeNull();
          expect(input.acceptance).toBe("Deliver a report");
          return { id: BotWorkId.make("work") };
        }),
      dispatchLocked: (input: { commandId: CommandId; mode: string }) =>
        Effect.gen(function* () {
          dispatches++;
          expect(input.mode).toBe("worktree");
          const ids = botWorkerIds(input.commandId);
          yield* sql`INSERT INTO orchestration_command_receipts VALUES (${ids.launchCommand}, 'thread', ${ids.threadId}, 'thread.create', 'accepted')`;
          return { threadId: ids.threadId, runId: RunId.make("run") };
        }),
    } as unknown as Effect.Success<ReturnType<typeof makeBotWork>>;
    let stoppedThread: ThreadId | null = null;
    let inbox = yield* makeRemoteInbox({ profiles, native, work, carrier, notify: Effect.void });
    yield* inbox.act({
      type: "publish",
      ...peer,
      botId: bot.id,
      projectId: ProjectId.make("project"),
    });
    const publication = (yield* inbox.read).publications[0]!;
    const payload = {
      sourceBotId: BotId.make("source"),
      sourceLabel: "Source",
      publicationId: publication.publicationId,
      operation: "delegate" as const,
      text: "Do work",
      acceptance: "Deliver a report",
    };
    const digest = remoteDigest(payload);
    yield* inbox.receive(peer, {
      type: "submit",
      requestId: "00000000-0000-4000-8000-000000000001",
      digest,
      payload,
    });
    yield* inbox.act({
      type: "decide",
      ...peer,
      requestId: "00000000-0000-4000-8000-000000000001",
      digest,
      decision: "once",
    });
    yield* inbox.tick;
    inbox = yield* makeRemoteInbox({ profiles, native, work, carrier, notify: Effect.void });
    yield* inbox.tick;
    expect(dispatches).toBe(1);
    complete = true;
    yield* inbox.tick;
    expect(
      yield* inbox.receive(peer, {
        type: "status",
        requestId: "00000000-0000-4000-8000-000000000001",
        digest,
      }),
    ).toMatchObject({ state: "completed", reply: "answer", threadId: null });
    enabled = false;
    grant = null;
    expect(
      yield* inbox.receive(peer, {
        type: "status",
        requestId: "00000000-0000-4000-8000-000000000001",
        digest,
      }),
    ).toMatchObject({ state: "revoked", reply: null });
    expect(
      yield* inbox.receive(peer, {
        type: "stop",
        requestId: "00000000-0000-4000-8000-000000000001",
        digest,
      }),
    ).toMatchObject({ state: "revoked", reply: null });
    enabled = true;
    grant = "worktree";
    complete = false;
    answer = null;
    yield* inbox.receive(peer, {
      type: "submit",
      requestId: "00000000-0000-4000-8000-000000000002",
      digest,
      payload,
    });
    yield* inbox.act({
      type: "decide",
      ...peer,
      requestId: "00000000-0000-4000-8000-000000000002",
      digest,
      decision: "once",
    });
    yield* inbox.tick;
    yield* inbox.receive(peer, {
      type: "stop",
      requestId: "00000000-0000-4000-8000-000000000002",
      digest,
    });
    complete = true;
    yield* inbox.tick;
    expect(
      yield* inbox.receive(peer, {
        type: "status",
        requestId: "00000000-0000-4000-8000-000000000002",
        digest,
      }),
    ).toMatchObject({ state: "failed", reply: null });
    complete = false;
    nativeState = "pending";
    const third = "00000000-0000-4000-8000-000000000003";
    yield* inbox.receive(peer, { type: "submit", requestId: third, digest, payload });
    yield* inbox.act({ type: "decide", ...peer, requestId: third, digest, decision: "once" });
    const [thirdRow] = yield* sql<{
      thread_id: string;
    }>`SELECT thread_id FROM bot_remote_inbox WHERE request_id = ${third}`;
    stoppedThread = ThreadId.make(thirdRow!.thread_id);
    yield* inbox.tick;
    const fourth = "00000000-0000-4000-8000-000000000004";
    yield* inbox.receive(peer, { type: "submit", requestId: fourth, digest, payload });
    yield* inbox.act({ type: "decide", ...peer, requestId: fourth, digest, decision: "once" });
    yield* inbox.tick;
    yield* inbox.act({ type: "unpublish", publicationId: publication.publicationId });
    expect(
      yield* inbox.receive(peer, { type: "submit", requestId: third, digest, payload }),
    ).toMatchObject({ state: "revoked-running", reply: null, threadId: null });
    expect(yield* inbox.receive(peer, { type: "status", requestId: third, digest })).toMatchObject({
      state: "revoked-running",
      reply: null,
    });
    yield* inbox.tick;
    expect(cancelled).toBe(0);
    inbox = yield* makeRemoteInbox({ profiles, native, work, carrier, notify: Effect.void });
    expect(yield* inbox.receive(peer, { type: "stop", requestId: third, digest })).toMatchObject({
      state: "revoked-running",
      reply: null,
    });
    yield* inbox.tick;
    expect(cancelled).toBe(1);
    expect(yield* inbox.receive(peer, { type: "status", requestId: third, digest })).toMatchObject({
      state: "revoked-running",
      reply: null,
    });
    nativeState = "stopped";
    yield* inbox.tick;
    yield* inbox.tick;
    expect(yield* inbox.receive(peer, { type: "status", requestId: third, digest })).toMatchObject({
      state: "stopped",
      reply: null,
    });
    complete = true;
    yield* inbox.tick;
    yield* inbox.tick;
    yield* inbox.tick;
    expect(yield* inbox.receive(peer, { type: "status", requestId: fourth, digest })).toMatchObject(
      { state: "revoked", reply: null, threadId: null },
    );
    expect(
      yield* inbox.receive(peer, {
        type: "status",
        requestId: "00000000-0000-4000-8000-000000000001",
        digest,
      }),
    ).toMatchObject({ state: "revoked", reply: null });
    expect(
      yield* inbox.receive(peer, {
        type: "stop",
        requestId: "00000000-0000-4000-8000-000000000001",
        digest,
      }),
    ).toMatchObject({ state: "revoked", reply: null });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "releases only definitively unlaunched reservations on exhaustion, stop, or revocation",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, model_selection_json TEXT, runtime_mode TEXT, policy_json TEXT, paused INTEGER, archived_at TEXT, deleted_at TEXT)`;
      yield* sql`CREATE TABLE bot_project_grants (bot_id TEXT, project_id TEXT, mode TEXT)`;
      yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, archived_at TEXT, deleted_at TEXT)`;
      yield* sql`CREATE TABLE orchestration_command_receipts (command_id TEXT, aggregate_kind TEXT, aggregate_id TEXT, command_type TEXT, status TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_messages (thread_id TEXT, message_id TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, payload_json TEXT)`;
      yield* sql`CREATE TABLE bot_work_workers (command_id TEXT, thread_id TEXT, message_id TEXT, state TEXT, run_id TEXT, delivery_error TEXT)`;
      yield* remoteInboxMigration;
      yield* inboxFilesMigration;
      const model = { instanceId: ProviderInstanceId.make("test"), model: "model" };
      const bot = {
        id: BotId.make("bot"),
        handle: "bot",
        displayName: "Bot",
        avatar: "",
        purpose: "",
        paused: false,
        modelSelection: model,
        runtimeMode: "full-access" as const,
        homeThreadId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      yield* sql`INSERT INTO bot_profiles VALUES ('bot', ${JSON.stringify(model)}, 'full-access', NULL, 0, NULL, NULL)`;
      yield* sql`INSERT INTO bot_project_grants VALUES ('bot', 'project', 'worktree')`;
      yield* sql`INSERT INTO projection_projects VALUES ('project', NULL, NULL)`;
      const peer = { peerId: "peer", authority: "authority", connected: true };
      const carrier = {
        peers: () => [peer],
        call: () => Effect.die("unused"),
        register: () => Effect.void,
      };
      const profiles = {
        withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
        requireActive: () => Effect.succeed(bot),
        getGrant: () => Effect.succeed("worktree" as const),
      } as unknown as BotProfiles["Service"];
      const native = {
        findRun: () => Effect.succeed(null),
        cancel: () => Effect.die("unexpected cancel"),
      } as unknown as Effect.Success<typeof makeBotThreads>;
      let attempts = 0;
      const work = {
        createLocked: () => Effect.succeed({ id: BotWorkId.make("work") }),
        dispatchLocked: (input: { commandId: CommandId }) =>
          Effect.gen(function* () {
            attempts++;
            const ids = botWorkerIds(input.commandId);
            yield* sql`INSERT INTO bot_work_workers SELECT ${input.commandId}, ${ids.threadId}, ${ids.messageId}, 'pending', NULL, NULL WHERE NOT EXISTS (SELECT 1 FROM bot_work_workers WHERE command_id = ${input.commandId})`;
            return yield* new BotError({ reason: "unavailable", detail: "Transient" });
          }),
      } as unknown as Effect.Success<ReturnType<typeof makeBotWork>>;
      const released: ThreadId[] = [];
      const inbox = yield* makeRemoteInbox({
        profiles,
        native,
        work,
        carrier,
        notify: Effect.void,
        onSlotReleased: (id) =>
          Effect.sync(() => {
            released.push(id);
          }),
      });
      yield* inbox.act({
        type: "publish",
        ...peer,
        botId: bot.id,
        projectId: ProjectId.make("project"),
      });
      const pub = (yield* inbox.read).publications[0]!;
      const payload = {
        sourceBotId: BotId.make("source"),
        sourceLabel: "Source",
        publicationId: pub.publicationId,
        operation: "consult" as const,
        text: "Question?",
        acceptance: null,
      };
      const digest = remoteDigest(payload);
      const submit = (id: string) =>
        Effect.gen(function* () {
          yield* inbox.receive(peer, { type: "submit", requestId: id, digest, payload });
          yield* inbox.act({ type: "decide", ...peer, requestId: id, digest, decision: "once" });
        });
      const one = "00000000-0000-4000-8000-000000000001";
      yield* submit(one);
      yield* inbox.tick;
      yield* inbox.tick;
      yield* inbox.tick;
      expect(attempts).toBe(3);
      yield* inbox.tick;
      const [failed] = yield* sql<{
        state: string;
        thread_id: string;
        message_id: string;
      }>`SELECT state, thread_id, message_id FROM bot_remote_inbox WHERE request_id = ${one}`;
      expect(failed?.state).toBe("failed");
      expect(released).toEqual([failed?.thread_id]);
      expect((yield* sql<{ state: string }>`SELECT state FROM bot_work_workers`)[0]?.state).toBe(
        "failed",
      );
      expect(
        yield* canStartRemoteWorker(sql, carrier, {
          threadId: ThreadId.make(failed!.thread_id),
          messageId: MessageId.make(failed!.message_id),
          modelSelection: model,
          runtimeMode: "full-access",
          enabled: true,
        }),
      ).toBe(false);
      const two = "00000000-0000-4000-8000-000000000002";
      yield* submit(two);
      yield* inbox.tick;
      yield* inbox.receive(peer, { type: "stop", requestId: two, digest });
      yield* inbox.tick;
      expect(released).toHaveLength(2);
      expect(
        (yield* sql<{
          state: string;
        }>`SELECT state FROM bot_remote_inbox WHERE request_id = ${two}`)[0]?.state,
      ).toBe("stopped");
      expect(
        (yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_workers ORDER BY rowid DESC LIMIT 1`)[0]?.state,
      ).toBe("failed");
      const three = "00000000-0000-4000-8000-000000000003";
      yield* submit(three);
      yield* inbox.tick;
      const four = "00000000-0000-4000-8000-000000000004";
      yield* submit(four);
      yield* inbox.tick;
      const [reserved] = yield* sql<{
        dispatch_command: string;
        thread_id: string;
      }>`SELECT dispatch_command, thread_id FROM bot_remote_inbox WHERE request_id = ${four}`;
      const accepted = botWorkerIds(CommandId.make(reserved!.dispatch_command));
      yield* sql`UPDATE bot_remote_inbox SET dispatch_attempts = 3 WHERE request_id = ${four}`;
      yield* sql`INSERT INTO orchestration_command_receipts VALUES (${accepted.launchCommand}, 'thread', ${reserved!.thread_id}, 'thread.create', 'accepted')`;
      yield* sql`UPDATE bot_remote_inbox SET dispatch_attempts = -100 WHERE request_id = ${three}`;
      yield* inbox.tick;
      yield* inbox.tick;
      expect(released).not.toContain(reserved!.thread_id);
      expect(
        (yield* sql<{
          state: string;
        }>`SELECT state FROM bot_remote_inbox WHERE request_id = ${four}`)[0]?.state,
      ).toBe("running");
      expect(
        (yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_workers WHERE command_id = ${reserved!.dispatch_command}`)[0]
          ?.state,
      ).toBe("pending");
      const six = "00000000-0000-4000-8000-000000000006";
      yield* submit(six);
      yield* inbox.tick;
      yield* inbox.tick;
      const [rejected] = yield* sql<{
        dispatch_command: string;
        thread_id: string;
      }>`SELECT dispatch_command, thread_id FROM bot_remote_inbox WHERE request_id = ${six}`;
      const rejectedIds = botWorkerIds(CommandId.make(rejected!.dispatch_command));
      yield* sql`INSERT INTO orchestration_command_receipts VALUES (${rejectedIds.launchCommand}, 'thread', ${rejected!.thread_id}, 'thread.create', 'rejected')`;
      yield* inbox.receive(peer, { type: "stop", requestId: six, digest });
      yield* inbox.tick;
      yield* inbox.tick;
      yield* inbox.tick;
      expect(released).toContain(rejected!.thread_id);
      expect(
        (yield* sql<{
          state: string;
        }>`SELECT state FROM bot_remote_inbox WHERE request_id = ${six}`)[0]?.state,
      ).toBe("failed");
      expect(
        (yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_workers WHERE command_id = ${rejected!.dispatch_command}`)[0]
          ?.state,
      ).toBe("failed");
      const five = "00000000-0000-4000-8000-000000000005";
      yield* submit(five);
      yield* inbox.tick;
      yield* inbox.tick;
      yield* inbox.tick;
      const [ambiguous] = yield* sql<{
        dispatch_command: string;
        thread_id: string;
        message_id: string;
      }>`SELECT dispatch_command, thread_id, message_id FROM bot_remote_inbox WHERE request_id = ${five}`;
      yield* sql`UPDATE bot_remote_inbox SET dispatch_attempts = 0 WHERE request_id = ${three}`;
      yield* sql`UPDATE bot_remote_inbox SET dispatch_attempts = 3 WHERE request_id = ${five}`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages VALUES (${ambiguous!.thread_id}, ${ambiguous!.message_id})`;
      yield* inbox.tick;
      yield* inbox.tick;
      yield* inbox.tick;
      yield* sql`UPDATE bot_remote_inbox SET dispatch_attempts = 0 WHERE request_id = ${three}`;
      expect(
        (yield* sql<{
          state: string;
        }>`SELECT state FROM bot_remote_inbox WHERE request_id = ${five}`)[0]?.state,
      ).toBe("running");
      expect(
        (yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_workers WHERE command_id = ${ambiguous!.dispatch_command}`)[0]
          ?.state,
      ).toBe("pending");
      yield* inbox.act({ type: "unpublish", publicationId: pub.publicationId });
      yield* inbox.tick;
      yield* inbox.tick;
      yield* inbox.tick;
      expect(
        (yield* sql<{
          state: string;
        }>`SELECT w.state FROM bot_work_workers w JOIN bot_remote_inbox i ON i.dispatch_command = w.command_id WHERE i.request_id = ${three}`)[0]
          ?.state,
      ).toBe("failed");
      expect(
        (yield* sql<{
          state: string;
        }>`SELECT state FROM bot_remote_inbox WHERE request_id = ${three}`)[0]?.state,
      ).toBe("revoked");
      yield* inbox.tick;
      expect(
        (yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_workers WHERE command_id = ${reserved!.dispatch_command}`)[0]
          ?.state,
      ).toBe("pending");
      expect(
        (yield* sql<{
          state: string;
        }>`SELECT state FROM bot_work_workers WHERE command_id = ${ambiguous!.dispatch_command}`)[0]
          ?.state,
      ).toBe("pending");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
