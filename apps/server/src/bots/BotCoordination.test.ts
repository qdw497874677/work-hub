import { expect, it } from "@effect/vitest";
import { BotError, BotId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import profilesMigration from "../persistence/Migrations/132_BotProfiles.ts";
import roomsMigration from "../persistence/Migrations/133_BotRooms.ts";
import workMigration from "../persistence/Migrations/134_BotWork.ts";
import archiveMigration from "../persistence/Migrations/149_BotArchive.ts";
import coordinationMigration from "../persistence/Migrations/150_BotCoordination.ts";
import { makeBotCoordination } from "./BotCoordination.ts";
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
      yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, deleted_at TEXT, archived_at TEXT, payload_json TEXT NOT NULL)`;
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
