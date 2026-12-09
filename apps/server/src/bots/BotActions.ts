import {
  BotError,
  CommandId,
  MessageId,
  OrchestrationV2ConversationMessageJson,
  RunId,
  ThreadId,
  type BotWorkSource,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { decodeBotActionRequest } from "./BotActionRequest.ts";
import { makeBotActionStore } from "./BotActionStore.ts";
import type { BotProfiles } from "./BotProfiles.ts";
import type { makeBotRooms } from "./BotRooms.ts";
import type { makeBotThreads } from "./BotThreads.ts";
import type { makeBotWork } from "./BotWork.ts";
import { resolveRoomMentions } from "./RoomMentions.ts";
import type * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";

const actionError = (detail: string) => new BotError({ reason: "forbidden", detail });
const isBotError = Schema.is(BotError);
const decodeRequest = (request: string) =>
  decodeBotActionRequest(request).pipe(
    Effect.mapError(() => new BotError({ reason: "invalid", detail: "Invalid Bot action." })),
  );
const decodeMessage = Schema.decodeEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const terminalProofLifetimeMs = 24 * 60 * 60 * 1_000;

export const makeBotActions = Effect.fn("BotActions.make")(function* (deps: {
  readonly profiles: BotProfiles["Service"];
  readonly rooms: Effect.Success<ReturnType<typeof makeBotRooms>>;
  readonly native: Effect.Success<typeof makeBotThreads>;
  readonly work: Effect.Success<ReturnType<typeof makeBotWork>>;
  readonly scheduled: ScheduledTasks.ScheduledTaskService["Service"];
}) {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* makeBotActionStore;
  const { profiles, rooms, native, work, scheduled } = deps;

  const stage = Effect.fn("BotActions.stage")(function* (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: string;
    readonly request: string;
    readonly stagedRunId?: RunId | undefined;
  }) {
    yield* profiles.requireEnabled;
    const binding = yield* profiles.ownership.lookup(input.threadId);
    const request = yield* decodeRequest(input.request);
    if (binding === null && request.type !== "ask_bot")
      return yield* actionError("Only Bot chats and active room turns can manage Bot work.");
    if (binding !== null) {
      if ((binding.kind !== "chat" && binding.kind !== "room") || request.type === "ask_bot")
        return yield* actionError("This action is not available in this thread.");
      yield* profiles.requireActive(binding.botId);
    }
    return yield* store
      .stage(input)
      .pipe(
        Effect.mapError(
          () => new BotError({ reason: "unavailable", detail: "Cannot stage action." }),
        ),
      );
  });

  const applyLocked = Effect.fn("BotActions.applyLocked")(function* (action: {
    readonly receipt: string;
    readonly threadId: string;
    readonly runId: string;
    readonly request: string;
  }) {
    yield* profiles.requireEnabled;
    const threadId = ThreadId.make(action.threadId);
    const runId = RunId.make(action.runId);
    const commandId = CommandId.make(action.receipt);
    const request = yield* decodeRequest(action.request);
    const binding = yield* profiles.ownership.lookup(threadId);
    // A recorded run may have been rolled back or removed before crash recovery.
    const [record] = yield* sql<{
      readonly payload: string;
      readonly interaction_mode: string | null;
    }>`
      SELECT m.payload_json AS payload,
        json_extract(a.payload_json, '$.startedModes.interactionMode') AS interaction_mode
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_run_attempts a
        ON a.attempt_id = json_extract(r.payload_json, '$.activeAttemptId')
        AND a.run_id = r.run_id AND a.status = 'completed'
      JOIN orchestration_v2_projection_messages m
        ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
        AND m.thread_id = r.thread_id AND m.role = 'user'
      WHERE r.run_id = ${runId} AND r.thread_id = ${threadId} AND r.status = 'completed'
    `;
    if (record === undefined) return yield* actionError("The source run is no longer available.");
    if (record.interaction_mode !== "default")
      return yield* actionError("The source run does not allow Bot actions.");
    const message = yield* decodeMessage(record.payload);
    if (request.type === "ask_bot") {
      if (
        binding !== null ||
        message.createdBy !== "user" ||
        message.senderThreadId !== undefined ||
        message.linkedSender !== undefined ||
        message.scheduledTaskId !== undefined
      )
        return yield* actionError("Only the original owner mention permits this request.");
      const members = (yield* profiles.list)
        .filter((bot) => !bot.paused)
        .map((bot) => ({
          botId: bot.id,
          handle: bot.handle,
          displayName: bot.handle,
        }));
      const target = members.find((bot) => bot.handle === request.handle);
      const { recipientBotIds } = resolveRoomMentions({
        text: message.text,
        members,
        senderBotId: "",
        defaultReply: { mode: "mention-only" },
      });
      if (target === undefined || !recipientBotIds.includes(target.botId))
        return yield* actionError("The owner did not mention this Bot in the original message.");
      const chat = yield* profiles.openChatLocked({
        botId: target.botId,
        target: "home",
        commandId,
      });
      yield* native.send({
        threadId: chat.threadId,
        messageId: MessageId.make(commandId),
        commandId,
        senderThreadId: threadId,
        createdBy: "agent",
        text: request.text,
        attachments: [],
      });
      return;
    }
    if (binding === null || (binding.kind !== "chat" && binding.kind !== "room"))
      return yield* actionError("Only Bot chats and active room turns can manage Bot work.");
    yield* profiles.requireActive(binding.botId);
    let source: BotWorkSource = { kind: "thread", threadId };
    if (binding.kind === "room") {
      const room = yield* rooms.sourceForRun(threadId, runId);
      if (room === null || room.botId !== binding.botId)
        return yield* actionError("The room request has stopped or the membership has changed.");
      source = { kind: "room", roomId: room.roomId, rootId: room.rootId };
    }
    switch (request.type) {
      case "create_schedule": {
        const bot = yield* profiles.requireActive(binding.botId);
        const projectId = yield* profiles.prepare(bot);
        yield* scheduled
          .createBotActionLocked(
            {
              commandId,
              title: request.title,
              prompt: request.prompt,
              enabled: request.enabled,
              schedule: request.schedule,
              ...(request.source === undefined ? {} : { source: request.source }),
              projectId,
              threadId: null,
              workspaceStrategy: { type: "root" },
              modelSelection: bot.modelSelection,
              runtimeMode: bot.runtimeMode,
              interactionMode: "default",
              createdBy: "agent",
              creationSource: "provider",
              botSchedule: {
                botId: binding.botId,
                target: request.target,
                ...(request.resultTarget === undefined
                  ? {}
                  : { resultTarget: request.resultTarget }),
              },
            },
            runId,
          )
          .pipe(
            Effect.mapError(
              (error) =>
                new BotError({
                  reason: error.cause === undefined ? "invalid" : "unavailable",
                  detail: "Cannot create Bot schedule.",
                }),
            ),
          );
        return;
      }
      case "reply_to_source": {
        const target = message.senderThreadId;
        if (
          binding.kind !== "chat" ||
          message.createdBy !== "agent" ||
          target === undefined ||
          target === threadId ||
          (yield* profiles.ownership.lookup(target)) !== null
        )
          return yield* actionError("This turn has no eligible originating thread to reply to.");
        yield* native.send({
          threadId: target,
          messageId: MessageId.make(commandId),
          commandId,
          senderThreadId: threadId,
          createdBy: "agent",
          text: request.text,
          attachments: [],
        });
        return;
      }
      case "create_work":
        if ((yield* profiles.getGrant(binding.botId, request.projectId)) === null)
          return yield* actionError("This Bot is not authorized for the requested project.");
        yield* work.createLocked({ ...request, source, botId: binding.botId, commandId });
        return;
      case "create_and_dispatch_work": {
        if ((yield* profiles.getGrant(binding.botId, request.projectId)) === null)
          return yield* actionError("This Bot is not authorized for the requested project.");
        const item = yield* work.createLocked({
          ...request,
          source,
          botId: binding.botId,
          commandId: CommandId.make(`${commandId}:create`),
        });
        const launched = yield* work.dispatchLocked({
          workId: item.id,
          text: request.text,
          ...(request.mode === undefined ? {} : { mode: request.mode }),
          ...(request.baseRef === undefined ? {} : { baseRef: request.baseRef }),
          commandId: CommandId.make(`${commandId}:dispatch`),
        });
        if (launched.runId === null)
          return yield* new BotError({
            reason: "unavailable",
            detail: "Worker launch is unconfirmed.",
          });
        return;
      }
      case "dispatch_work":
      case "update_work": {
        const detail = yield* work.get(request.workId);
        if (detail.work.botId !== binding.botId)
          return yield* actionError("The requested item does not belong to this Bot.");
        if (request.type === "dispatch_work") {
          const launched = yield* work.dispatchLocked({ ...request, commandId });
          if (launched.runId === null)
            return yield* new BotError({
              reason: "unavailable",
              detail: "Worker launch is unconfirmed.",
            });
        } else {
          yield* work.updateLocked({ ...request, commandId });
        }
        return;
      }
    }
  });

  const reconcile = Effect.fn("BotActions.reconcile")(function* (threadId?: ThreadId) {
    return yield* profiles.withAdmission(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          DELETE FROM bot_action_store
          WHERE run_id IS NULL AND staged_run_id IS NOT NULL
            ${threadId === undefined ? sql`` : sql`AND thread_id = ${threadId}`}
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs r
              WHERE r.thread_id = bot_action_store.thread_id
                AND r.run_id = bot_action_store.staged_run_id
                AND r.status IN ('failed', 'cancelled', 'interrupted', 'rolled_back')
            )
        `;
        const proofs = yield* sql<{
          readonly thread_id: string;
          readonly run_id: string;
          readonly provider_session_id: string;
          readonly receipt: string;
          readonly hash: string;
        }>`
          SELECT s.thread_id, r.run_id, s.provider_session_id, s.receipt, s.request_sha256 AS hash
          FROM bot_action_store s
          JOIN orchestration_v2_projection_provider_turns t
            ON t.thread_id = s.thread_id AND t.status = 'completed'
            AND json_extract(t.payload_json, '$.botActionProviderSessionId') = s.provider_session_id
          JOIN orchestration_v2_projection_run_attempts a
            ON a.attempt_id = t.run_attempt_id AND a.thread_id = t.thread_id
            AND (a.provider_turn_id IS NULL OR a.provider_turn_id = t.provider_turn_id)
            AND a.provider_thread_id = t.provider_thread_id
            AND a.root_node_id = t.node_id AND a.status = 'completed'
          JOIN orchestration_v2_projection_runs r
            ON r.run_id = a.run_id AND r.thread_id = t.thread_id AND r.status = 'completed'
            AND json_extract(r.payload_json, '$.activeAttemptId') = a.attempt_id
            AND r.provider_thread_id = t.provider_thread_id
          JOIN json_each(t.payload_json, '$.botActionReceipts') proof
            ON json_extract(proof.value, '$.receipt') = s.receipt
            AND json_extract(proof.value, '$.requestSha256') = s.request_sha256
          WHERE s.run_id IS NULL AND s.staged_run_id IS NULL
            AND s.created_at > ${now - terminalProofLifetimeMs}
            ${threadId === undefined ? sql`` : sql`AND s.thread_id = ${threadId}`}
          ORDER BY s.created_at, s.rowid
        `;
        const stagedRunProofs = yield* sql<{
          readonly thread_id: string;
          readonly run_id: string;
          readonly provider_session_id: string;
          readonly receipt: string;
          readonly hash: string;
        }>`
          SELECT s.thread_id, r.run_id, s.provider_session_id, s.receipt, s.request_sha256 AS hash
          FROM bot_action_store s
          JOIN orchestration_v2_projection_runs r
            ON r.thread_id = s.thread_id AND r.run_id = s.staged_run_id AND r.status = 'completed'
          JOIN orchestration_v2_projection_run_attempts a
            ON a.attempt_id = json_extract(r.payload_json, '$.activeAttemptId')
            AND a.run_id = r.run_id AND a.thread_id = r.thread_id
            AND a.provider_thread_id = r.provider_thread_id AND a.status = 'completed'
          WHERE s.run_id IS NULL AND s.staged_run_id IS NOT NULL
            AND s.created_at > ${now - terminalProofLifetimeMs}
            ${threadId === undefined ? sql`` : sql`AND s.thread_id = ${threadId}`}
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_provider_turns t
              WHERE t.thread_id = r.thread_id
                AND t.run_attempt_id = a.attempt_id
                AND (a.provider_turn_id IS NULL OR t.provider_turn_id = a.provider_turn_id)
                AND t.provider_thread_id = a.provider_thread_id
                AND t.node_id = a.root_node_id
                AND t.status = 'completed'
            )
          ORDER BY s.created_at, s.rowid
        `;
        const unique = new Map<string, (typeof proofs)[number] | null>();
        for (const proof of [...proofs, ...stagedRunProofs])
          unique.set(proof.receipt, unique.has(proof.receipt) ? null : proof);
        for (const proof of unique.values()) {
          if (proof === null) continue;
          yield* store.claim({
            threadId: proof.thread_id,
            runId: proof.run_id,
            providerSessionId: proof.provider_session_id,
            receipts: [{ receipt: proof.receipt, requestSha256: proof.hash }],
          });
        }
        let afterRowId = 0;
        let changed = false;
        for (;;) {
          const pending = yield* store.pending({
            ...(threadId === undefined ? {} : { threadId }),
            afterRowId,
          });
          if (pending.length === 0) break;
          for (const action of pending) {
            afterRowId = action.rowid;
            changed = true;
            const outcome = yield* applyLocked(action).pipe(
              Effect.as(null),
              Effect.catch((error) =>
                Effect.succeed(
                  isBotError(error)
                    ? error
                    : new BotError({
                        reason: "unavailable",
                        detail: "Unable to apply Bot action.",
                      }),
                ),
              ),
            );
            if (outcome?.reason === "unavailable")
              yield* store.defer({
                receipt: action.receipt,
                runId: action.runId,
                error:
                  "Unable to apply this Bot action. Check the source conversation and try again.",
              });
            else
              yield* store.finish({
                receipt: action.receipt,
                runId: action.runId,
                error: outcome?.detail ?? null,
              });
          }
        }
        return changed;
      }),
    );
  });

  return { stage, reconcile };
});
