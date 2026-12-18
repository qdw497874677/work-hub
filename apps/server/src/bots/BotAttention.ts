import {
  BotId,
  BotPostId,
  BotRoomId,
  BotWorkId,
  MessageId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type BotAttentionSnapshot,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const readBotAttentionFailures = Effect.fn("BotAttention.read")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const workers = yield* sql<{
    bot_id: string;
    work_id: string;
    thread_id: string;
    state: string;
    result: string | null;
    title: string;
  }>`SELECT w.bot_id, worker.work_id, worker.thread_id, worker.state, worker.result, json_extract(w.data, '$.title') AS title
    FROM bot_worker_current worker JOIN bot_work w ON w.id = worker.work_id
    JOIN bot_profiles b ON b.id = w.bot_id AND b.deleted_at IS NULL
    WHERE worker.invalidated = 0 AND worker.delivery_error IS NOT NULL AND worker.delivered = 0`;
  const schedules = yield* sql<{
    bot_id: string;
    task_id: string;
    message_id: string;
    source_thread_id: string;
    state: string;
    error: string;
  }>`SELECT r.bot_id, r.task_id, r.message_id, r.source_thread_id, r.state, r.error
    FROM bot_schedule_results r
    JOIN bot_profiles b ON b.id = r.bot_id AND b.deleted_at IS NULL
    JOIN scheduled_tasks t ON t.task_id = r.task_id
    WHERE r.error IS NOT NULL AND r.state IN ('pending', 'failed')`;
  const actions = yield* sql<{
    id: string;
    thread_id: string;
    run_id: string;
    bot_id: string | null;
    detail: string;
  }>`SELECT CAST(a.rowid AS TEXT) AS id, a.thread_id, a.run_id, a.error AS detail,
        COALESCE(chat.bot_id, member.bot_id, target.id) AS bot_id
      FROM bot_action_store a
      LEFT JOIN bot_chats chat ON chat.thread_id = a.thread_id
      LEFT JOIN bot_room_members member ON member.thread_id = a.thread_id
      LEFT JOIN bot_profiles target ON json_extract(a.request, '$.type') = 'ask_bot'
        AND target.handle = json_extract(a.request, '$.handle')
      WHERE a.run_id IS NOT NULL AND a.error IS NOT NULL
      ORDER BY a.created_at DESC, a.rowid DESC LIMIT 100`;
  const answers = yield* sql<{
    id: string;
    work_id: string;
    bot_id: string;
    title: string;
    detail: string;
  }>`SELECT CAST(a.rowid AS TEXT) AS id, a.work_id, w.bot_id,
        json_extract(w.data, '$.title') AS title, a.delivery_error AS detail
      FROM bot_work_owner_answers a JOIN bot_work w ON w.id = a.work_id
      JOIN bot_profiles b ON b.id = w.bot_id AND b.deleted_at IS NULL
      WHERE a.delivered = 0 AND a.delivery_error IS NOT NULL`;
  const participants = yield* sql<{ root_id: string; bot_id: string }>`
    SELECT d.root_id, d.bot_id FROM bot_room_deliveries d
    JOIN bot_room_roots r ON r.id = d.root_id WHERE r.status = 'paused'
    UNION
    SELECT d.root_id, d.sender_bot_id AS bot_id FROM bot_room_deliveries d
    JOIN bot_room_roots r ON r.id = d.root_id WHERE r.status = 'paused' AND d.sender_bot_id IS NOT NULL
    UNION
    SELECT p.root_id, json_extract(p.data, '$.author.botId') AS bot_id FROM bot_room_posts p
    JOIN bot_room_roots r ON r.id = p.root_id
    WHERE r.status = 'paused' AND json_extract(p.data, '$.author.kind') = 'bot'
  `;
  const waiting = yield* sql<{ id: string; bot_id: string; title: string; reason: string | null }>`
    SELECT w.id, w.bot_id, json_extract(w.data, '$.title') AS title,
      json_extract(w.data, '$.waitingReason') AS reason
    FROM bot_work w JOIN bot_profiles b ON b.id = w.bot_id AND b.deleted_at IS NULL
    WHERE json_extract(w.data, '$.status') = 'waiting-owner'`;
  const paused = yield* sql<{
    id: string;
    room_id: string;
    room_name: string;
    group_name: string;
    reason: string | null;
  }>`
    SELECT r.id, r.room_id, json_extract(room.data, '$.name') AS room_name,
      json_extract(g.data, '$.name') AS group_name, r.reason
    FROM bot_room_roots r JOIN bot_rooms room ON room.id = r.room_id
    JOIN bot_groups g ON g.id = room.group_id WHERE r.status = 'paused'`;
  return {
    failures: [
      ...workers.map((row) => ({
        kind: "work" as const,
        botId: BotId.make(row.bot_id),
        workId: BotWorkId.make(row.work_id),
        title: row.title,
        threadId: ThreadId.make(row.thread_id),
        reason:
          row.state === "pending"
            ? ("dispatch" as const)
            : row.state === "failed"
              ? ("run" as const)
              : row.state === "stopped"
                ? ("stopped" as const)
                : row.result === null
                  ? ("no-result" as const)
                  : ("delivery" as const),
      })),
      ...schedules.map((row) => ({
        kind: "schedule" as const,
        botId: BotId.make(row.bot_id),
        taskId: ScheduledTaskId.make(row.task_id),
        messageId: MessageId.make(row.message_id),
        sourceThreadId: ThreadId.make(row.source_thread_id),
        reason:
          row.state === "failed"
            ? row.error === "The scheduled run completed without a certified final result."
              ? ("no-result" as const)
              : ("run" as const)
            : row.error === "The Bot result source or destination conversation is unavailable."
              ? ("unavailable" as const)
              : ("delivery" as const),
      })),
      ...actions.map((row) => ({
        kind: "action" as const,
        id: row.id,
        botId: row.bot_id === null ? null : BotId.make(row.bot_id),
        sourceThreadId: ThreadId.make(row.thread_id),
        runId: RunId.make(row.run_id),
        detail: row.detail,
      })),
      ...answers.map((row) => ({
        kind: "answer" as const,
        id: row.id,
        botId: BotId.make(row.bot_id),
        workId: BotWorkId.make(row.work_id),
        title: row.title,
        detail: row.detail,
      })),
    ],
    rootParticipants: participants.map((row) => ({
      rootId: BotPostId.make(row.root_id),
      botId: BotId.make(row.bot_id),
    })),
    waitingItems: waiting.map((row) => ({
      id: BotWorkId.make(row.id),
      botId: BotId.make(row.bot_id),
      title: row.title,
      waitingReason: row.reason,
    })),
    pausedRoots: paused.map((row) => ({
      id: BotPostId.make(row.id),
      roomId: BotRoomId.make(row.room_id),
      roomName: row.room_name,
      groupName: row.group_name,
      reason: row.reason,
    })),
  } satisfies BotAttentionSnapshot;
});
