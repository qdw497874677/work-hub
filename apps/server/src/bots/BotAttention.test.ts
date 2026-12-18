import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import profiles from "../persistence/Migrations/132_BotProfiles.ts";
import rooms from "../persistence/Migrations/133_BotRooms.ts";
import work from "../persistence/Migrations/134_BotWork.ts";
import scheduleResults from "../persistence/Migrations/136_BotScheduleResults.ts";
import actionStore from "../persistence/Migrations/137_BotActionStore.ts";
import ownerAnswers from "../persistence/Migrations/138_BotWorkOwnerAnswers.ts";
import instructions from "../persistence/Migrations/148_BotWorkerReservations.ts";
import workerResults from "../persistence/Migrations/160_BotWorkerResults.ts";
import { readBotAttentionFailures } from "./BotAttention.ts";

it.effect(
  "reads current Bot failures and exact paused-root participants without exposing receipts or requests",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* profiles;
      yield* rooms;
      yield* work;
      yield* instructions;
      yield* sql`CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, status TEXT, payload_json TEXT)`;
      yield* workerResults;
      yield* sql`CREATE TABLE bot_schedule_bindings (task_id TEXT PRIMARY KEY)`;
      yield* sql`CREATE TABLE scheduled_tasks (task_id TEXT PRIMARY KEY)`;
      yield* scheduleResults;
      yield* actionStore;
      yield* ownerAnswers;
      yield* sql`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at) VALUES ('bot-a', 'a', 'a', 'A', '', '', '{}', 'full-access', 'now'), ('bot-b', 'b', 'b', 'B', '', '', '{}', 'full-access', 'now')`;
      yield* sql`INSERT INTO bot_work (id, command_id, bot_id, project_id, data) VALUES ('work-a', 'wa', 'bot-a', 'project', '{"title":"Work A","status":"waiting-owner","waitingReason":"Need input"}')`;
      yield* sql`INSERT INTO bot_work_workers (command_id, work_id, thread_id, message_id, state, result, delivered, delivery_error, request) VALUES ('worker-a', 'work-a', 'thread-a', 'message-a', 'completed', 'result', 0, 'secret diagnostic', '{}')`;
      yield* sql`INSERT INTO scheduled_tasks VALUES ('task-a')`;
      yield* sql`INSERT INTO bot_schedule_results VALUES ('schedule-message', 'task-a', 'now', 'bot-b', 'source', 'destination', 'command', 'prompt', 0, 'user', 'user', 'pending', 'private failure')`;
      yield* sql`INSERT INTO bot_groups VALUES ('group', 'group-command', '{"name":"Group"}')`;
      yield* sql`INSERT INTO bot_rooms VALUES ('room', 'group', 'room-command', '{"name":"Room"}')`;
      yield* sql`INSERT INTO bot_room_roots (id, room_id, status, max_rounds, max_replies) VALUES ('root', 'room', 'paused', 3, 10)`;
      yield* sql`INSERT INTO bot_room_posts (id, room_id, root_id, data, seq) VALUES ('post', 'room', 'root', '{}', 1)`;
      yield* sql`INSERT INTO bot_room_deliveries VALUES ('delivery', 'root', 'post', 'bot-a', 'generation', 'thread', 'message', 'command', NULL, 'failed', 1, NULL)`;
      yield* sql`INSERT INTO bot_action_store VALUES ('receipt-private', 'origin', 'session-private', 'hash-private', '{"type":"ask_bot","handle":"a","text":"request-private"}', 1, 'run', 2, 'Target chat is unavailable.')`;
      yield* sql`INSERT INTO bot_work_owner_answers (command_id, work_id, work_snapshot, answer, delivery_error) VALUES ('answer-cmd', 'work-a', '{}', 'answer-private', 'Room source run is no longer active.')`;

      const snapshot = yield* readBotAttentionFailures();
      expect(snapshot.failures).toEqual([
        {
          kind: "work",
          botId: "bot-a",
          workId: "work-a",
          title: "Work A",
          threadId: "thread-a",
          reason: "delivery",
        },
        {
          kind: "schedule",
          botId: "bot-b",
          taskId: "task-a",
          messageId: "schedule-message",
          sourceThreadId: "source",
          reason: "delivery",
        },
        {
          kind: "action",
          id: "1",
          botId: "bot-a",
          sourceThreadId: "origin",
          runId: "run",
          detail: "Target chat is unavailable.",
        },
        {
          kind: "answer",
          id: "1",
          botId: "bot-a",
          workId: "work-a",
          title: "Work A",
          detail: "Room source run is no longer active.",
        },
      ]);
      expect(snapshot.rootParticipants).toEqual([{ rootId: "root", botId: "bot-a" }]);
      expect(snapshot.waitingItems).toEqual([
        { id: "work-a", botId: "bot-a", title: "Work A", waitingReason: "Need input" },
      ]);
      expect(snapshot.pausedRoots).toEqual([
        { id: "root", roomId: "room", roomName: "Room", groupName: "Group", reason: null },
      ]);
      yield* sql`INSERT INTO bot_worker_instructions (command_id, work_id, thread_id, message_id, text, state, delivery_error)
        VALUES ('follow', 'work-a', 'thread-a', 'message-b', 'private', 'failed', 'private failure')`;
      expect((yield* readBotAttentionFailures()).failures[0]).toMatchObject({
        kind: "work",
        reason: "run",
        threadId: "thread-a",
      });
      yield* sql`INSERT INTO bot_worker_instructions (command_id, work_id, thread_id, message_id, text, state, delivered)
        VALUES ('retry', 'work-a', 'thread-a', 'message-c', 'retry', 'completed', 1)`;
      yield* sql`UPDATE bot_schedule_results SET state = 'delivered', error = NULL`;
      yield* sql`UPDATE bot_action_store SET error = NULL`;
      yield* sql`UPDATE bot_work_owner_answers SET delivered = 1`;
      yield* sql`UPDATE bot_room_roots SET status = 'ended'`;
      yield* sql`UPDATE bot_work SET data = '{"title":"Work A","status":"done"}'`;
      expect(yield* readBotAttentionFailures()).toEqual({
        failures: [],
        rootParticipants: [],
        waitingItems: [],
        pausedRoots: [],
      });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
