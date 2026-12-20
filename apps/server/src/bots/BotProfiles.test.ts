import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  BotError,
  BotId,
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../config.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import profileMigration from "../persistence/Migrations/132_BotProfiles.ts";
import migration from "../persistence/Migrations/149_BotArchive.ts";
import memoryMigration from "../persistence/Migrations/151_BotMemory.ts";
import operationsMigration from "../persistence/Migrations/152_BotOperations.ts";
import messaging from "../persistence/Migrations/161_BotMessaging.ts";
import access from "../persistence/Migrations/162_BotMessagingAccess.ts";
import owner from "../persistence/Migrations/163_BotMessagingOwner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as BotProfiles from "./BotProfiles.ts";
import * as BotMemory from "./BotMemory.ts";
import { makeBotEmergencyStop } from "./BotEmergencyStop.ts";
import { makeChannelOwner } from "./messaging/ChannelOwner.ts";

it.effect(
  "emergency stop snapshots owned runs and replays without pausing or stopping new runs",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* operationsMigration;
      yield* sql`CREATE TABLE bot_im_channels(id TEXT, bot_id TEXT, thread_id TEXT)`;
      yield* sql`CREATE TABLE bot_im_inbox(channel_id TEXT, thread_id TEXT, message_id TEXT, state TEXT)`;
      yield* sql`CREATE TABLE bot_im_local_turns(channel_id TEXT, thread_id TEXT, message_id TEXT)`;
      yield* sql`CREATE TABLE bot_chats (bot_id TEXT, thread_id TEXT)`;
      yield* sql`CREATE TABLE bot_room_members (bot_id TEXT, thread_id TEXT)`;
      yield* sql`CREATE TABLE bot_work (id TEXT, bot_id TEXT)`;
      yield* sql`CREATE TABLE bot_work_workers (work_id TEXT, thread_id TEXT, message_id TEXT, state TEXT, run_id TEXT)`;
      yield* sql`CREATE TABLE bot_worker_instructions (work_id TEXT, thread_id TEXT, message_id TEXT)`;
      yield* sql`CREATE TABLE bot_room_deliveries (bot_id TEXT, thread_id TEXT, message_id TEXT, state TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, payload_json TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, run_id TEXT, status TEXT, payload_json TEXT)`;
      yield* sql`INSERT INTO bot_chats VALUES ('bot', 'home'), ('bot', 'old-home'), ('other', 'other')`;
      yield* sql`INSERT INTO bot_im_channels VALUES ('channel', 'bot', 'local-current'), ('other-channel', 'other', 'local-other')`;
      yield* sql`INSERT INTO bot_im_local_turns VALUES
        ('channel', 'local-old', 'local-old-message'), ('channel', 'local-current', 'local-current-message'),
        ('other-channel', 'local-other', 'local-other-message')`;
      yield* sql`INSERT INTO bot_room_members VALUES ('bot', 'room'), ('other', 'other-room')`;
      yield* sql`INSERT INTO bot_work VALUES ('work', 'bot')`;
      yield* sql`INSERT INTO bot_work_workers VALUES ('work', 'worker', 'missing', 'pending', NULL)`;
      yield* sql`INSERT INTO bot_worker_instructions VALUES ('work', 'worker', 'missing-two'), ('work', 'worker', 'ambiguous')`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
      ('home','p','{}'), ('old-home','p','{}'), ('room','p','{}'), ('worker','p','{}'),
      ('local-old','p','{}'), ('local-current','p','{}'), ('local-other','p','{}'),
      ('child','p','{"lineage":{"parentThreadId":"home","relationshipToParent":"subagent"}}'),
      ('side','p','{"lineage":{"parentThreadId":"child","relationshipToParent":"fork","sideChat":true}}'),
      ('linked-child','p','{"linkOrigin":{"sessionId":"remote"},"lineage":{"parentThreadId":"home","relationshipToParent":"subagent","sideChat":true}}'),
      ('linked-descendant','p','{"lineage":{"parentThreadId":"linked-child","relationshipToParent":"subagent"}}'),
      ('fork','p','{"lineage":{"parentThreadId":"home","relationshipToParent":"fork"}}'),
      ('other','p','{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES
      ('home','run-home','running','{}'), ('old-home','run-old','queued','{}'),
      ('local-old','run-local-old','running','{}'), ('local-current','run-local-current','running','{}'),
      ('local-other','run-local-other','running','{}'),
      ('room','run-room','waiting','{}'), ('child','run-child','running','{}'),
      ('side','run-side','running','{}'), ('fork','run-fork','running','{}'),
      ('linked-child','run-linked','running','{}'), ('linked-descendant','run-linked-descendant','running','{}'),
      ('other','run-other','running','{}')`;
      let paused = false;
      let expired = 0;
      let enabled = true;
      let exists = true;
      const calls: Array<{ runId?: string; commandId: string }> = [];
      const bot = {
        id: BotId.make("bot"),
        handle: "helper",
        displayName: "Helper",
        avatar: "",
        purpose: "",
        modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
        runtimeMode: "full-access" as const,
        paused: false,
        homeThreadId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      const profiles = {
        withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
        get requireEnabled() {
          return enabled
            ? Effect.void
            : Effect.fail(new BotError({ reason: "disabled", detail: "disabled" }));
        },
        getBot: () => Effect.succeed(exists ? bot : null),
        updateLocked: () =>
          Effect.sync(() => {
            paused = true;
            return bot;
          }),
      };
      const stop = yield* makeBotEmergencyStop({
        profiles,
        stopRemoteLocked: () => Effect.void,
        expireWaitingLocked: () =>
          Effect.sync(() => {
            expired++;
          }),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeCrypto.layerDigest,
            Layer.mock(ThreadManagement.ThreadManagementService)({
              interruptThread: (input) => {
                calls.push(input);
                return input.runId === "run-room"
                  ? Effect.fail(
                      new ThreadManagement.ThreadManagementThreadNotFoundError({
                        projectId: input.projectId,
                        threadId: input.threadId,
                      }),
                    )
                  : Effect.succeed({
                      type: "interrupt_requested" as const,
                      run: {
                        id: input.runId ?? RunId.make("missing"),
                        threadId: input.threadId,
                        ordinal: 1,
                        providerInstanceId: bot.modelSelection.instanceId,
                        modelSelection: bot.modelSelection,
                        providerThreadId: null,
                        userMessageId: MessageId.make("message"),
                        rootNodeId: null,
                        activeAttemptId: null,
                        status: "running" as const,
                        requestedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
                        startedAt: null,
                        completedAt: null,
                        checkpointId: null,
                        contextHandoffId: null,
                      },
                      dispatch: { sequence: 1, storedEvents: [] },
                    });
              },
            }),
          ),
        ),
      );
      const input = { botId: BotId.make("bot"), commandId: CommandId.make("stop") };
      const first = yield* stop(input);
      expect(paused).toBe(true);
      expect(expired).toBe(1);
      expect(first.runs.map((r) => [r.threadId, r.runId, r.status])).toEqual([
        ["child", "run-child", "requested"],
        ["home", "run-home", "requested"],
        ["local-current", "run-local-current", "requested"],
        ["local-old", "run-local-old", "requested"],
        ["old-home", "run-old", "requested"],
        ["room", "run-room", "failed"],
        ["side", "run-side", "requested"],
        ["worker", null, "unresolved"],
        ["worker", null, "unresolved"],
        ["worker", null, "unresolved"],
      ]);
      expect(first.runs.every((run) => !("messageId" in run))).toBe(true);
      const firstCalls = [...calls];
      paused = false;
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-home'`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES ('home','new-run','running','{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES ('local-old','new-local-run','running','{}')`;
      const replay = yield* stop(input);
      expect(paused).toBe(false);
      expect(expired).toBe(1);
      expect(replay.runs.find((r) => r.runId === "run-home")?.status).toBe("terminal");
      expect(replay.runs.some((r) => r.runId === "new-run")).toBe(false);
      expect(replay.runs.find((r) => r.runId === "run-local-old")?.status).toBe("requested");
      expect(replay.runs.some((r) => r.runId === "new-local-run")).toBe(false);
      expect(calls.some((call) => call.runId === "run-local-other")).toBe(false);
      const replayCalls = calls.length;
      enabled = false;
      expect((yield* Effect.flip(stop(input))).reason).toBe("disabled");
      enabled = true;
      exists = false;
      expect((yield* Effect.flip(stop(input))).reason).toBe("not-found");
      exists = true;
      expect(calls).toHaveLength(replayCalls);
      expect(
        calls
          .slice(firstCalls.length)
          .every((call) =>
            firstCalls.some(
              (firstCall) =>
                firstCall.runId === call.runId && firstCall.commandId === call.commandId,
            ),
          ),
      ).toBe(true);
      yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES
        ('worker','late-one','running','{"userMessageId":"missing"}'),
        ('worker','late-two','queued','{"userMessageId":"missing-two"}'),
        ('worker','unrelated','running','{"userMessageId":"new-message"}'),
        ('worker','ambiguous-one','running','{"userMessageId":"ambiguous"}'),
        ('worker','ambiguous-two','running','{"userMessageId":"ambiguous"}')`;
      const late = yield* stop(input);
      expect(late.runs.filter((run) => run.threadId === "worker")).toEqual([
        { threadId: "worker", runId: null, status: "unresolved" },
        { threadId: "worker", runId: "late-one", status: "requested" },
        { threadId: "worker", runId: "late-two", status: "requested" },
      ]);
      expect(late.runs.every((run) => !("messageId" in run))).toBe(true);
      expect(
        calls.some((call) => call.runId === "unrelated" || call.runId?.startsWith("ambiguous")),
      ).toBe(false);
      const lateCalls = calls.filter(
        (call) => call.runId === "late-one" || call.runId === "late-two",
      );
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'late-one'`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES ('worker','replacement','running','{"userMessageId":"missing"}')`;
      const lateReplay = yield* stop(input);
      expect(lateReplay.runs.find((run) => run.runId === "late-one")?.status).toBe("terminal");
      expect(lateReplay.runs.find((run) => run.runId === "late-two")?.status).toBe("requested");
      expect(calls.some((call) => call.runId === "replacement")).toBe(false);
      expect(
        calls.filter((call) => call.runId === "late-two").map((call) => call.commandId),
      ).toEqual([
        lateCalls.find((call) => call.runId === "late-two")?.commandId,
        lateCalls.find((call) => call.runId === "late-two")?.commandId,
      ]);
      yield* sql`INSERT INTO bot_stop_snapshots VALUES ('legacy', 'bot', '[{"threadId":"worker","runId":null}]')`;
      const legacy = yield* stop({ ...input, commandId: CommandId.make("legacy") });
      expect(legacy.runs).toEqual([{ threadId: "worker", runId: null, status: "unresolved" }]);
      expect((yield* Effect.flip(stop({ ...input, botId: BotId.make("other") }))).reason).toBe(
        "conflict",
      );
      yield* sql`DROP TABLE bot_worker_instructions`;
      paused = false;
      expect(
        (yield* Effect.flip(stop({ ...input, commandId: CommandId.make("failed-inspection") })))
          .reason,
      ).toBe("unavailable");
      expect(paused).toBe(true);
      expect(expired).toBe(2);
      paused = false;
      const incomplete = yield* Effect.flip(
        stop({ ...input, commandId: CommandId.make("failed-inspection") }),
      );
      expect(incomplete.reason).toBe("unavailable");
      expect(incomplete.detail).toContain("Send a new stop request");
      expect(paused).toBe(false);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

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

const profilesLayer = BotProfiles.layer.pipe(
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

it.effect("a messaging draft and its approved Bot commit together only once", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* profileMigration;
    yield* migration;
    yield* operationsMigration;
    yield* messaging;
    yield* access;
    yield* owner;
    const profiles = yield* BotProfiles.BotProfiles;
    const channel = yield* makeChannelOwner;
    const profile = {
      handle: "writer",
      displayName: "Writer",
      avatar: "",
      purpose: "Review notes",
      modelSelection: { instanceId: ProviderInstanceId.make("fixture"), model: "test" },
      runtimeMode: "approval-required" as const,
    };
    const primary = yield* profiles.create({
      ...profile,
      handle: "primary",
      commandId: CommandId.make("initial"),
    });
    yield* sql`INSERT INTO bot_im_channels(id,bot_id,platform,app_id,tenant_id,sender_id,chat_id,verified_at)
      VALUES ('c',${primary.id},'feishu','app','tenant','owner','dm',1)`;
    const insert = (id: string) =>
      sql`INSERT INTO bot_im_assistant_drafts VALUES (${id},'c','writer','Writer','Check')`;
    const target = { channelId: "c", revision: 1, ownerRevision: 0, draftId: "old" };
    const approve = (
      draftId: string,
      ownerRevision: number,
      handle = profile.handle,
      purpose = profile.purpose,
    ) =>
      profiles.withAdmission(
        channel.approveDraft(
          {
            ...target,
            action: "approve-draft",
            draftId,
            ownerRevision,
            profile: { ...profile, handle, purpose },
          },
          profiles.createLocked,
        ),
      );
    yield* insert("old");
    yield* channel.command({ ...target, action: "dismiss-draft" });
    yield* insert("new");
    expect((yield* Effect.result(approve("old", 0)))._tag).toBe("Failure");
    expect((yield* Effect.result(approve("old", 1)))._tag).toBe("Failure");
    expect((yield* Effect.result(approve("new", 1, "primary")))._tag).toBe("Failure");
    expect((yield* Effect.result(approve("new", 1, "writer", "x".repeat(1024 * 1024))))._tag).toBe(
      "Failure",
    );
    expect(yield* sql`SELECT owner_revision FROM bot_im_channels WHERE id='c'`).toEqual([
      { owner_revision: 1 },
    ]);
    expect(yield* profiles.list).toHaveLength(1);
    expect(yield* sql`SELECT id FROM bot_im_assistant_drafts`).toEqual([{ id: "new" }]);
    yield* sql`CREATE TRIGGER reject_writer BEFORE INSERT ON bot_profiles WHEN NEW.handle='writer' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`;
    expect((yield* Effect.result(approve("new", 1)))._tag).toBe("Failure");
    expect(yield* sql`SELECT owner_revision FROM bot_im_channels WHERE id='c'`).toEqual([
      { owner_revision: 1 },
    ]);
    expect(yield* sql`SELECT id FROM bot_im_assistant_drafts`).toEqual([{ id: "new" }]);
    expect(yield* profiles.list).toHaveLength(1);
    yield* sql`DROP TRIGGER reject_writer`;
    const attempts = yield* Effect.all(
      [
        Effect.result(approve("new", 1, "writer", "Updated purpose")),
        Effect.result(approve("new", 1, "writer", "Updated purpose")),
      ],
      { concurrency: "unbounded" },
    );
    expect(attempts.filter((result) => result._tag === "Success")).toHaveLength(1);
    expect(attempts.filter((result) => result._tag === "Failure")).toHaveLength(1);
    const created = (yield* profiles.list).find((bot) => bot.handle === "writer");
    if (!created) throw new Error("missing created Bot");
    expect((yield* profiles.readHome({ botId: created.id, file: "SOUL.md" })).content).toBe(
      "# Soul\n\nUpdated purpose\n",
    );
    expect((yield* Effect.result(approve("new", 1)))._tag).toBe("Failure");
    expect(yield* profiles.list).toHaveLength(2);
    expect(yield* sql`SELECT id FROM bot_im_assistant_drafts`).toEqual([]);
    expect(yield* sql`SELECT id FROM bot_im_assistants`).toEqual([]);
    yield* insert("disabled");
    yield* sql`UPDATE bot_im_channels SET enabled=0, revision=2`;
    expect((yield* Effect.result(approve("disabled", 2, "late")))._tag).toBe("Failure");
    expect(yield* profiles.list).toHaveLength(2);
  }).pipe(
    Effect.provide(
      profilesLayer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
    ),
  ),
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
    yield* operationsMigration;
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
    yield* Effect.gen(function* () {
      const profiles = yield* BotProfiles.BotProfiles;
      expect(yield* profiles.list).toHaveLength(1);
      expect((yield* profiles.list)[0]?.policy).toBeUndefined();
      expect((yield* profiles.list)[0]?.policyRevision).toBeUndefined();
      const policy = { workerLimit: 3, workerModel: null, inspections: true };
      const saved = yield* profiles.setPolicy({ botId: id, expectedRevision: 0, policy });
      expect(saved.policy).toEqual(policy);
      expect(saved.policyRevision).toBe(1);
      expect(
        (yield* Effect.flip(profiles.setPolicy({ botId: id, expectedRevision: 0, policy }))).reason,
      ).toBe("conflict");
      yield* profiles.withAdmission(sql.withTransaction(profiles.archiveLocked(id, true)));
      expect(yield* profiles.list).toHaveLength(0);
      expect(yield* profiles.archived).toHaveLength(1);
      expect((yield* Effect.result(profiles.updateLocked({ botId: id, paused: false })))._tag).toBe(
        "Failure",
      );
      expect((yield* Effect.result(profiles.requireActive(id)))._tag).toBe("Failure");
    }).pipe(Effect.provide(profilesLayer));
    yield* Effect.gen(function* () {
      const profiles = yield* BotProfiles.BotProfiles;
      expect((yield* profiles.archived)[0]?.id).toBe(id);
      expect((yield* profiles.archived)[0]?.policy).toEqual({
        workerLimit: 3,
        workerModel: null,
        inspections: true,
      });
      expect((yield* profiles.archived)[0]?.policyRevision).toBe(1);
      expect(yield* profiles.getGrant(id, ProjectId.make("project"))).toBe("direct");
      yield* profiles.withAdmission(sql.withTransaction(profiles.archiveLocked(id, false)));
      expect((yield* profiles.list)[0]?.paused).toBe(true);
      expect(yield* profiles.archived).toHaveLength(0);
    }).pipe(Effect.provide(profilesLayer));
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
