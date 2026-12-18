import { expect, it } from "@effect/vitest";
import { BotId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import profiles from "../persistence/Migrations/132_BotProfiles.ts";
import work from "../persistence/Migrations/134_BotWork.ts";
import actions from "../persistence/Migrations/137_BotActionStore.ts";
import { queuedActionsMigration } from "../persistence/Migrations/158_BotWorkerQueue.ts";
import instructions from "../persistence/Migrations/148_BotWorkerReservations.ts";
import archive from "../persistence/Migrations/149_BotArchive.ts";
import operations from "../persistence/Migrations/152_BotOperations.ts";
import workerResults from "../persistence/Migrations/160_BotWorkerResults.ts";
import { dismissBotInspection, readBotInspections } from "./BotInspections.ts";

it.effect(
  "projects only authorized current reviews and opt-in inspections, with evidence-scoped dismissal",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* profiles;
      yield* work;
      yield* actions;
      yield* queuedActionsMigration;
      yield* instructions;
      yield* archive;
      yield* operations;
      yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, status TEXT NOT NULL, payload_json TEXT NOT NULL, requested_at TEXT NOT NULL DEFAULT '2026-01-01', provider_thread_id TEXT)`;
      yield* workerResults;
      yield* sql`CREATE TABLE orchestration_v2_projection_provider_turns (provider_turn_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider_thread_id TEXT NOT NULL, node_id TEXT NOT NULL, run_attempt_id TEXT, ordinal INTEGER NOT NULL, status TEXT NOT NULL, started_at TEXT, completed_at TEXT, payload_json TEXT NOT NULL)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, node_id TEXT, provider_thread_id TEXT, provider_turn_id TEXT, parent_item_id TEXT, ordinal INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, node_id TEXT, role TEXT NOT NULL, streaming INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL)`;
      yield* sql`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at, policy_json) VALUES ('bot', 'bot', 'bot', 'Bot', '', '', '{}', 'full-access', 'now', '{"inspections":true}'), ('optout', 'optout', 'optout', 'Opt out', '', '', '{}', 'full-access', 'now', NULL), ('paused', 'paused', 'paused', 'Paused', '', '', '{}', 'full-access', 'now', '{"inspections":true}')`;
      yield* sql`UPDATE bot_profiles SET paused = 1 WHERE id = 'paused'`;
      yield* sql`INSERT INTO projection_projects VALUES ('live', NULL, NULL), ('archived', NULL, 'now')`;
      yield* sql`INSERT INTO bot_project_grants VALUES ('bot', 'live', 'direct'), ('bot', 'archived', 'direct'), ('optout', 'live', 'worktree'), ('paused', 'live', 'direct')`;
      yield* sql`INSERT INTO bot_work VALUES ('idle', 'idle', 'bot', 'live', '{"title":"Idle","status":"open"}'), ('external', 'external', 'bot', 'live', '{"title":"External","status":"waiting-external"}'), ('review', 'review', 'optout', 'live', '{"title":"Review","status":"open"}'), ('busy', 'busy', 'bot', 'live', '{"title":"Busy","status":"open"}'), ('hidden', 'hidden', 'bot', 'archived', '{"title":"Hidden","status":"open"}'), ('paused-work', 'paused-work', 'paused', 'live', '{"title":"Paused","status":"open"}')`;
      yield* sql`INSERT INTO bot_work_workers (command_id, work_id, thread_id, message_id, run_id, state, result, request) VALUES ('wr', 'review', 'tr', 'mr', 'rr', 'completed', 'private result', '{}'), ('wb', 'busy', 'tb', 'mb', 'rb', 'completed', 'result', '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, payload_json, provider_thread_id) VALUES ('rr', 'tr', 1, 'completed', '{"userMessageId":"mr","activeAttemptId":"ar"}', 'pr'), ('rb', 'tb', 1, 'completed', '{"userMessageId":"mb","activeAttemptId":"ab"}', 'pb')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, payload_json) VALUES ('ptr', 'tr', 'pr', 'nr', 'ar', 1, 'completed', '{}'), ('ptb', 'tb', 'pb', 'nb', 'ab', 1, 'completed', '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, provider_turn_id, ordinal, type, status, updated_at, payload_json) VALUES ('ir', 'tr', 'rr', 'ptr', 1, 'assistant_message', 'completed', 'now', '{"messageId":"reply-r","text":"result","streaming":false}'), ('ib', 'tb', 'rb', 'ptb', 1, 'assistant_message', 'completed', 'now', '{"messageId":"reply-b","text":"old result","streaming":false}')`;
      yield* sql`INSERT INTO bot_worker_instructions (command_id, work_id, thread_id, message_id, text, state) VALUES ('instruction', 'busy', 'tb', 'missing', 'private', 'pending')`;
      const first = yield* readBotInspections();
      expect(first.reviews).toEqual([{ workId: "review", botId: "optout", title: "Review" }]);
      expect(first.inspections.map(({ workId, reason }) => ({ workId, reason }))).toEqual([
        { workId: "idle", reason: "idle" },
      ]);
      yield* sql`INSERT INTO bot_action_store (receipt,thread_id,provider_session_id,request_sha256,request,created_at,run_id,queued_work_id)
        VALUES ('queued','thread','session','digest','{}',1,'run','review')`;
      expect((yield* readBotInspections()).reviews).toEqual([]);
      yield* sql`UPDATE bot_action_store SET completed_at = 2 WHERE receipt = 'queued'`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, payload_json) VALUES ('rr2', 'tr', 2, 'running', '{"userMessageId":"followup"}')`;
      expect((yield* readBotInspections()).reviews).toEqual([]);
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'rr2'`;
      yield* sql`INSERT INTO bot_work_workers (command_id, work_id, thread_id, message_id, run_id, state, result, request) VALUES ('older', 'review', 'older-thread', 'older-message', 'older-run', 'completed', 'old result', '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, payload_json, requested_at) VALUES ('older-run', 'older-thread', 1, 'completed', '{"userMessageId":"older-message"}', '2025-01-01')`;
      expect((yield* readBotInspections()).reviews.map(({ workId }) => workId)).toContain("review");
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed', requested_at = '2027-01-01' WHERE run_id = 'older-run'`;
      expect((yield* readBotInspections()).reviews.map(({ workId }) => workId)).not.toContain(
        "review",
      );
      yield* sql`UPDATE orchestration_v2_projection_runs SET requested_at = '2025-01-01' WHERE run_id = 'older-run'`;
      yield* sql`INSERT INTO bot_work_workers (command_id, work_id, thread_id, message_id, state, delivery_error, request) VALUES ('later-failure', 'review', 'later-thread', 'later-message', 'failed', 'failure', '{}')`;
      expect((yield* readBotInspections()).reviews.map(({ workId }) => workId)).not.toContain(
        "review",
      );
      yield* sql`DELETE FROM bot_work_workers WHERE command_id = 'later-failure'`;
      const evidence = first.inspections[0]!.evidence;
      yield* dismissBotInspection({ botId: BotId.make("bot"), evidence, dismissed: true });
      expect((yield* readBotInspections()).inspections).toEqual([]);
      yield* dismissBotInspection({ botId: BotId.make("bot"), evidence, dismissed: false });
      expect((yield* readBotInspections()).inspections).toHaveLength(1);
      yield* dismissBotInspection({ botId: BotId.make("bot"), evidence, dismissed: true });
      yield* sql`INSERT INTO bot_work_workers (command_id, work_id, thread_id, message_id, state, delivery_error, request) VALUES ('wf', 'idle', 'tf', 'mf', 'failed', 'private', '{}')`;
      const failed = (yield* readBotInspections()).inspections;
      expect(failed).toHaveLength(1);
      expect(failed[0]?.reason).toBe("failure");
      expect(failed[0]?.evidence).not.toBe(evidence);
      yield* dismissBotInspection({ botId: BotId.make("bot"), evidence, dismissed: false });
      expect(
        (yield* Effect.result(
          dismissBotInspection({ botId: BotId.make("bot"), evidence, dismissed: true }),
        ))._tag,
      ).toBe("Failure");
      yield* dismissBotInspection({
        botId: BotId.make("bot"),
        evidence: failed[0]!.evidence,
        dismissed: true,
      });
      yield* TestClock.adjust("30 days");
      expect((yield* readBotInspections()).inspections).toHaveLength(1);
      yield* dismissBotInspection({
        botId: BotId.make("bot"),
        evidence: failed[0]!.evidence,
        dismissed: true,
      });
      const remaining = yield* sql<{
        count: number;
      }>`SELECT count(*) AS count FROM bot_inspection_dismissals`;
      expect(remaining[0]?.count).toBe(1);
      yield* dismissBotInspection({
        botId: BotId.make("bot"),
        evidence: failed[0]!.evidence,
        dismissed: false,
      });
      yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, payload_json, provider_thread_id) VALUES ('rb2', 'tb', 2, 'completed', '{"userMessageId":"missing","activeAttemptId":"ab2"}', 'pb')`;
      yield* sql`UPDATE bot_worker_instructions SET run_id = 'rb2', state = 'completed', delivery_error = 'No reply' WHERE command_id = 'instruction'`;
      expect(
        (yield* readBotInspections()).inspections.find((item) => item.workId === "busy")?.reason,
      ).toBe("failure");
      yield* sql`UPDATE bot_worker_instructions SET delivery_error = NULL WHERE command_id = 'instruction'`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, payload_json) VALUES ('ptb2', 'tb', 'pb', 'nb', 'ab2', 2, 'completed', '{"resultMessageId":"reply-b2"}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, provider_turn_id, ordinal, type, status, updated_at, payload_json) VALUES ('ib2', 'tb', 'rb2', 'ptb2', 2, 'assistant_message', 'completed', 'now', '{"messageId":"reply-b2","text":"   ","streaming":false}')`;
      expect((yield* readBotInspections()).reviews.map(({ workId }) => workId)).not.toContain(
        "busy",
      );
      yield* sql`UPDATE bot_work_workers SET state = 'failed', result = NULL WHERE command_id = 'wb'`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = '{"messageId":"reply-b2","text":"recovered","streaming":false}' WHERE turn_item_id = 'ib2'`;
      expect((yield* readBotInspections()).reviews.map(({ workId }) => workId)).toContain("busy");
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = '{"messageId":"reply-b2","text":"","textOmitted":true,"streaming":false}' WHERE turn_item_id = 'ib2'`;
      expect((yield* readBotInspections()).reviews.map(({ workId }) => workId)).not.toContain(
        "busy",
      );
      yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json) VALUES ('reply-b2', 'tb', 'rb2', 'assistant', 0, 'now', 'now', '{"text":"restored"}')`;
      expect((yield* readBotInspections()).reviews.map(({ workId }) => workId)).toContain("busy");
      yield* sql`UPDATE orchestration_v2_projection_provider_turns SET payload_json = '{"resultMessageId":"not-present"}' WHERE provider_turn_id = 'ptb2'`;
      expect((yield* readBotInspections()).reviews.map(({ workId }) => workId)).not.toContain(
        "busy",
      );
      yield* sql`UPDATE orchestration_v2_projection_provider_turns SET payload_json = '{}' WHERE provider_turn_id = 'ptb2'`;
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'ib2'`;
      expect((yield* readBotInspections()).reviews.map(({ workId }) => workId)).toContain("busy");
      yield* sql`UPDATE projection_projects SET archived_at = 'now' WHERE project_id = 'live'`;
      expect(yield* readBotInspections()).toEqual({ inspections: [], reviews: [] });
      yield* sql`UPDATE projection_projects SET archived_at = NULL WHERE project_id = 'live'`;
      yield* sql`DELETE FROM bot_project_grants WHERE bot_id = 'bot'`;
      expect((yield* readBotInspections()).inspections).toEqual([]);
      expect(
        (yield* Effect.result(
          dismissBotInspection({
            botId: BotId.make("bot"),
            evidence: failed[0]!.evidence,
            dismissed: true,
          }),
        ))._tag,
      ).toBe("Failure");
      yield* sql`UPDATE bot_profiles SET paused = 1 WHERE id = 'optout'`;
      expect((yield* readBotInspections()).reviews).toEqual([]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
