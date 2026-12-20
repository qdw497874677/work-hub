import {
  BotError,
  BotId,
  CommandId,
  ModelSelection,
  type RunId,
  type ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import type { BotProfiles } from "../BotProfiles.ts";
import type { makeBotThreads } from "../BotThreads.ts";
import { makeTidySources } from "../BotTidySources.ts";
import { unavailable } from "./ChannelErrors.ts";

type Dispatch = Extract<OrchestrationV2Command, { type: "message.dispatch" }>;
const forbidden = new BotError({
  reason: "forbidden",
  detail: "Only the paired owner can continue the current private Bot Agent conversation.",
});
const busy = new BotError({
  reason: "conflict",
  detail: "Wait for the current channel reply to finish before sending another message.",
});
const decodeSelection = Schema.decodeEffect(Schema.fromJsonString(ModelSelection));
const isBotError = Schema.is(BotError);
const sanitize = (error: unknown) => (isBotError(error) ? error : unavailable());

// A fresh session keeps the timeline but stops native recovery reinjecting the aborted request.
export const needsFreshChannelContext = (sql: SqlClient.SqlClient, threadId: string) =>
  sql`SELECT 1 FROM orchestration_v2_projection_runs r
    WHERE r.thread_id=${threadId} AND (
      (r.status IN ('failed','interrupted','cancelled','rolled_back')
        AND (${threadId.startsWith("bot-im:") ? 1 : 0}=1 OR substr(json_extract(r.payload_json,'$.userMessageId'),1,7)='bot-im:'))
      OR EXISTS (SELECT 1 FROM bot_im_inbox i
        WHERE i.message_id=json_extract(r.payload_json,'$.userMessageId') AND i.thread_id=r.thread_id
          AND (i.stopped=1 OR i.state IN ('failed','expired','stopped')))
      OR EXISTS (SELECT 1 FROM bot_im_local_turns l
        WHERE l.message_id=json_extract(r.payload_json,'$.userMessageId') AND l.thread_id=r.thread_id
          AND l.stopped=1))
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs reset
        WHERE reset.thread_id=r.thread_id AND reset.ordinal>r.ordinal AND reset.status='completed'
          AND json_extract(reset.payload_json,'$.freshContext')=1)
    LIMIT 1`.pipe(Effect.map((rows) => rows.length > 0));

export const makeReconcileLocalTurns = Effect.fn("ChannelLocalTurns.makeReconcile")(function* (
  profiles: Pick<BotProfiles["Service"], "readEnabled">,
  native: Pick<Effect.Success<typeof makeBotThreads>, "cancel">,
) {
  const sql = yield* SqlClient.SqlClient;
  const sources = yield* makeTidySources;
  return Effect.fn("ChannelLocalTurns.reconcile")(function* () {
    const active = yield* sql<{
      thread_id: ThreadId;
      message_id: string;
      run_id: RunId;
      session_id: string;
      revoked: number;
    }>`SELECT l.*, (l.stopped=1 OR c.channel_id IS NULL) AS revoked FROM bot_im_local_active l
      LEFT JOIN bot_im_owner_threads c ON c.thread_id=l.thread_id AND c.channel_id=l.channel_id
        AND c.revision=l.revision AND c.owner_after=l.owner_after`;
    if (!active.length) return false;
    const enabled = yield* profiles.readEnabled;
    for (const row of active) {
      if (enabled && !row.revoked && (yield* sources.authorized(row.session_id))) continue;
      yield* sql`UPDATE bot_im_local_turns SET stopped=1
        WHERE message_id=${row.message_id} AND stopped=0 AND (run_id IS NULL OR run_id=${row.run_id})`;
      yield* native
        .cancel({
          threadId: row.thread_id,
          runId: row.run_id,
          commandId: CommandId.make(`bot-im-stop-local:${row.run_id}`),
        })
        .pipe(Effect.ignore);
    }
    return true;
  });
});

export const makeChannelLocalDispatch = Effect.fn("ChannelLocalTurns.makeDispatch")(function* (
  profiles: Pick<BotProfiles["Service"], "withAdmission" | "requireActive">,
  native: Pick<Effect.Success<typeof makeBotThreads>, "homeProjectId">,
  wake: Effect.Effect<void> = Effect.void,
) {
  const sql = yield* SqlClient.SqlClient;
  const sources = yield* makeTidySources;
  const prepare = Effect.fn("ChannelLocalTurns.prepare")(
    function* (input: Dispatch, session: string) {
      const { threadId, messageId, commandId, creationSource } = input;
      if (
        !threadId.startsWith("bot-im:") ||
        messageId.startsWith("bot-im:") ||
        input.createdBy !== "user" ||
        (creationSource !== "web" && creationSource !== "mobile") ||
        !(yield* sources.authorized(session))
      )
        return yield* forbidden;
      if (
        (input.deliveryIntent !== undefined && input.deliveryIntent !== "auto") ||
        (input.dispatchMode.type !== "start_immediately" &&
          input.dispatchMode.type !== "queue_after_active") ||
        input.text.trimStart().startsWith("/") ||
        input.context?.guest ||
        input.guestMessageId ||
        input.notification ||
        input.scheduledTaskId ||
        input.senderThreadId ||
        input.linkedSender ||
        input.idleCompaction ||
        input.freshContext ||
        input.outputSchema ||
        input.sourcePlanRef ||
        input.restartContinuationOfRunId ||
        input.usageLimitContinuationOfRunId ||
        input.manualContinuationOfRunId ||
        input.steerFollowUpOfRunId ||
        input.usageLimitRecoveryRequestId ||
        input.steerFollowUpAfterRunOrdinal !== undefined ||
        input.delegatedCompletion
      )
        return yield* new BotError({
          reason: "invalid",
          detail: "Send a regular message in this channel conversation.",
        });
      const [channel] = yield* sql<{
        bot_id: BotId;
        channel_id: string;
        revision: number;
        owner_after: number;
        project_id: string;
      }>`SELECT * FROM bot_im_owner_threads WHERE thread_id=${threadId}`;
      if (!channel || channel.project_id !== (yield* native.homeProjectId(BotId.make(threadId))))
        return yield* forbidden;
      const bot = yield* profiles.requireActive(channel.bot_id);
      const [prior] = yield* sql<{
        run_id: string | null;
        fresh: number | null;
      }>`SELECT r.run_id,json_extract(r.payload_json,'$.freshContext') AS fresh
        FROM bot_im_local_turns l LEFT JOIN orchestration_v2_projection_runs r ON r.thread_id=l.thread_id
          AND json_extract(r.payload_json,'$.userMessageId')=l.message_id
        WHERE l.command_id=${commandId} AND l.message_id=${messageId} AND l.thread_id=${threadId}
          AND l.channel_id=${channel.channel_id} AND l.revision=${channel.revision}
          AND l.owner_after=${channel.owner_after} AND l.session_id=${session}`;
      const fresh = prior?.run_id ? !!prior.fresh : yield* needsFreshChannelContext(sql, threadId);
      if (!prior?.run_id) {
        const [occupied] = yield* sql`SELECT 1 FROM bot_im_inbox WHERE thread_id=${threadId}
        AND state IN ('received','running')
        UNION ALL SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id=${threadId}
          AND status IN ('preparing','queued','starting','running','waiting') LIMIT 1`;
        if (occupied) return yield* busy;
      }
      if (!prior) {
        const [inserted] = yield* sql`INSERT INTO bot_im_local_turns
        (message_id,command_id,thread_id,channel_id,revision,owner_after,session_id)
        SELECT ${messageId},${commandId},thread_id,channel_id,revision,owner_after,${session}
        FROM bot_im_owner_threads WHERE thread_id=${threadId} AND channel_id=${channel.channel_id}
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_messages WHERE message_id=${messageId})
          AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts WHERE command_id=${commandId})
        ON CONFLICT DO NOTHING RETURNING message_id`;
        if (!inserted) return yield* forbidden;
      }
      // The composer's default "auto" can steer an active IM turn whose answer goes to the platform.
      return {
        type: "message.dispatch",
        commandId,
        threadId,
        messageId,
        createdBy: "user",
        creationSource,
        text: input.text,
        attachments: input.attachments,
        ...(input.context ? { context: input.context } : {}),
        modelSelection: bot.modelSelection,
        ...(fresh ? { freshContext: true } : {}),
        dispatchMode: { type: "queue_after_active" },
      } satisfies Dispatch;
    },
    sql.withTransaction,
    Effect.mapError(sanitize),
  );

  return <A, E, R>(
    command: Dispatch,
    session: string,
    send: (input: Dispatch) => Effect.Effect<A, E, R>,
  ) =>
    profiles.withAdmission(
      prepare(command, session).pipe(Effect.flatMap(send), Effect.ensuring(wake)),
    );
});

export const makeChannelLocalClaim = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sources = yield* makeTidySources;
  return Effect.fn("ChannelLocalTurns.claim")(function* (
    message: OrchestrationV2ConversationMessage,
    run: OrchestrationV2Run,
    attempt: OrchestrationV2RunAttempt,
    notInterrupted: Statement.Fragment,
    enabled: Effect.Effect<boolean>,
  ) {
    if (
      message.id !== run.userMessageId ||
      message.threadId !== run.threadId ||
      message.id.startsWith("bot-im:") ||
      message.createdBy !== "user" ||
      (message.creationSource !== "web" && message.creationSource !== "mobile") ||
      message.role !== "user" ||
      message.context?.guest ||
      message.senderThreadId ||
      message.scheduledTaskId ||
      message.linkedSender ||
      message.notification ||
      message.idleCompaction ||
      message.delegatedCompletion ||
      message.workflowScript ||
      message.text.trimStart().startsWith("/")
    )
      return "failed" as const;
    const authorized = Effect.gen(function* () {
      if (!(yield* enabled)) return false;
      const [binding] = yield* sql<{ session_id: string; model_selection_json: string }>`
        SELECT l.session_id,c.model_selection_json FROM bot_im_local_turns l
        JOIN bot_im_owner_threads c ON c.thread_id=l.thread_id AND c.channel_id=l.channel_id
          AND c.revision=l.revision AND c.owner_after=l.owner_after
        JOIN orchestration_v2_projection_runs r ON r.thread_id=l.thread_id AND r.run_id=l.run_id
        WHERE l.message_id=${message.id} AND l.thread_id=${run.threadId} AND l.run_id=${run.id} AND l.stopped=0
          AND r.status IN ('starting','running') AND json_extract(r.payload_json,'$.activeAttemptId')=${attempt.id}
          AND json_extract(r.payload_json,'$.userMessageId')=l.message_id
          AND ${notInterrupted}
          AND NOT EXISTS (SELECT 1 FROM bot_im_inbox i WHERE i.thread_id=l.thread_id AND i.state='running')`;
      return (
        !!binding &&
        (yield* sources.authorized(binding.session_id)) &&
        modelSelectionsEqual(
          yield* decodeSelection(binding.model_selection_json),
          run.modelSelection,
        )
      );
    }).pipe(Effect.orElseSucceed(() => false));
    // The source label comes from the client. Require the original server-admitted command as well.
    const [claimed] = yield* sql`UPDATE bot_im_local_turns SET run_id=${run.id}
      WHERE thread_id=${run.threadId} AND message_id=${message.id} AND run_id IS NULL AND stopped=0 AND EXISTS (
        SELECT 1 FROM orchestration_command_receipts r JOIN orchestration_events e ON e.command_id=r.command_id
        WHERE r.command_id=bot_im_local_turns.command_id AND r.aggregate_id=${run.threadId}
          AND r.status='accepted' AND r.command_type='message.dispatch' AND r.aggregate_kind='thread'
          AND e.stream_id=r.aggregate_id AND e.application_event_version=2 AND e.event_type='message.updated'
          AND json_extract(e.payload_json,'$.id')=${message.id}
      ) RETURNING run_id`;
    return claimed && (yield* authorized) ? { authorized } : ("failed" as const);
  });
});
