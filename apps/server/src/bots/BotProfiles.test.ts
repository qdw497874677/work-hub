import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { BotId, ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../config.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import migration from "../persistence/Migrations/149_BotArchive.ts";
import memoryMigration from "../persistence/Migrations/151_BotMemory.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as BotProfiles from "./BotProfiles.ts";
import * as BotMemory from "./BotMemory.ts";

it.effect("scoped memory enforces current grants and rolls back with its transaction", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, deleted_at TEXT)`;
    yield* sql`CREATE TABLE bot_project_grants (bot_id TEXT, project_id TEXT, mode TEXT)`;
    yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT)`;
    yield* sql`CREATE TABLE bot_action_store (id TEXT)`;
    yield* memoryMigration;
    expect(yield* sql`SELECT memory_revision FROM bot_action_store`).toEqual([]);
    const bot = BotId.make("bot-1");
    const other = BotId.make("bot-2");
    const scope = { type: "project" as const, projectId: ProjectId.make("project-1") };
    const personal = { type: "personal" as const };
    yield* sql`INSERT INTO bot_profiles VALUES (${bot}, NULL), (${other}, NULL)`;
    yield* sql`INSERT INTO projection_projects VALUES ('project-1', NULL)`;
    expect((yield* Effect.flip(BotMemory.readScopedMemory(bot, scope))).reason).toBe("forbidden");
    yield* sql`INSERT INTO bot_project_grants VALUES (${bot}, 'project-1', 'direct')`;
    const initial = yield* BotMemory.readScopedMemory(bot, scope);
    const saved = yield* BotMemory.saveScopedMemory(bot, scope, "one", initial.revision);
    expect(saved.previous).toEqual(initial);
    expect(yield* BotMemory.saveScopedMemory(bot, scope, "one", saved.revision)).toEqual(saved);
    expect(yield* BotMemory.readScopedMemory(bot, scope)).toEqual(saved);
    expect(
      (yield* Effect.flip(BotMemory.saveScopedMemory(bot, scope, "one", initial.revision))).reason,
    ).toBe("conflict");
    expect(
      (yield* Effect.flip(BotMemory.saveScopedMemory(bot, scope, "stale", initial.revision)))
        .reason,
    ).toBe("conflict");
    yield* Effect.result(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* BotMemory.saveScopedMemory(bot, scope, "rolled back", saved.revision);
          return yield* Effect.fail("rollback");
        }),
      ),
    );
    expect((yield* BotMemory.readScopedMemory(bot, scope)).content).toBe("one");
    const competing = yield* Effect.all(
      [
        Effect.result(BotMemory.saveScopedMemory(bot, scope, "first", saved.revision)),
        Effect.result(BotMemory.saveScopedMemory(bot, scope, "second", saved.revision)),
      ],
      { concurrency: "unbounded" },
    );
    expect(competing.filter((r) => r._tag === "Success")).toHaveLength(1);
    expect(competing.filter((r) => r._tag === "Failure")).toHaveLength(1);
    const emptyPersonal = yield* BotMemory.readScopedMemory(bot, personal);
    expect(yield* BotMemory.saveScopedMemory(bot, personal, "", emptyPersonal.revision)).toEqual(
      emptyPersonal,
    );
    expect(yield* sql`SELECT 1 FROM bot_scoped_memory WHERE scope = 'personal'`).toEqual([]);
    const shared = yield* BotMemory.saveScopedMemory(
      bot,
      personal,
      "shared",
      emptyPersonal.revision,
    );
    expect((yield* BotMemory.readScopedMemory(other, personal)).content).toBe("shared");
    yield* sql`UPDATE bot_scoped_memory SET previous_revision = 'corrupt' WHERE scope = 'personal'`;
    expect(
      (yield* Effect.flip(BotMemory.saveScopedMemory(bot, personal, "shared", shared.revision)))
        .reason,
    ).toBe("unavailable");
    yield* sql`DELETE FROM bot_project_grants WHERE bot_id = ${bot}`;
    expect((yield* Effect.flip(BotMemory.readScopedMemory(bot, scope))).reason).toBe("forbidden");
    expect(
      (yield* Effect.flip(BotMemory.saveScopedMemory(bot, scope, "forbidden", saved.revision)))
        .reason,
    ).toBe("forbidden");
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("archive survives reconstruction, invalidates deliveries, and restores paused", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, handle TEXT, display_name TEXT, avatar TEXT, purpose TEXT, model_selection_json TEXT, runtime_mode TEXT, paused INTEGER, home_thread_id TEXT, created_at TEXT, deleted_at TEXT)`;
    yield* sql`CREATE TABLE scheduled_tasks (task_id TEXT PRIMARY KEY, enabled INTEGER, next_run_at TEXT, updated_at TEXT)`;
    yield* sql`CREATE TABLE bot_schedule_bindings (task_id TEXT, bot_id TEXT, target_type TEXT, target_thread_id TEXT)`;
    yield* sql`CREATE TABLE bot_schedule_results (message_id TEXT, bot_id TEXT, destination_thread_id TEXT, state TEXT, error TEXT)`;
    yield* sql`CREATE TABLE orchestration_command_receipts (command_id TEXT, aggregate_kind TEXT, aggregate_id TEXT, command_type TEXT, status TEXT)`;
    yield* sql`CREATE TABLE scheduled_task_webhook_pending (task_id TEXT, delivery_id TEXT, state TEXT)`;
    yield* sql`CREATE TABLE bot_project_grants (bot_id TEXT, project_id TEXT, mode TEXT)`;
    yield* sql`CREATE TABLE bot_room_members (bot_id TEXT, active INTEGER)`;
    yield* migration;
    const id = BotId.make("archive-bot");
    yield* sql`INSERT INTO bot_profiles (id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, paused, home_thread_id, created_at, deleted_at) VALUES (${id}, 'helper', 'Helper', '', '', '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', 0, NULL, '2026-01-01T00:00:00.000Z', NULL)`;
    yield* sql`INSERT INTO scheduled_tasks VALUES ('task', 1, '2026-12-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`;
    yield* sql`INSERT INTO bot_schedule_bindings VALUES ('task', ${id}, 'current_home', NULL)`;
    yield* sql`INSERT INTO bot_schedule_results VALUES ('message', ${id}, 'destination', 'pending', NULL), ('sent', ${id}, 'destination', 'pending', 'retry'), ('wrong-target', ${id}, 'destination', 'pending', NULL)`;
    yield* sql`INSERT INTO orchestration_command_receipts VALUES ('bot-schedule-result:sent', 'thread', 'destination', 'message.dispatch', 'accepted'), ('bot-schedule-result:wrong-target', 'thread', 'other', 'message.dispatch', 'accepted')`;
    yield* sql`INSERT INTO scheduled_task_webhook_pending (task_id, delivery_id, state, bot_source_thread_id) VALUES ('task', 'pending', 'pending', NULL), ('task', 'unsent', 'running', 'source'), ('task', 'accepted', 'running', 'source'), ('task', 'wrong', 'running', 'source')`;
    yield* sql`INSERT INTO orchestration_command_receipts VALUES ('scheduled-task:task:webhook:accepted', 'thread', 'source', 'message.dispatch', 'accepted'), ('scheduled-task:task:webhook:wrong', 'thread', 'other', 'message.dispatch', 'accepted')`;
    yield* sql`UPDATE bot_profiles SET home_thread_id = 'other' WHERE id = ${id}`;
    yield* sql`INSERT INTO bot_project_grants VALUES (${id}, 'project', 'direct')`;
    yield* sql`INSERT INTO bot_room_members VALUES (${id}, 1)`;
    const layer = BotProfiles.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(process.cwd(), { prefix: "bot-profiles-test-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
          ServerSettings.layerTest({ botsEnabled: true }),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(WorkspacePaths.WorkspacePaths)({}),
          Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          NodeCrypto.layerDigest,
          NodeServices.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const profiles = yield* BotProfiles.BotProfiles;
      expect(yield* profiles.list).toHaveLength(1);
      yield* profiles.withAdmission(sql.withTransaction(profiles.archiveLocked(id, true)));
      expect(yield* profiles.list).toHaveLength(0);
      expect(yield* profiles.archived).toHaveLength(1);
      expect((yield* Effect.result(profiles.updateLocked({ botId: id, paused: false })))._tag).toBe(
        "Failure",
      );
      expect((yield* Effect.result(profiles.requireActive(id)))._tag).toBe("Failure");
    }).pipe(Effect.provide(layer));
    yield* Effect.gen(function* () {
      const profiles = yield* BotProfiles.BotProfiles;
      expect((yield* profiles.archived)[0]?.id).toBe(id);
      expect(yield* profiles.getGrant(id, ProjectId.make("project"))).toBe("direct");
      yield* profiles.withAdmission(sql.withTransaction(profiles.archiveLocked(id, false)));
      expect((yield* profiles.list)[0]?.paused).toBe(true);
      expect(yield* profiles.archived).toHaveLength(0);
    }).pipe(Effect.provide(layer));
    expect(yield* sql`SELECT enabled, next_run_at FROM scheduled_tasks`).toEqual([
      { enabled: 0, next_run_at: null },
    ]);
    expect(
      yield* sql`SELECT message_id, state, error FROM bot_schedule_results ORDER BY message_id`,
    ).toEqual([
      { message_id: "message", state: "failed", error: "Bot was archived before delivery." },
      { message_id: "sent", state: "delivered", error: null },
      { message_id: "wrong-target", state: "failed", error: "Bot was archived before delivery." },
    ]);
    expect(
      yield* sql`SELECT delivery_id, state FROM scheduled_task_webhook_pending ORDER BY delivery_id`,
    ).toEqual([
      { delivery_id: "accepted", state: "completed" },
      { delivery_id: "pending", state: "failed" },
      { delivery_id: "unsent", state: "failed" },
      { delivery_id: "wrong", state: "failed" },
    ]);
    expect(yield* sql`SELECT active FROM bot_room_members`).toEqual([{ active: 1 }]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
