import {
  BotMessagingChannel,
  MessageId,
  ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TextGenerators from "../../textGeneration/TextGenerators.ts";
import { makeChannelLocalClaim } from "./ChannelLocalTurns.ts";

type Input = {
  readonly message?: OrchestrationV2ConversationMessage | undefined;
  readonly run: OrchestrationV2Run;
  readonly attempt: OrchestrationV2RunAttempt;
  readonly rootNode: OrchestrationV2ExecutionNode;
  readonly providerThread: OrchestrationV2ProviderThread;
};

type Result =
  | "completed"
  | "failed"
  | "superseded"
  | { readonly authorized: Effect.Effect<boolean>; readonly homeBotId?: string };

export const ChannelTurn = Context.Reference<{
  readonly start: (input: Input) => Effect.Effect<Result>;
}>("work-hub/bots/messaging/ChannelTurn", {
  defaultValue: () => ({ start: () => Effect.succeed("failed") }),
});

const decodeModel = Schema.decodeUnknownOption(
  Schema.fromJsonString(BotMessagingChannel.fields.model),
);
const encodePrompt = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeSelection = Schema.decodeUnknownEffect(Schema.fromJsonString(ModelSelection));

export const layer = Layer.effect(
  ChannelTurn,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const settings = yield* ServerSettings.ServerSettingsService;
    const generators = yield* TextGenerators.TextGenerators;
    const sink = yield* EventSink.EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const claimLocal = yield* makeChannelLocalClaim;

    const start = Effect.fn("ChannelTurn.start")(function* (input: Input) {
      const { run, attempt, rootNode, providerThread } = input;
      const threadId = run.threadId;
      const requestId = ids.derive.runSignalTurnItem({
        runId: run.id,
        signal: "interrupt-request",
      });
      const resultId = ids.derive.runSignalTurnItem({ runId: run.id, signal: "interrupt-result" });
      const notInterrupted = sql`NOT (EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId} AND turn_item_id = ${requestId})
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId} AND turn_item_id = ${resultId}))`;
      const current = Effect.fn("ChannelTurn.current")(function* (claimed: number) {
        const now = yield* Clock.currentTimeMillis;
        return yield* sql<{
          readonly id: string;
          readonly channel_id: string;
          readonly revision: number;
          readonly sender_id: string;
          readonly chat_id: string;
          readonly text: string;
          readonly model_json: string;
          readonly received_at: number;
          readonly media_json: string | null;
          readonly route_id: string | null;
          readonly assistant_id: string | null;
          readonly role: string | null;
          readonly owner_agent: number;
          readonly bot_id: string;
        }>`SELECT i.id, i.channel_id, i.revision, i.sender_id, i.chat_id, i.text, c.model_json, i.received_at,i.media_json,i.route_id,i.assistant_id,d.role,c.owner_agent,c.bot_id
        FROM bot_im_inbox i JOIN bot_im_channels c ON c.id = i.channel_id
        JOIN bot_im_dispatchable d ON d.id=i.id
        JOIN orchestration_v2_projection_runs r ON r.run_id = ${run.id} AND r.thread_id = i.thread_id
        WHERE i.thread_id = ${threadId} AND i.message_id = ${run.userMessageId}
          AND i.claimed = ${claimed}
          AND (i.claimed=1 OR i.expires_at > ${now})
          AND ((i.claimed = 0 AND (i.run_id IS NULL OR i.run_id = ${run.id}))
            OR (i.claimed = 1 AND i.run_id = ${run.id}))
          AND (d.grant_expires IS NULL OR d.grant_expires=0 OR d.grant_expires>${now})
          AND (r.status = 'starting' OR (r.status = 'running' AND i.claimed=1 AND c.owner_agent=1 AND i.route_id IS NULL AND i.assistant_id IS NULL))
          AND json_extract(r.payload_json, '$.activeAttemptId') = ${attempt.id}
          AND ${notInterrupted}
        LIMIT 1`;
      });

      const settleInterrupted = Effect.gen(function* () {
        const now = yield* DateTime.now;
        const common = {
          threadId,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
        };
        const pendingInterrupt = yield* sql<{
          readonly id: string;
        }>`SELECT turn_item_id AS id FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId} AND turn_item_id = ${requestId} AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId} AND turn_item_id = ${resultId})`;
        const events: Array<OrchestrationV2DomainEvent> = [
          ...(pendingInterrupt.length === 0
            ? []
            : [
                {
                  ...common,
                  id: yield* ids.allocate.event({ threadId }),
                  type: "turn-item.updated",
                  payload: {
                    id: resultId,
                    threadId,
                    runId: run.id,
                    nodeId: rootNode.id,
                    providerThreadId: providerThread.id,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: requestId,
                    ordinal: run.ordinal * 100 + 98,
                    status: "interrupted",
                    title: "Interrupted",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                    type: "run_interrupt_result",
                    message: "IM generation interrupted",
                  },
                } satisfies OrchestrationV2DomainEvent,
              ]),
          {
            ...common,
            id: yield* ids.allocate.event({ threadId }),
            type: "run.updated",
            payload: { ...run, status: "interrupted", completedAt: now },
          },
          {
            ...common,
            id: yield* ids.allocate.event({ threadId }),
            type: "run-attempt.updated",
            payload: { ...attempt, status: "interrupted", completedAt: now },
          },
          {
            ...common,
            id: yield* ids.allocate.event({ threadId }),
            type: "node.updated",
            payload: { ...rootNode, status: "interrupted", completedAt: now },
          },
        ];
        yield* sink.writeIfRunCurrent({
          threadId,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events,
        });
      }).pipe(Effect.ignoreCause);

      const waitForRevocation = Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep("250 millis");
          const authorized = yield* settings
            .withSettingsSnapshot((snapshot) =>
              snapshot.botsEnabled
                ? Effect.gen(function* () {
                    return (yield* current(0)).length > 0 || (yield* current(1)).length > 0;
                  })
                : Effect.succeed(false),
            )
            .pipe(Effect.orElseSucceed(() => false));
          if (!authorized) return;
        }
      });

      const runSafely = Effect.gen(function* () {
        if (input.message?.creationSource === "web" || input.message?.creationSource === "mobile") {
          if (!threadId.startsWith("bot-im:")) return "failed" as const;
          return yield* claimLocal(
            input.message,
            run,
            attempt,
            notInterrupted,
            settings.getSettings.pipe(
              Effect.map((config) => config.botsEnabled),
              Effect.orElseSucceed(() => false),
            ),
          );
        }
        const row = (yield* current(0))[0];
        if (!row) return "failed" as const;
        const beforeSend = settings
          .withSettingsSnapshot((snapshot) =>
            snapshot.botsEnabled
              ? sql.withTransaction(
                  Effect.gen(function* () {
                    if ((yield* current(0))[0]?.id !== row.id) return false;
                    const changed = yield* sql<{
                      readonly id: string;
                    }>`UPDATE bot_im_inbox SET claimed = 1, run_id = ${run.id}
                  WHERE id = ${row.id} AND claimed = 0 AND stopped = 0 AND state = 'running'
                  AND (run_id IS NULL OR run_id = ${run.id}) RETURNING id`;
                    return changed.length === 1;
                  }),
                )
              : Effect.succeed(false),
          )
          .pipe(Effect.orElseSucceed(() => false));
        if (row.owner_agent && row.route_id === null && row.assistant_id === null) {
          const { message } = input;
          const sharedHome = !threadId.startsWith("bot-im:");
          if (
            !message ||
            message.threadId !== threadId ||
            message.role !== "user" ||
            message.id !== run.userMessageId ||
            message.id !== `bot-im:${row.id}` ||
            message.createdBy !== "user" ||
            message.creationSource !== "server" ||
            message.text !== row.text ||
            message.attachments.length ||
            message.context?.guest ||
            message.senderThreadId ||
            message.scheduledTaskId ||
            message.linkedSender ||
            row.media_json ||
            row.text.trimStart().startsWith("/") ||
            !(yield* beforeSend)
          )
            return "failed" as const;
          // A session can open after a stop, a mode switch or a change to the Bot's provider.
          const authorized = Effect.gen(function* () {
            if (!(yield* settings.getSettings).botsEnabled) return false;
            const table = sharedHome ? sql`bot_im_home_threads` : sql`bot_im_owner_threads`;
            const [binding] = yield* sql<{ selection: string }>`
              SELECT c.model_selection_json AS selection FROM ${table} c
              WHERE c.channel_id=${row.channel_id} AND c.bot_id=${row.bot_id}
                AND c.thread_id=${threadId} AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs r
                  WHERE r.thread_id=c.thread_id AND r.run_id=${run.id}
                    AND json_extract(r.payload_json,'$.userMessageId')=${run.userMessageId})`;
            return (
              !!binding &&
              modelSelectionsEqual(yield* decodeSelection(binding.selection), run.modelSelection) &&
              (yield* current(1))[0]?.id === row.id
            );
          }).pipe(Effect.orElseSucceed(() => false));
          return (yield* authorized)
            ? { authorized, ...(sharedHome ? { homeBotId: row.bot_id } : {}) }
            : ("failed" as const);
        }
        if (!threadId.startsWith("bot-im:")) return "failed" as const;
        const model = decodeModel(row.model_json ?? "null");
        if (Option.isNone(model) || (model.value === null && !row.media_json))
          return "failed" as const;
        const history = yield* sql<{ readonly text: string; readonly result: string }>`
          SELECT text, result FROM bot_im_inbox WHERE thread_id = ${threadId}
          AND channel_id = ${row.channel_id} AND revision = ${row.revision}
          AND model_revision=(SELECT model_revision FROM bot_im_inbox WHERE id=${row.id})
          AND sender_id = ${row.sender_id} AND chat_id = ${row.chat_id}
          AND route_id IS ${row.route_id} AND assistant_id IS ${row.assistant_id} AND media_json IS NULL
          AND state = 'completed' AND result IS NOT NULL AND received_at < ${row.received_at}
          ORDER BY received_at DESC, id DESC LIMIT 6`;
        const prompt = yield* encodePrompt({
          instruction:
            "Reply directly to the user's message, using the conversation only for context.",
          ...(row.role ? { publicRole: row.role } : {}),
          history: [...history]
            .reverse()
            .map(({ text, result }) => ({ user: text, assistant: result })),
          user: row.text,
        });
        const reply =
          row.media_json || !model.value
            ? beforeSend.pipe(
                Effect.map((allowed) =>
                  allowed ? "附件已保存在 Work Hub 原会话，未交给模型读取。" : "",
                ),
              )
            : generators.generateDirect(model.value, model.value.model, prompt, beforeSend);
        const generated = yield* Effect.race(
          reply.pipe(
            Effect.timeoutOption("2 minutes"),
            Effect.result,
            Effect.map((result) => ({ type: "generated" as const, result })),
          ),
          waitForRevocation.pipe(Effect.as({ type: "revoked" as const })),
        ).pipe(Effect.onInterrupt(() => settleInterrupted));
        if (generated.type === "revoked") {
          yield* settleInterrupted;
          return "superseded" as const;
        }
        const result = generated.result;
        if (
          result._tag === "Failure" ||
          Option.isNone(result.success) ||
          result.success.value.trim() === ""
        )
          return "failed" as const;
        const answer = result.success.value;
        const now = yield* DateTime.now;
        const messageId = MessageId.make(`bot-im:reply:${run.id}`);
        const providerTurnId = ids.derive.providerTurn({
          driver: providerThread.driver,
          nativeTurnId: `bot-im:${run.id}`,
        });
        const common = {
          threadId,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
        };
        const events: Array<OrchestrationV2DomainEvent> = [];
        const event = () => ids.allocate.event({ threadId });
        events.push({
          ...common,
          id: yield* event(),
          type: "provider-turn.updated",
          payload: {
            id: providerTurnId,
            providerThreadId: providerThread.id,
            nodeId: rootNode.id,
            runAttemptId: attempt.id,
            nativeTurnRef: null,
            ordinal: run.ordinal,
            status: "completed",
            startedAt: now,
            completedAt: now,
            resultMessageId: messageId,
          },
        });
        events.push({
          ...common,
          id: yield* event(),
          type: "message.updated",
          payload: {
            id: messageId,
            threadId,
            runId: run.id,
            nodeId: rootNode.id,
            role: "assistant",
            text: answer,
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            createdAt: now,
            updatedAt: now,
          },
        });
        events.push({
          ...common,
          id: yield* event(),
          type: "turn-item.updated",
          payload: {
            id: ids.derive.runSignalTurnItem({ runId: run.id, signal: "bot-im-answer" }),
            threadId,
            runId: run.id,
            nodeId: rootNode.id,
            providerThreadId: providerThread.id,
            providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: run.ordinal * 100 + 1,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            phase: "final_answer",
            messageId,
            text: answer,
            streaming: false,
          },
        });
        events.push({
          ...common,
          id: yield* event(),
          type: "run.updated",
          payload: { ...run, status: "completed", startedAt: now, completedAt: now },
        });
        events.push({
          ...common,
          id: yield* event(),
          type: "run-attempt.updated",
          payload: {
            ...attempt,
            status: "completed",
            providerTurnId,
            startedAt: now,
            completedAt: now,
          },
        });
        events.push({
          ...common,
          id: yield* event(),
          type: "node.updated",
          payload: { ...rootNode, status: "completed", startedAt: now, completedAt: now },
        });
        const written = yield* settings.withSettingsSnapshot((snapshot) =>
          snapshot.botsEnabled
            ? sink.write({
                events,
                onlyIf: current(1).pipe(
                  Effect.map((rows) => rows[0]?.id === row.id),
                  Effect.orElseSucceed(() => false),
                ),
              })
            : Effect.succeed([]),
        );
        return written.length > 0 ? ("completed" as const) : ("failed" as const);
      });
      return yield* runSafely.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed("failed" as const),
        ),
      );
    });
    return { start };
  }),
);
