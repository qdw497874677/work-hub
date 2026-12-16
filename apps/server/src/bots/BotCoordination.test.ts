import { expect, it } from "@effect/vitest";
import { BotError, BotId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import profilesMigration from "../persistence/Migrations/132_BotProfiles.ts";
import roomsMigration from "../persistence/Migrations/133_BotRooms.ts";
import workMigration from "../persistence/Migrations/134_BotWork.ts";
import archiveMigration from "../persistence/Migrations/149_BotArchive.ts";
import coordinationMigration from "../persistence/Migrations/150_BotCoordination.ts";
import { remoteHandoffMigration } from "../persistence/Migrations/BotRemoteHandoffSchema.ts";
import { remoteOutboxMigration } from "../persistence/Migrations/BotRemoteOutboxSchema.ts";
import {
  canSendRemoteHandoff,
  finishRemoteHandoff,
  makeBotCoordination,
  reserveRemoteHandoff,
} from "./BotCoordination.ts";
import type { BotProfiles } from "./BotProfiles.ts";
import { readBotThreadBindings } from "./BotThreadBindings.ts";

it.effect(
  "CAS retains revisions across clear, rejects ineligible threads and hides revoked coordination",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* profilesMigration;
      yield* roomsMigration;
      yield* workMigration;
      yield* archiveMigration;
      yield* coordinationMigration;
      yield* remoteOutboxMigration;
      yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, deleted_at TEXT, archived_at TEXT, payload_json TEXT NOT NULL)`;
      yield* remoteHandoffMigration;
      yield* sql`INSERT INTO projection_projects VALUES ('p', NULL)`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('t', 'p', NULL, NULL, '{}'), ('chat', 'p', NULL, NULL, '{}'), ('child', 'p', NULL, NULL, '{"lineage":{"parentThreadId":"chat","relationshipToParent":"subagent"}}'), ('archived', 'p', NULL, 'date', '{}'), ('worker', 'p', NULL, NULL, '{}')`;
      yield* sql`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at) VALUES ('a', 'a', 'alice', 'Alice', '', '', '{}', 'full-access', '1')`;
      yield* sql`INSERT INTO bot_project_grants VALUES ('a', 'p', 'direct')`;
      yield* sql`INSERT INTO bot_chats VALUES ('chat', 'chat', 'a', 'chat', '1')`;
      yield* sql`INSERT INTO bot_work VALUES ('w', 'w', 'a', 'p', '{}')`;
      yield* sql`INSERT INTO bot_work_workers VALUES ('worker', 'w', 'worker', 'm', NULL, 'running', NULL, 0, NULL, '{}')`;
      const profiles = {
        requireEnabled: Effect.void,
        withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
        requireActive: (id: BotId) =>
          sql`SELECT id FROM bot_profiles WHERE id = ${id} AND paused = 0 AND deleted_at IS NULL`.pipe(
            Effect.flatMap((rows) =>
              rows.length
                ? Effect.void
                : Effect.fail(new BotError({ reason: "paused", detail: "Paused." })),
            ),
          ),
      } as unknown as BotProfiles["Service"];
      const service = yield* makeBotCoordination(profiles);
      const threadId = ThreadId.make("t");
      const botId = BotId.make("a");
      expect(yield* service.read({ threadId })).toEqual({
        threadId,
        botId: null,
        revision: 0,
        eligibleBotIds: [botId],
      });
      const raced = yield* Effect.all(
        [
          service.assign({ threadId, botId, expectedRevision: 0 }).pipe(Effect.result),
          service.assign({ threadId, botId, expectedRevision: 0 }).pipe(Effect.result),
        ],
        { concurrency: "unbounded" },
      );
      expect(raced.filter((result) => result._tag === "Success")).toHaveLength(1);
      expect(raced.filter((result) => result._tag === "Failure")).toHaveLength(1);
      expect(yield* service.read({ threadId })).toEqual({
        threadId,
        botId,
        revision: 1,
        eligibleBotIds: [botId],
      });
      expect(
        yield* readBotThreadBindings({
          threadIds: [threadId, ThreadId.make("chat"), ThreadId.make("worker")],
        }),
      ).toEqual(
        expect.arrayContaining([
          { threadId, botId, role: "coordinator" },
          { threadId: ThreadId.make("chat"), botId },
          { threadId: ThreadId.make("worker"), botId, role: "worker" },
        ]),
      );
      for (const payload of [
        '{"linkOrigin":{"sessionId":"remote"}}',
        '{"handoff":{"state":"departing"}}',
        '{"handoff":{"state":"departed"}}',
      ]) {
        yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${payload} WHERE thread_id = ${threadId}`;
        expect((yield* service.read({ threadId }).pipe(Effect.result))._tag).toBe("Failure");
        expect(
          (yield* service.assign({ threadId, botId, expectedRevision: 1 }).pipe(Effect.result))
            ._tag,
        ).toBe("Failure");
        expect(yield* readBotThreadBindings({ threadIds: [threadId] })).toEqual([]);
      }
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{}' WHERE thread_id = ${threadId}`;
      expect(
        (yield* service.assign({ threadId, botId, expectedRevision: 0 }).pipe(Effect.result))._tag,
      ).toBe("Failure");
      yield* sql`DELETE FROM bot_project_grants`;
      expect(yield* readBotThreadBindings({ threadIds: [threadId] })).toEqual([]);
      expect(yield* service.read({ threadId })).toEqual({
        threadId,
        botId,
        revision: 1,
        eligibleBotIds: [],
      });
      expect(
        (yield* service.assign({ threadId, botId, expectedRevision: 1 }).pipe(Effect.result))._tag,
      ).toBe("Failure");
      yield* sql`UPDATE bot_profiles SET paused = 1`;
      expect(yield* service.assign({ threadId, botId: null, expectedRevision: 1 })).toEqual({
        threadId,
        botId: null,
        revision: 2,
      });
      expect(
        (yield* service.assign({ threadId, botId: null, expectedRevision: 0 }).pipe(Effect.result))
          ._tag,
      ).toBe("Failure");
      for (const id of ["chat", "child", "archived", "worker", "missing"]) {
        expect(
          (yield* service
            .assign({ threadId: ThreadId.make(id), botId: null, expectedRevision: 0 })
            .pipe(Effect.result))._tag,
        ).toBe("Failure");
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "handoff is qualified, CAS guarded, and late consent cannot undo takeback or grant loss",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* profilesMigration;
      yield* roomsMigration;
      yield* workMigration;
      yield* archiveMigration;
      yield* coordinationMigration;
      yield* remoteOutboxMigration;
      yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, deleted_at TEXT, archived_at TEXT, payload_json TEXT NOT NULL)`;
      yield* remoteHandoffMigration;
      yield* sql`INSERT INTO projection_projects VALUES ('p', NULL), ('q', NULL)`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('t', 'p', NULL, NULL, '{}')`;
      yield* sql`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at) VALUES ('same', 'same', 'same', 'Local', '', '', '{}', 'full-access', '1')`;
      yield* sql`INSERT INTO bot_project_grants VALUES ('same', 'p', 'direct'), ('same', 'q', 'direct')`;
      const profiles = {
        requireEnabled: Effect.void,
        withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
        requireActive: () => Effect.void,
      } as unknown as BotProfiles["Service"];
      const service = yield* makeBotCoordination(profiles);
      const threadId = ThreadId.make("t");
      const botId = BotId.make("same");
      const projectId = ProjectId.make("p");
      const insert = (id: string, peer: string) => sql`INSERT INTO bot_remote_outbox
      (command_id, request_id, digest, peer_id, authority, source_bot_id, source_label, publication_id,
       target_bot_id, target_label, operation, text, acceptance, queue_if_offline, created_at, state)
      VALUES (${id}, ${id}, 'digest', ${peer}, 'pin', 'same', 'Local', 'pub', 'same', 'Remote', 'handoff', 'summary', 'criteria', 1, 'now', 'queued')`;
      yield* service.assign({ threadId, botId, expectedRevision: 0 });
      yield* insert("first", "host-a");
      yield* reserveRemoteHandoff(sql, "first", threadId, 1, projectId);
      expect(yield* canSendRemoteHandoff(sql, "first")).toBe(true);
      yield* insert("competing", "host-b");
      expect(
        (yield* reserveRemoteHandoff(sql, "competing", threadId, 1, projectId).pipe(Effect.result))
          ._tag,
      ).toBe("Failure");
      yield* sql`UPDATE bot_remote_outbox SET state = 'consented', attempted = 1 WHERE request_id = 'first'`;
      expect(yield* finishRemoteHandoff(sql, "first")).toBe(true);
      expect(yield* service.read({ threadId })).toEqual({
        threadId,
        botId: null,
        revision: 2,
        eligibleBotIds: [botId],
        remote: {
          peerId: "host-a",
          botId,
          label: "Remote",
          publicationId: "pub",
          requestId: "first",
        },
      });
      expect(
        (yield* sql<{
          state: string;
        }>`SELECT state FROM bot_remote_outbox WHERE request_id = 'first'`)[0]?.state,
      ).toBe("consented");
      expect(yield* finishRemoteHandoff(sql, "first")).toBe(false);
      yield* service.assign({ threadId, botId, expectedRevision: 2 });
      expect((yield* service.read({ threadId })).remote).toBeUndefined();
      yield* insert("late", "host-b");
      yield* reserveRemoteHandoff(sql, "late", threadId, 3, projectId);
      yield* sql`UPDATE bot_remote_outbox SET attempted = 1, state = 'pending' WHERE request_id = 'late'`;
      yield* service.assign({ threadId, botId: null, expectedRevision: 3 });
      expect(
        (yield* sql<{
          state: string;
        }>`SELECT state FROM bot_remote_outbox WHERE request_id = 'late'`)[0]?.state,
      ).toBe("stopping");
      yield* sql`UPDATE bot_remote_outbox SET state = 'consented' WHERE request_id = 'late'`;
      expect(yield* finishRemoteHandoff(sql, "late")).toBe(false);
      yield* service.assign({ threadId, botId, expectedRevision: 4 });
      yield* insert("unattempted", "host-b");
      yield* reserveRemoteHandoff(sql, "unattempted", threadId, 5, projectId);
      yield* service.assign({ threadId, botId, expectedRevision: 5 });
      expect(
        (yield* sql<{
          state: string;
        }>`SELECT state FROM bot_remote_outbox WHERE request_id = 'unattempted'`)[0]?.state,
      ).toBe("stopped");
      yield* insert("moved", "host-b");
      yield* reserveRemoteHandoff(sql, "moved", threadId, 6, projectId);
      yield* sql`UPDATE bot_remote_outbox SET attempted = 1, state = 'pending' WHERE request_id = 'moved'`;
      expect(yield* canSendRemoteHandoff(sql, "moved")).toBe(true);
      yield* sql`UPDATE orchestration_v2_projection_threads SET project_id = 'q' WHERE thread_id = 't'`;
      expect(
        (yield* sql<{
          state: string;
        }>`SELECT state FROM bot_remote_outbox WHERE request_id = 'moved'`)[0]?.state,
      ).toBe("stopping");
      expect(yield* canSendRemoteHandoff(sql, "moved")).toBe(false);
      yield* sql`UPDATE bot_remote_outbox SET state = 'consented' WHERE request_id = 'moved'`;
      expect(yield* finishRemoteHandoff(sql, "moved")).toBe(false);
      yield* sql`UPDATE bot_remote_outbox SET state = 'failed' WHERE request_id = 'moved'`;
      yield* insert("wrong-project", "host-b");
      expect(
        (yield* reserveRemoteHandoff(sql, "wrong-project", threadId, 6, projectId).pipe(
          Effect.result,
        ))._tag,
      ).toBe("Failure");
      yield* insert("queued-move", "host-b");
      yield* reserveRemoteHandoff(sql, "queued-move", threadId, 6, ProjectId.make("q"));
      yield* sql`UPDATE orchestration_v2_projection_threads SET project_id = 'p' WHERE thread_id = 't'`;
      expect(
        (yield* sql<{
          state: string;
        }>`SELECT state FROM bot_remote_outbox WHERE request_id = 'queued-move'`)[0]?.state,
      ).toBe("stopped");
      expect(yield* canSendRemoteHandoff(sql, "queued-move")).toBe(false);
      yield* insert("revoked", "host-b");
      yield* reserveRemoteHandoff(sql, "revoked", threadId, 6, projectId);
      yield* sql`DELETE FROM bot_project_grants WHERE bot_id = 'same' AND project_id = 'q'`;
      expect(yield* canSendRemoteHandoff(sql, "revoked")).toBe(true);
      yield* sql`DELETE FROM bot_project_grants WHERE bot_id = 'same' AND project_id = 'p'`;
      expect(yield* canSendRemoteHandoff(sql, "revoked")).toBe(false);
      expect(
        (yield* sql<{
          state: string;
        }>`SELECT state FROM bot_remote_outbox WHERE request_id = 'revoked'`)[0]?.state,
      ).toBe("stopped");
      yield* sql`UPDATE bot_remote_outbox SET state = 'consented' WHERE request_id = 'revoked'`;
      expect(yield* finishRemoteHandoff(sql, "revoked")).toBe(false);
      expect(yield* service.read({ threadId })).toEqual({
        threadId,
        botId,
        revision: 6,
        eligibleBotIds: [],
      });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
