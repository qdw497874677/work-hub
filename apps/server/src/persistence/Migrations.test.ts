import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = BUILD_MIGRATION_HEAD + 1;

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it.effect(
    "rotates only text work when the channel model changes, including after A → B → A",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 168 });
        yield* sql`INSERT INTO bot_profiles (id,command_id,handle,display_name,avatar,purpose,model_selection_json,runtime_mode,created_at)
        VALUES ('bot','create','bot','Bot','','','{}','full-access','2026')`;
        yield* sql`INSERT INTO bot_im_channels (id,bot_id,platform,app_id,tenant_id,sender_id,chat_id,verified_at,model_json,human,owner_agent)
        VALUES ('c','bot','feishu','app','tenant','owner','dm',1,'A',1,1)`;
        yield* sql`INSERT INTO bot_im_alerts(channel_id,revision,enabled) VALUES ('c',1,1)`;
        yield* sql`INSERT INTO bot_im_access(id,channel_id,parent_revision,tenant_id,kind,chat_id,sender_id,state,duration,used)
        VALUES ('g','c',1,'tenant','dm','other','s','allowed','once',1)`;
        yield* sql`INSERT INTO bot_im_assistants(id,channel_id,bot_id,role,grant_started) VALUES ('a','c','helper','role',1)`;
        yield* sql`INSERT INTO bot_im_inbox(id,channel_id,revision,platform,app_id,event_id,chat_id,sender_id,received_at,expires_at,state,text,message_id,route_id,claimed)
        VALUES ('queued','c',1,'feishu','app','e1','other','s',1,2,'received','q','m1','g',0),
               ('running','c',1,'feishu','app','e2','other','s',1,2,'running','r','m2','g',1)`;
        yield* sql`INSERT INTO bot_im_outbox (id,channel_id,revision,inbox_id,chat_id,text,created_at,state,manual)
        VALUES ('answer','c',1,'running','other','old',1,'uncertain',0),('manual','c',1,'note','dm','reply',1,'received',1)`;
        yield* runMigrations();
        yield* sql`UPDATE bot_im_channels SET model_json='A'`;
        assert.deepStrictEqual(yield* sql`SELECT model_revision FROM bot_im_channels`, [
          { model_revision: 0 },
        ]);
        yield* sql`UPDATE bot_im_channels SET model_json='B'`;
        yield* sql`UPDATE bot_im_channels SET model_json='A'`;
        assert.deepStrictEqual(
          yield* sql`SELECT revision,model_revision,human,owner_agent FROM bot_im_channels`,
          [{ revision: 1, model_revision: 2, human: 1, owner_agent: 1 }],
        );
        assert.deepStrictEqual(yield* sql`SELECT state,used FROM bot_im_access`, [
          { state: "allowed", used: 0 },
        ]);
        assert.deepStrictEqual(yield* sql`SELECT enabled FROM bot_im_alerts`, [{ enabled: 1 }]);
        assert.deepStrictEqual(yield* sql`SELECT active FROM bot_im_assistants`, [{ active: 1 }]);
        assert.deepStrictEqual(yield* sql`SELECT state,stopped FROM bot_im_inbox ORDER BY id`, [
          { state: "expired", stopped: 1 },
          { state: "running", stopped: 1 },
        ]);
        yield* sql`INSERT INTO bot_im_outbox (id,channel_id,revision,inbox_id,chat_id,text,created_at,state)
        VALUES ('late','c',1,'running','other','late',3,'received')`;
        assert.deepStrictEqual(yield* sql`SELECT state,text FROM bot_im_outbox ORDER BY id`, [
          { state: "expired", text: "" },
          { state: "received", text: "reply" },
        ]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "fences uncertain historical local worker results without replaying settled or remote work",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 159 });
        yield* sql`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at) VALUES ('bot', 'create', 'bot', 'Bot', '', '', '{}', 'full-access', '2026')`;
        yield* sql`INSERT INTO bot_project_grants (bot_id, project_id, mode) VALUES ('bot', 'project', 'direct')`;
        yield* sql`INSERT INTO bot_work (id, command_id, bot_id, project_id, data) VALUES ('sourced', 'sourced', 'bot', 'project', '{"source":{"kind":"thread","threadId":"source"}}'), ('local', 'local', 'bot', 'project', '{"source":null}')`;
        yield* sql`INSERT INTO bot_work_workers (command_id, work_id, thread_id, message_id, state, delivered, request) VALUES ('pending', 'sourced', 'pending', 'pending-message', 'pending', 0, '{}'), ('undelivered', 'sourced', 'undelivered', 'undelivered-message', 'completed', 0, '{}'), ('delivered', 'sourced', 'delivered', 'delivered-message', 'completed', 1, '{}'), ('bot-remote-dispatch:remote', 'sourced', 'remote', 'remote-message', 'pending', 0, '{}'), ('local', 'local', 'local', 'local-message', 'pending', 0, '{}')`;
        yield* sql`INSERT INTO bot_worker_instructions (command_id, work_id, thread_id, message_id, text) VALUES ('missing', 'sourced', 'delivered', 'missing-message', 'Continue'), ('active', 'sourced', 'undelivered', 'active-message', 'Continue'), ('settled', 'sourced', 'delivered', 'settled-message', 'Continue'), ('remote-instruction', 'sourced', 'remote', 'remote-instruction-message', 'Continue'), ('local-instruction', 'local', 'local', 'local-instruction-message', 'Continue')`;
        yield* sql`INSERT INTO bot_work_workers (command_id, work_id, thread_id, message_id, state, delivered, request) VALUES ('Bot-remote-dispatch:mixed', 'sourced', 'mixed', 'mixed-message', 'pending', 0, '{}'), ('bOt-remote-dispatch:settled', 'sourced', 'mixed-settled', 'mixed-settled-message', 'completed', 1, '{}')`;
        yield* sql`INSERT INTO bot_worker_instructions (command_id, work_id, thread_id, message_id, text) VALUES ('mixed-instruction', 'sourced', 'mixed-settled', 'mixed-instruction-message', 'Continue')`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json) VALUES ('active-run', 'undelivered', 1, 'test', 'running', '2026', '{"userMessageId":"active-message"}'), ('settled-run', 'delivered', 1, 'test', 'completed', '2026', '{"userMessageId":"settled-message"}')`;
        yield* sql`DELETE FROM bot_project_grants WHERE bot_id = 'bot' AND project_id = 'project'`;
        yield* sql`INSERT INTO bot_project_grants (bot_id, project_id, mode) VALUES ('bot', 'project', 'direct')`;
        yield* runMigrations();
        assert.deepStrictEqual(
          yield* sql`SELECT command_id, invalidated, delivered FROM bot_work_workers ORDER BY command_id`,
          [
            { command_id: "Bot-remote-dispatch:mixed", invalidated: 1, delivered: 0 },
            { command_id: "bOt-remote-dispatch:settled", invalidated: 0, delivered: 1 },
            { command_id: "bot-remote-dispatch:remote", invalidated: 0, delivered: 0 },
            { command_id: "delivered", invalidated: 0, delivered: 1 },
            { command_id: "local", invalidated: 0, delivered: 0 },
            { command_id: "pending", invalidated: 1, delivered: 0 },
            { command_id: "undelivered", invalidated: 1, delivered: 0 },
          ],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT command_id, state, invalidated FROM bot_worker_instructions ORDER BY command_id`,
          [
            { command_id: "active", state: "pending", invalidated: 1 },
            { command_id: "local-instruction", state: "pending", invalidated: 0 },
            { command_id: "missing", state: "pending", invalidated: 1 },
            { command_id: "mixed-instruction", state: "pending", invalidated: 1 },
            { command_id: "remote-instruction", state: "pending", invalidated: 0 },
            { command_id: "settled", state: "legacy", invalidated: 0 },
          ],
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
  it.effect("installs a fresh database through the merged migration head", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* runMigrations(), migrationManifest);
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("resumes an interrupted upgrade from the installed Work Hub ledger", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 171 });
      const installed = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
      yield* sql`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at)
        VALUES ('bot', 'create', 'bot', 'Bot', '', '', '{}', 'full-access', '2026')`;
      // Make the second new migration fail, leaving the first committed.
      yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN gate_script TEXT`;
      assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 172),
      );
      yield* sql`ALTER TABLE scheduled_tasks DROP COLUMN gate_script`;
      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => id > 172),
      );
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM effect_sql_migrations WHERE migration_id <= 171 ORDER BY migration_id`,
        installed,
      );
      assert.deepStrictEqual(yield* sql`SELECT display_name FROM bot_profiles WHERE id = 'bot'`, [
        { display_name: "Bot" },
      ]);
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("retires only shared-resource tables while preserving history", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 144 });
      yield* sql`INSERT INTO shared_resource_projects (environment_id, project_id, revision, list_id, pins) VALUES ('env', 'project', 1, NULL, '[]')`;
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 145 }), [
        [145, "SharedResourceAuthorityRevision"],
      ]);
      assert.deepStrictEqual(yield* sql`SELECT revision FROM shared_resource_authority_revision`, [
        { revision: 0 },
      ]);
      assert.deepStrictEqual(
        yield* sql`SELECT revision, pins FROM shared_resource_projects WHERE environment_id = 'env' AND project_id = 'project'`,
        [{ revision: 1, pins: "[]" }],
      );
      yield* sql`CREATE TABLE shared_resource_unrelated (value TEXT)`;
      yield* sql`INSERT INTO shared_resource_unrelated VALUES ('keep')`;
      yield* sql`INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json, application_event_version) VALUES ('keep-event', 'thread', 'thread', 0, 'message', '2026-01-01', NULL, NULL, NULL, 'user', '{"text":"$shared:old:v1"}', '{}', 2)`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, role, streaming, created_at, updated_at, payload_json) VALUES ('keep-message', 'thread', 'user', 0, '2026-01-01', '2026-01-01', '{"text":"$shared:old:v1"}')`;
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 146 }), [
        [146, "DropSharedResources"],
      ]);
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 146 }), []);
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE name IN ('shared_resource_assets', 'shared_resource_versions', 'shared_resource_lists', 'shared_resource_projects', 'shared_resource_project_grants', 'shared_resource_list_grants', 'shared_resource_authority_revision')`,
        [],
      );
      assert.deepStrictEqual(yield* sql`SELECT value FROM shared_resource_unrelated`, [
        { value: "keep" },
      ]);
      const preserved = [{ payload_json: '{"text":"$shared:old:v1"}' }];
      assert.deepStrictEqual(
        yield* sql`SELECT payload_json FROM orchestration_events WHERE event_id = 'keep-event'`,
        preserved,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT payload_json FROM orchestration_v2_projection_messages WHERE message_id = 'keep-message'`,
        preserved,
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "upgrades the installed Work Hub history without changing bot data or lineage indexes",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 140 });
        yield* sql`
        INSERT INTO bot_profiles
          (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at)
        VALUES ('bot', 'bot-command', 'bot', 'Bot', '', 'purpose', '{}', 'full-access', '2026-01-01')
      `;
        yield* sql`INSERT INTO bot_groups (id, command_id, data) VALUES ('group', 'group-command', 'group-data')`;
        yield* sql`INSERT INTO bot_rooms (id, group_id, command_id, data) VALUES ('room', 'group', 'room-command', 'room-data')`;
        yield* sql`INSERT INTO bot_work (id, command_id, bot_id, project_id, data) VALUES ('work', 'work-command', 'bot', 'project', 'work-data')`;
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
           created_at, updated_at, payload_json)
        VALUES ('child', 'project', 'Child', 'codex', 'full-access', 'default',
          '2026-01-01', '2026-01-01', '{"lineage":{"parentThreadId":"parent"}}')
      `;
        const payload = {
          id: "item-read",
          threadId: "child",
          type: "dynamic_tool",
          status: "completed",
          toolName: "Read",
          viewedImagePath: "/repo/shot.png",
          output: {
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: "A".repeat(4096) },
              },
            ],
          },
        };
        yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('item-read', 'child', 1, 'dynamic_tool', 'completed', '2026-01-01', ${JSON.stringify(payload)})
      `;
        const installed = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
        const lineage = yield* sql`
        SELECT name, sql FROM sqlite_master WHERE type = 'index'
          AND name LIKE 'orchestration_v2_threads_project_lineage_%' ORDER BY name
      `;
        assert.strictEqual(lineage.length, 2);

        assert.deepStrictEqual(yield* runMigrations(), [
          [141, "WorkflowRunResultPreviews"],
          [142, "DropCommandReceiptSequenceIndex"],
          [143, "StripStoredToolOutputImageBytes"],
          [144, "SharedResources"],
          [145, "SharedResourceAuthorityRevision"],
          [146, "DropSharedResources"],
          [147, "BotOffers"],
          [148, "BotWorkerReservations"],
          [149, "BotArchive"],
          [150, "BotCoordination"],
          [151, "BotMemory"],
          [152, "BotOperations"],
          [153, "BotWorkSchedules"],
          [154, "BotScheduleReviews"],
          [155, "BotRemote"],
          [156, "BotRemoteFiles"],
          [157, "BotRemoteLinks"],
          [158, "BotWorkerQueue"],
          [159, "BotMemoryTidy"],
          ...migrationManifest.filter(([id]) => id > 159),
        ]);
        assert.deepStrictEqual(yield* sql`SELECT bot_id FROM bot_tidy_plans`, []);
        assert.deepStrictEqual(yield* sql`SELECT message_id FROM bot_tidy_sources`, []);
        assert.deepStrictEqual(
          yield* sql`SELECT * FROM effect_sql_migrations WHERE migration_id <= 140 ORDER BY migration_id`,
          installed,
        );
        assert.deepStrictEqual(
          yield* sql`SELECT name, sql FROM sqlite_master WHERE type = 'index'
          AND name LIKE 'orchestration_v2_threads_project_lineage_%' ORDER BY name`,
          lineage,
        );
        assert.strictEqual(
          (yield* sql`SELECT display_name FROM bot_profiles WHERE id = 'bot'`)[0]?.display_name,
          "Bot",
        );
        assert.strictEqual(
          (yield* sql`SELECT data FROM bot_rooms WHERE id = 'room'`)[0]?.data,
          "room-data",
        );
        assert.strictEqual(
          (yield* sql`SELECT data FROM bot_work WHERE id = 'work'`)[0]?.data,
          "work-data",
        );
        assert.deepStrictEqual(
          yield* sql`SELECT thread_id, json_extract(payload_json, '$.lineage.parentThreadId') AS parent
          FROM orchestration_v2_projection_threads WHERE thread_id = 'child'`,
          [{ thread_id: "child", parent: "parent" }],
        );
        const [item] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'item-read'
      `;
        assert.isUndefined(JSON.parse(item!.payload_json).output.content[0].source.data);
        assert.strictEqual(
          (yield* sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workflow_run_result_previews'`)
            .length,
          1,
        );
        assert.deepStrictEqual(yield* history, migrationManifest);
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses upstream migration names at fork-owned ids", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 130 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES
          (131, 'WorkflowRunResultPreviews'),
          (132, 'DropCommandReceiptSequenceIndex'),
          (133, 'StripStoredToolOutputImageBytes')
      `;
      const before = yield* history;
      const schema = yield* sql`SELECT type, name, sql FROM sqlite_master ORDER BY type, name`;
      const [changesBefore] = yield* sql<{
        readonly count: number;
      }>`SELECT total_changes() AS count`;
      const exit = yield* Effect.exit(runMigrations());
      assert.isTrue(Exit.isFailure(exit));
      assert.include(
        String(exit),
        "131_ProjectThreadLineageIndexes (recorded: WorkflowRunResultPreviews)",
      );
      assert.deepStrictEqual(yield* history, before);
      assert.deepStrictEqual(
        yield* sql`SELECT type, name, sql FROM sqlite_master ORDER BY type, name`,
        schema,
      );
      const [changesAfter] = yield* sql<{
        readonly count: number;
      }>`SELECT total_changes() AS count`;
      assert.strictEqual(changesAfter?.count, changesBefore?.count);
      assert.strictEqual(
        (yield* sql`SELECT name FROM sqlite_master WHERE name = 'bot_profiles'`).length,
        0,
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps.map((step) => step && { current: step.current, total: step.total }),
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.isTrue(steps.some((step) => step?.long));
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks one webhook task's claimed deliveries in delivery order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
        WHERE task_id = 'task' AND state IN ('dispatching', 'running', 'completed', 'failed')
        ORDER BY due_at, rowid LIMIT 1
      `;
      const details = rows.map((row) => row.detail);
      assert.isTrue(
        details.some(
          (detail) =>
            detail.includes("idx_webhook_pending_task_due") && detail.includes("task_id=?"),
        ),
        details.join("\n"),
      );
      assert.isFalse(
        details.some((detail) => detail.includes("TEMP B-TREE")),
        details.join("\n"),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks the provider thread that owns a native id, past malformed payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 201 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver, provider_instance_id)
        VALUES
          ('owned', 'thread-a', 'codex', 'idle', '2026-01-01', '{"nativeThreadRef":{"nativeId":"n1"}}', 'codex', 'codex'),
          ('broken', 'thread-b', 'codex', 'idle', '2026-01-01', 'not json', 'codex', 'codex')
      `;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE driver = 'codex'
          AND provider_instance_id = 'codex'
          AND thread_id IS NOT 'thread-c'
          AND (
            CASE
              WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
            END
          ) = 'n1'
        LIMIT 1
      `;
      const details = rows.map((row) => row.detail).join("\n");
      assert.include(details, "orchestration_v2_projection_provider_threads_native_id_idx");
      assert.include(details, "<expr>=?");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 142 });
      const data = "iVBORw0KGgo".padEnd(4096, "A");
      const payload = {
        id: "item-read",
        threadId: "thread-1",
        type: "dynamic_tool",
        status: "completed",
        toolName: "Read",
        viewedImagePath: "/repo/shot.png",
        input: { file_path: "/repo/shot.png" },
        output: {
          content: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
          structuredContent: { type: "image", file: { type: "image/png", sizeBytes: 3072 } },
        },
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item-read', 'thread-1', 1, 'dynamic_tool', 'completed',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify(payload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        )
        VALUES (
          'event-read', 'thread', 'thread-1', 0, 'turn-item.updated', '2026-12-01T00:00:00.000Z',
          NULL, NULL, NULL, 'provider', ${JSON.stringify(payload)}, '{}', 2
        )
      `;

      yield* runMigrations();

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item-read'
      `;
      const source = JSON.parse(row!.payload_json).output.content[0].source;
      assert.isUndefined(source.data);
      assert.strictEqual(source.sizeBytes, 3072);
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event-read'
      `;
      assert.deepStrictEqual(JSON.parse(event!.payload_json), JSON.parse(row!.payload_json));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
