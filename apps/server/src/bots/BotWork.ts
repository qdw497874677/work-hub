// oxlint-disable effecttsgo/node-builtin-import -- IDs are stable across restarts.
import * as NodeCrypto from "node:crypto";
import {
  BotError,
  CommandId,
  DEFAULT_BOT_WORKER_LIMIT,
  MessageId,
  RunId,
  ThreadId,
  type BotGrantMode,
  type BotId,
  type BotProfile,
  type ChatFileAttachment,
  type ProjectId,
} from "@t3tools/contracts";
import {
  BotWork,
  BotWorkDispatchInput,
  BotWorkEvent,
  BotWorkId,
  ModelSelection,
  type BotWorkCreateInput,
  type BotWorkAcceptInput,
  type BotWorkInstructInput,
  type BotWorkSource,
  type BotWorkStopInput,
  type BotWorkUpdateInput,
  type BotWorker,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as SqlClient from "effect/sql/SqlClient";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { makeBotThreads } from "./BotThreads.ts";

type Dependencies = {
  readonly requireEnabled: Effect.Effect<void, BotError>;
  readonly requireActive: (id: BotId) => Effect.Effect<BotProfile, BotError>;
  readonly getGrant: (
    botId: BotId,
    projectId: ProjectId,
  ) => Effect.Effect<BotGrantMode | null, BotError>;
  readonly withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly withWorkerReservation?: <A, E, R>(
    reserve: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | BotError, R>;
  readonly workerLimit?: (botId: BotId) => Effect.Effect<number, BotError>;
  readonly deviceLimit?: Effect.Effect<number, BotError>;
  readonly onLaunchRejected?: Effect.Effect<void>;
  readonly enqueueAcceptedWork: (work: BotWork) => Effect.Effect<void, BotError>;
  readonly deliverOwnerAnswer?: (input: {
    readonly work: BotWork;
    readonly question: string | null;
    readonly answer: string;
    readonly commandId: CommandId;
  }) => Effect.Effect<
    | { readonly ok: true; readonly roomThreadId?: ThreadId }
    | { readonly ok: false; readonly reason: string },
    BotError
  >;
  readonly deliverResult: (input: {
    readonly source: BotWorkSource;
    readonly workId: BotWorkId;
    readonly botId: BotId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly result: string;
    readonly commandId: CommandId;
  }) => Effect.Effect<
    { readonly ok: true } | { readonly ok: false; readonly reason: string },
    BotError
  >;
};
type WorkerRow = {
  command_id: string;
  work_id: string;
  thread_id: string;
  message_id: string;
  run_id: string | null;
  state: BotWorker["state"];
  result: string | null;
  delivered: number;
  delivery_error: string | null;
  request: string;
  model_selection: string | null;
  runtime_mode: string | null;
  invalidated: number;
};
type InstructionRow = {
  command_id: string;
  work_id: string;
  thread_id: string;
  message_id: string;
  text: string;
  state: "legacy" | BotWorker["state"];
  run_id: string | null;
  result: string | null;
  delivered: number;
  delivery_error: string | null;
  invalidated: number;
};
type CurrentWorkerRow = Pick<
  WorkerRow,
  | "thread_id"
  | "message_id"
  | "run_id"
  | "state"
  | "result"
  | "delivery_error"
  | "delivered"
  | "invalidated"
>;
const encodeKey = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const key = (...parts: ReadonlyArray<string>) =>
  NodeCrypto.createHash("sha256").update(encodeKey(parts)).digest("hex");
export function botWorkerIds(commandId: CommandId) {
  const suffix = key(commandId);
  return {
    threadId: ThreadId.make(`bot-worker:${suffix}`),
    messageId: MessageId.make(`bot-worker-message:${suffix}`),
    launchCommand: CommandId.make(`bot-worker-launch:${suffix}`),
  };
}
const workJson = Schema.fromJsonString(BotWork);
const eventJson = Schema.fromJsonString(BotWorkEvent);
const dispatchJson = Schema.fromJsonString(BotWorkDispatchInput);
const decodeWork = Schema.decodeEffect(workJson);
const encodeWork = Schema.encodeEffect(workJson);
const decodeEvent = Schema.decodeEffect(eventJson);
const encodeEvent = Schema.encodeEffect(eventJson);
const decodeDispatch = Schema.decodeEffect(dispatchJson);
const encodeDispatch = Schema.encodeEffect(dispatchJson);
const modelSelectionJson = Schema.fromJsonString(ModelSelection);
const invalid = (detail: string) => new BotError({ reason: "invalid", detail });
const unavailable = (operation: string) => (_cause: unknown) =>
  new BotError({ reason: "unavailable", detail: `${operation} failed.` });
const isProjectionError = Schema.is(Orchestrator.OrchestratorProjectionError);
const isProjectionThreadNotFound = Schema.is(ProjectionStore.ProjectionStoreThreadNotFoundError);

export const makeBotWork = Effect.fn("BotWork.make")(function* (deps: Dependencies) {
  const sql = yield* SqlClient.SqlClient;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const projects = yield* ProjectService.ProjectService;
  const botThreads = yield* makeBotThreads;
  const reconcileLock = yield* Semaphore.make(1);

  const read = Effect.fn("BotWork.read")(function* (id: BotWorkId) {
    const rows = yield* sql<{ data: string }>`SELECT data FROM bot_work WHERE id = ${id}`;
    if (!rows[0]) return yield* new BotError({ reason: "not-found", detail: "Work not found." });
    return yield* decodeWork(rows[0].data).pipe(Effect.mapError(unavailable("Decode work")));
  });
  const queuedWorkers = Effect.fn("BotWork.queuedWorkers")(function* (id: BotWorkId) {
    const rows = yield* sql<{
      count: number;
    }>`SELECT count(*) AS count FROM bot_action_store WHERE queued_work_id = ${id} AND completed_at IS NULL`;
    return rows[0]?.count ?? 0;
  });
  const withQueuedWorkers = (work: BotWork, count: number): BotWork =>
    count > 0 ? { ...work, queuedWorkers: count } : work;
  const worker = Effect.fn("BotWork.worker")(function* (workId: BotWorkId, threadId: ThreadId) {
    const rows =
      yield* sql<WorkerRow>`SELECT * FROM bot_work_workers WHERE work_id = ${workId} AND thread_id = ${threadId}`;
    if (!rows[0]) return yield* new BotError({ reason: "not-found", detail: "Worker not found." });
    return rows[0];
  });
  const authorize = Effect.fn("BotWork.authorize")(function* (work: BotWork, direct = false) {
    const bot = yield* deps.requireActive(work.botId);
    const grant = yield* deps.getGrant(work.botId, work.projectId);
    if (grant === null || (direct && grant !== "direct"))
      return yield* new BotError({
        reason: "forbidden",
        detail: "Project grant does not permit this work.",
      });
    return bot;
  });
  const deliverWorkerResult = Effect.fn("BotWork.deliverWorkerResult")(function* (input: {
    work: BotWork;
    row: WorkerRow;
    commandId: string;
    instruction: boolean;
    runId: RunId;
    result: string;
    source: BotWorkSource;
  }) {
    const request = yield* decodeDispatch(input.row.request).pipe(
      Effect.mapError(unavailable("Decode dispatch")),
    );
    return yield* deps.withAdmission(
      Effect.gen(function* () {
        const current = input.instruction
          ? yield* sql<{
              invalidated: number;
            }>`SELECT invalidated FROM bot_worker_instructions WHERE command_id = ${input.commandId}`
          : yield* sql<{
              invalidated: number;
            }>`SELECT invalidated FROM bot_work_workers WHERE command_id = ${input.commandId}`;
        if (
          !current[0] ||
          current[0].invalidated ||
          (yield* Effect.result(authorize(input.work, request.mode === "direct")))._tag ===
            "Failure"
        )
          return null;
        return yield* deps
          .deliverResult({
            source: input.source,
            workId: input.work.id,
            botId: input.work.botId,
            threadId: ThreadId.make(input.row.thread_id),
            runId: input.runId,
            result: input.result,
            commandId: CommandId.make(
              `${input.instruction ? "bot-worker-instruction-delivery" : "bot-worker-delivery"}:${key(input.commandId)}`,
            ),
          })
          .pipe(
            Effect.orElseSucceed(() => ({ ok: false as const, reason: "Result delivery failed." })),
          );
      }),
    );
  });
  const review = Effect.fn("BotWork.review")(function* (work: BotWork) {
    if (work.status === "waiting-owner" || work.status === "done" || work.status === "cancelled")
      return undefined;
    const workers =
      yield* sql<WorkerRow>`SELECT * FROM bot_work_workers WHERE work_id = ${work.id} ORDER BY rowid DESC LIMIT 201`;
    if (workers.length === 0 || workers.length > 200) return undefined;
    if (workers[0]?.state === "failed" && workers[0].run_id === null && !workers[0].invalidated)
      return undefined;
    const project = yield* projects
      .getById(work.projectId)
      .pipe(Effect.mapError(unavailable("Read project")));
    if (
      Option.isNone(project) ||
      project.value.deletedAt !== null ||
      project.value.archivedAt != null
    )
      return undefined;
    if ((yield* Effect.result(authorize(work)))._tag === "Failure") return undefined;
    const candidates: Array<{
      threadId: ThreadId;
      messageId: MessageId;
      time: number;
      ordinal: number;
    }> = [];
    for (const row of workers) {
      const threadId = ThreadId.make(row.thread_id);
      const instructions =
        yield* sql<InstructionRow>`SELECT * FROM bot_worker_instructions WHERE work_id = ${work.id} AND thread_id = ${threadId} ORDER BY rowid DESC LIMIT 201`;
      if (instructions.length > 200) return undefined;
      if (row.state === "failed" && row.run_id === null && instructions.length === 0) continue;
      const latestInstruction = instructions[0];
      const invalidated = latestInstruction ? latestInstruction.invalidated : row.invalidated;
      const messageId = MessageId.make(latestInstruction?.message_id ?? row.message_id);
      const records = yield* threads
        .getThreadRecords(threadId, ["runs"], {
          latestRunLimit: 201,
          runStatuses: ["preparing", "queued", "starting", "running", "waiting"],
        })
        .pipe(Effect.result);
      if (records._tag === "Failure") {
        const error = records.failure;
        if (
          invalidated &&
          row.run_id === null &&
          isProjectionError(error) &&
          isProjectionThreadNotFound(error.cause) &&
          error.cause.threadId === threadId &&
          !(yield* threads.hasReceipt(botWorkerIds(CommandId.make(row.command_id)).launchCommand))
        )
          continue;
        return yield* unavailable("Read worker runs")(error);
      }
      const { runs } = records.success;
      const runMessages = new Set(runs.map((run) => run.userMessageId));
      if (
        (!row.invalidated && !runMessages.has(MessageId.make(row.message_id))) ||
        instructions.some(
          (instruction) =>
            !instruction.invalidated && !runMessages.has(MessageId.make(instruction.message_id)),
        )
      )
        return undefined;
      if (
        runs.some((run) =>
          ["preparing", "queued", "starting", "running", "waiting"].includes(run.status),
        )
      )
        return undefined;
      if (invalidated) continue;
      const latest = runs.toSorted((a, b) => b.ordinal - a.ordinal)[0];
      if (!latest || latest.userMessageId !== messageId) return undefined;
      candidates.push({
        threadId,
        messageId,
        time: DateTime.toEpochMillis(latest.requestedAt),
        ordinal: latest.ordinal,
      });
    }
    const candidate = candidates.toSorted(
      (a, b) => b.time - a.time || b.ordinal - a.ordinal || b.threadId.localeCompare(a.threadId),
    )[0];
    if (!candidate) return undefined;
    const found = yield* botThreads.findRun(candidate.threadId, candidate.messageId);
    if (!found || found.state !== "completed" || !found.reply?.trim()) return undefined;
    return {
      proof: {
        threadId: candidate.threadId,
        runId: found.runId,
        revision: key(candidate.threadId, found.runId, found.reply),
      },
      result: found.reply,
    };
  });
  // The caller must hold deps.withAdmission when using the Locked variants.
  const createLocked = Effect.fn("BotWork.createLocked")(function* (input: BotWorkCreateInput) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* deps.requireActive(input.botId);
        if (!input.title.trim() || !input.acceptance.trim())
          return yield* invalid("Title and acceptance criteria are required.");
        const existing = yield* sql<{
          data: string;
        }>`SELECT data FROM bot_work WHERE command_id = ${input.commandId}`;
        if (existing[0])
          return yield* decodeWork(existing[0].data).pipe(
            Effect.mapError(unavailable("Decode work")),
          );
        const value: BotWork = {
          id: BotWorkId.make(`bot-work:${key(input.commandId)}`),
          botId: input.botId,
          projectId: input.projectId,
          title: input.title,
          acceptance: input.acceptance,
          status: "open",
          waitingReason: null,
          source: input.source,
          createdAt: DateTime.formatIso(yield* DateTime.now),
        };
        const data = yield* encodeWork(value).pipe(Effect.mapError(unavailable("Encode work")));
        yield* sql`INSERT INTO bot_work (id, command_id, bot_id, project_id, data) VALUES (${value.id}, ${input.commandId}, ${input.botId}, ${input.projectId}, ${data})`;
        return value;
      }),
    );
  });
  const create = (input: BotWorkCreateInput) => deps.withAdmission(createLocked(input));
  const list = Effect.fn("BotWork.list")(function* (botId: BotId) {
    yield* deps.requireEnabled;
    const rows = yield* sql<{
      data: string;
      queued_workers: number;
    }>`SELECT w.data, (SELECT count(*) FROM bot_action_store a WHERE a.queued_work_id = w.id AND a.completed_at IS NULL) AS queued_workers FROM bot_work w WHERE w.bot_id = ${botId} ORDER BY w.rowid`;
    return yield* Effect.forEach(rows, (r) =>
      decodeWork(r.data).pipe(
        Effect.mapError(unavailable("Decode work")),
        Effect.map((work) => withQueuedWorkers(work, r.queued_workers)),
      ),
    );
  });
  const get = Effect.fn("BotWork.get")(function* (id: BotWorkId) {
    yield* deps.requireEnabled;
    const work = withQueuedWorkers(yield* read(id), yield* queuedWorkers(id));
    const events = yield* sql<{
      data: string;
    }>`SELECT data FROM bot_work_events WHERE work_id = ${id} ORDER BY rowid`;
    const rows =
      yield* sql<CurrentWorkerRow>`SELECT * FROM bot_worker_current WHERE work_id = ${id} ORDER BY worker_rowid`;
    const workers = yield* Effect.forEach(rows, (r) =>
      Effect.gen(function* () {
        const shell = yield* threads
          .getThreadShell(ThreadId.make(r.thread_id))
          .pipe(Effect.mapError(unavailable("Read worker")));
        return {
          threadId: ThreadId.make(r.thread_id),
          messageId: MessageId.make(r.message_id),
          runId: r.run_id ? RunId.make(r.run_id) : null,
          state: r.state,
          result: r.result,
          ...(r.invalidated ? { resultInvalidated: true as const } : {}),
          deliveryError: r.delivery_error,
          pullRequests: shell?.pullRequests ?? [],
        } satisfies BotWorker;
      }),
    );
    const decodedEvents = yield* Effect.forEach(events, (r) =>
      decodeEvent(r.data).pipe(Effect.mapError(unavailable("Decode work event"))),
    );
    const candidate = work.queuedWorkers ? undefined : yield* review(work);
    return { work, ...(candidate ? { review: candidate } : {}), events: decodedEvents, workers };
  });
  const updateImpl = Effect.fn("BotWork.updateImpl")(function* (
    input: BotWorkUpdateInput,
    owner: boolean,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* deps.requireEnabled;
        const work = yield* read(input.workId);
        const prior = yield* sql<{
          command_id: string;
        }>`SELECT command_id FROM bot_work_events WHERE command_id = ${input.commandId}`;
        if (prior[0]) {
          const acceptance =
            yield* sql`SELECT 1 FROM bot_work_acceptances WHERE command_id = ${input.commandId}`;
          if (acceptance.length)
            return yield* new BotError({
              reason: "conflict",
              detail: "Command is already in use.",
            });
          return work;
        }
        if (!owner && (work.status === "done" || work.status === "cancelled"))
          return yield* new BotError({
            reason: "conflict",
            detail: "Only the owner can reopen closed work.",
          });
        if (input.status === "done") {
          if ((yield* queuedWorkers(work.id)) > 0)
            return yield* new BotError({ reason: "conflict", detail: "Work has queued workers." });
          const rows =
            yield* sql`SELECT 1 FROM bot_work_workers WHERE work_id = ${work.id} LIMIT 1`;
          if (!owner || rows.length > 0)
            return yield* new BotError({
              reason: "conflict",
              detail: "Worker work requires owner acceptance.",
            });
        }
        const { accepted: _accepted, ...withoutAcceptance } = work;
        const value: BotWork = {
          ...withoutAcceptance,
          status: input.status,
          waitingReason: input.waitingReason,
        };
        const event: BotWorkEvent = {
          commandId: input.commandId,
          kind: "update",
          text: input.comment,
          createdAt: DateTime.formatIso(yield* DateTime.now),
        };
        const data = yield* encodeWork(value).pipe(Effect.mapError(unavailable("Encode work")));
        const eventData = yield* encodeEvent(event).pipe(
          Effect.mapError(unavailable("Encode work event")),
        );
        yield* sql`UPDATE bot_work SET data = ${data} WHERE id = ${work.id}`;
        yield* sql`INSERT INTO bot_work_events (command_id, work_id, data) VALUES (${input.commandId}, ${work.id}, ${eventData})`;
        if (owner && work.status === "waiting-owner" && input.comment.trim()) {
          const snapshot = yield* encodeWork(work).pipe(
            Effect.mapError(unavailable("Encode work")),
          );
          yield* sql`INSERT INTO bot_work_owner_answers (command_id, work_id, work_snapshot, answer) VALUES (${input.commandId}, ${work.id}, ${snapshot}, ${input.comment})`;
        }
        return value;
      }),
    );
  });
  const updateLocked = (input: BotWorkUpdateInput) => updateImpl(input, false);
  const update = (input: BotWorkUpdateInput, owner: boolean) =>
    deps.withAdmission(updateImpl(input, owner));
  const accept = (input: BotWorkAcceptInput) =>
    deps.withAdmission(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* deps.requireEnabled;
          const request = encodeKey([
            input.workId,
            input.proof.threadId,
            input.proof.runId,
            input.proof.revision,
            input.comment,
          ]);
          const prior = yield* sql<{
            work_id: string;
            request: string;
            result: string;
          }>`SELECT work_id, request, result FROM bot_work_acceptances WHERE command_id = ${input.commandId}`;
          if (prior[0]) {
            if (prior[0].request !== request || prior[0].work_id !== input.workId)
              return yield* new BotError({
                reason: "conflict",
                detail: "Acceptance command is already bound to another request.",
              });
            return yield* decodeWork(prior[0].result).pipe(
              Effect.mapError(unavailable("Decode acceptance")),
            );
          }
          const eventPrior =
            yield* sql`SELECT 1 FROM bot_work_events WHERE command_id = ${input.commandId}`;
          if (eventPrior.length)
            return yield* new BotError({
              reason: "conflict",
              detail: "Acceptance command is already in use.",
            });
          const work = yield* read(input.workId);
          if (work.status === "done" || work.status === "cancelled")
            return yield* new BotError({ reason: "conflict", detail: "Work is closed." });
          if ((yield* queuedWorkers(work.id)) > 0)
            return yield* new BotError({ reason: "conflict", detail: "Work has queued workers." });
          const current = yield* review(work);
          if (
            !current ||
            current.proof.threadId !== input.proof.threadId ||
            current.proof.runId !== input.proof.runId ||
            current.proof.revision !== input.proof.revision
          )
            return yield* new BotError({
              reason: "conflict",
              detail: "Worker result is no longer available for acceptance.",
            });
          const value: BotWork = {
            ...work,
            status: "done",
            waitingReason: null,
            accepted: current.proof,
          };
          const data = yield* encodeWork(value).pipe(Effect.mapError(unavailable("Encode work")));
          const eventData = yield* encodeEvent({
            commandId: input.commandId,
            kind: "update",
            text: input.comment,
            createdAt: DateTime.formatIso(yield* DateTime.now),
          }).pipe(Effect.mapError(unavailable("Encode work event")));
          yield* sql`UPDATE bot_work SET data = ${data} WHERE id = ${work.id}`;
          yield* sql`INSERT INTO bot_work_events (command_id, work_id, data) VALUES (${input.commandId}, ${work.id}, ${eventData})`;
          yield* sql`INSERT INTO bot_work_acceptances (command_id, work_id, request, result) VALUES (${input.commandId}, ${work.id}, ${request}, ${data})`;
          yield* deps.enqueueAcceptedWork(value);
          return value;
        }),
      ),
    );
  const activeWorkers = Effect.fn("BotWork.activeWorkers")(function* (
    botId: BotId,
    projectId?: ProjectId,
  ) {
    yield* deps.requireEnabled;
    const rows = yield* sql<
      WorkerRow & { project_id: string }
    >`SELECT w.*, b.project_id FROM bot_work_workers w JOIN bot_work b ON b.id = w.work_id WHERE b.bot_id = ${botId}`;
    const workers = yield* Effect.forEach(
      rows.filter((r) => projectId === undefined || r.project_id === projectId),
      (r) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(r.thread_id);
          if (r.state === "failed" && r.run_id === null) return [];
          const result = yield* threads.getThreadRecords(threadId, ["runs"]).pipe(Effect.result);
          if (result._tag === "Failure") {
            const error = result.failure;
            if (
              r.state === "pending" &&
              r.run_id === null &&
              !r.invalidated &&
              isProjectionError(error) &&
              isProjectionThreadNotFound(error.cause) &&
              error.cause.threadId === threadId &&
              !(yield* threads.hasReceipt(botWorkerIds(CommandId.make(r.command_id)).launchCommand))
            )
              return [{ workId: BotWorkId.make(r.work_id), threadId, runId: null }];
            if (
              r.invalidated &&
              r.run_id === null &&
              isProjectionError(error) &&
              isProjectionThreadNotFound(error.cause) &&
              !(yield* threads.hasReceipt(botWorkerIds(CommandId.make(r.command_id)).launchCommand))
            )
              return [];
            return yield* unavailable("Read worker runs")(error);
          }
          const records = result.success;
          const instructions =
            yield* sql<InstructionRow>`SELECT * FROM bot_worker_instructions WHERE thread_id = ${threadId}`;
          const active = records.runs.filter((run) =>
            ["preparing", "queued", "starting", "running", "waiting"].includes(run.status),
          );
          const missing = [
            ...(r.invalidated ? [] : [r.message_id]),
            ...instructions
              .filter((instruction) => !instruction.invalidated)
              .map((instruction) => instruction.message_id),
          ].some((messageId) => !records.runs.some((run) => run.userMessageId === messageId));
          if (active.length === 0 && missing)
            return [{ workId: BotWorkId.make(r.work_id), threadId, runId: null }];
          return active.map((run) => ({
            workId: BotWorkId.make(r.work_id),
            threadId,
            runId: run.id,
          }));
        }),
    );
    return workers.flat();
  });
  const slotConflict = Effect.fn("BotWork.slotConflict")(function* (
    botId: BotId,
    threadId?: ThreadId,
  ) {
    const active = yield* activeWorkers(botId);
    const occupied = new Set(active.map((item) => item.threadId));
    if (threadId !== undefined && occupied.has(threadId)) return null;
    const ceiling = deps.workerLimit ? yield* deps.workerLimit(botId) : DEFAULT_BOT_WORKER_LIMIT;
    const bot = yield* deps.requireActive(botId);
    const limit = Math.min(ceiling, bot.policy?.workerLimit ?? ceiling);
    if (!Number.isSafeInteger(limit) || limit < 0)
      return yield* invalid("Worker limit is invalid.");
    if (occupied.size >= limit) return "Bot worker limit reached.";
    if (deps.deviceLimit) {
      const deviceLimit = yield* deps.deviceLimit;
      if (!Number.isSafeInteger(deviceLimit) || deviceLimit < 0)
        return yield* invalid("Device worker limit is invalid.");
      const rows = yield* sql<{ thread_id: string }>`
        SELECT DISTINCT w.thread_id FROM bot_work_workers w
        JOIN bot_work b ON b.id = w.work_id
        WHERE b.bot_id != ${botId} AND NOT (w.state = 'failed' AND w.run_id IS NULL)
          AND (
            EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = w.thread_id AND r.status IN ('preparing', 'queued', 'starting', 'running', 'waiting'))
            OR (w.invalidated = 0 AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = w.thread_id AND json_extract(r.payload_json, '$.userMessageId') = w.message_id))
            OR EXISTS (SELECT 1 FROM bot_worker_instructions i WHERE i.thread_id = w.thread_id AND i.invalidated = 0 AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = w.thread_id AND json_extract(r.payload_json, '$.userMessageId') = i.message_id))
          )`;
      for (const row of rows) occupied.add(ThreadId.make(row.thread_id));
      if (occupied.size >= deviceLimit) return "Device worker limit reached.";
    }
    return null;
  });
  const requireSlot = Effect.fn("BotWork.requireSlot")(function* (
    botId: BotId,
    threadId?: ThreadId,
  ) {
    const conflict = yield* slotConflict(botId, threadId);
    if (conflict) return yield* new BotError({ reason: "conflict", detail: conflict });
  });
  const dispatchImpl = Effect.fn("BotWork.dispatchImpl")(function* (
    input: BotWorkDispatchInput,
    owner: boolean,
    attachments: readonly ChatFileAttachment[] = [],
    automatic = false,
  ) {
    if (owner && input.commandId.startsWith("bot-remote-dispatch:"))
      return yield* invalid("Remote dispatches must be authorized by the receiving Bot.");
    if (!owner && input.modelSelection !== undefined)
      return yield* new BotError({
        reason: "forbidden",
        detail: "Only the owner can select a model.",
      });
    const work = yield* read(input.workId);
    const direct = input.mode === "direct";
    const bot = yield* authorize(work, direct);
    const { threadId, messageId, launchCommand } = botWorkerIds(input.commandId);
    let strategy: ThreadLaunch.ThreadLaunchWorkspaceStrategy = direct
      ? { type: "root" }
      : { type: "worktree", baseRef: input.baseRef ?? "HEAD" };
    const requestData = yield* encodeDispatch(input).pipe(
      Effect.mapError(unavailable("Encode dispatch")),
    );
    const prior =
      yield* sql<WorkerRow>`SELECT * FROM bot_work_workers WHERE command_id = ${input.commandId}`;
    if (prior[0] && (prior[0].work_id !== work.id || prior[0].request !== requestData))
      return yield* new BotError({
        reason: "conflict",
        detail: "Dispatch command is already bound to another request.",
      });
    if (prior[0]?.state === "failed" && prior[0].run_id === null)
      return yield* new BotError({ reason: "conflict", detail: "Worker launch was rejected." });
    if (prior[0]?.run_id) return { threadId, runId: RunId.make(prior[0].run_id) };
    if (prior[0] && (yield* threads.hasReceipt(launchCommand))) {
      const run = yield* botThreads
        .findRun(threadId, messageId)
        .pipe(Effect.orElseSucceed(() => null));
      if (run)
        yield* sql`UPDATE bot_work_workers SET run_id = ${run.runId} WHERE command_id = ${input.commandId}`;
      return { threadId, runId: run?.runId ?? null };
    }
    if (prior[0]?.invalidated)
      return yield* new BotError({
        reason: "forbidden",
        detail: "Worker authorization was revoked.",
      });
    if (work.status === "done" || work.status === "cancelled")
      return yield* new BotError({ reason: "conflict", detail: "Work is closed." });
    if (owner && !prior[0] && (yield* queuedWorkers(work.id)) > 0)
      return yield* new BotError({ reason: "conflict", detail: "Work has queued workers." });
    const expectedMode = prior[0]?.runtime_mode ?? input.expectedRuntimeMode;
    if (expectedMode !== undefined && expectedMode !== bot.runtimeMode)
      return yield* new BotError({
        reason: "conflict",
        detail: "Bot permissions changed. Review the new permissions before dispatching.",
      });
    const selection = prior[0]?.model_selection
      ? yield* Schema.decodeEffect(modelSelectionJson)(prior[0].model_selection).pipe(
          Effect.mapError(unavailable("Decode worker model")),
        )
      : (input.modelSelection ?? (!owner ? bot.policy?.workerModel : null) ?? bot.modelSelection);
    if (!prior[0]) {
      const conflict = yield* slotConflict(work.botId);
      if (conflict) {
        if (automatic) return null;
        return yield* new BotError({ reason: "conflict", detail: conflict });
      }
    }
    if (!direct) {
      if (yield* managedFolders.isScratchProject(work.projectId))
        return yield* invalid("This project does not support isolated worktrees.");
      const resolved = yield* launches
        .resolveClientWorkspaceStrategy({
          projectId: work.projectId,
          workspaceStrategy: strategy,
        })
        .pipe(Effect.mapError(() => invalid("A base ref is required for this worktree.")));
      if (resolved.type === "root") {
        if (input.baseRef !== undefined)
          return yield* invalid("A base ref cannot be used in a non-Git project.");
        const worktreePath = yield* managedFolders
          .folderForBotWorker({ projectId: work.projectId, workId: work.id, threadId })
          .pipe(Effect.mapError(unavailable("Create worker folder")));
        strategy = { type: "existing_worktree", worktreePath };
      } else {
        yield* launches
          .checkWorktreeBase({
            projectId: work.projectId,
            workspaceStrategy: strategy,
            commandId: launchCommand,
          })
          .pipe(Effect.mapError(unavailable("Check worktree")));
      }
    }
    if (!prior[0]) {
      const selectionData = yield* Schema.encodeEffect(modelSelectionJson)(selection).pipe(
        Effect.mapError(unavailable("Encode worker model")),
      );
      const reserve = sql`INSERT INTO bot_work_workers (command_id, work_id, thread_id, message_id, state, request, model_selection, runtime_mode) VALUES (${input.commandId}, ${work.id}, ${threadId}, ${messageId}, 'pending', ${requestData}, ${selectionData}, ${bot.runtimeMode})`;
      yield* deps.withWorkerReservation ? deps.withWorkerReservation(reserve) : reserve;
    }
    yield* launches
      .launch({
        commandId: launchCommand,
        threadId,
        projectId: work.projectId,
        title: work.title,
        titleRenamed: true,
        modelSelection: selection,
        runtimeMode: bot.runtimeMode,
        interactionMode: "default",
        workspaceStrategy: strategy,
        initialMessage: {
          messageId,
          text: `${input.text}\n\nCompletion criteria: ${work.acceptance}`,
          attachments,
        },
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(
        // Only the first attempt proves there was no earlier uncertain acceptance.
        Effect.tapError((error) =>
          error._tag === "ThreadManagementProviderInstanceDisabledError" && !prior[0]
            ? sql`UPDATE bot_work_workers SET state = 'failed', delivery_error = 'Worker launch was rejected.'
                WHERE command_id = ${input.commandId} AND state = 'pending' AND run_id IS NULL RETURNING command_id`.pipe(
                Effect.tap((rows) =>
                  rows.length ? (deps.onLaunchRejected ?? Effect.void) : Effect.void,
                ),
              )
            : Effect.void,
        ),
        Effect.mapError(unavailable("Launch worker")),
      );
    const run = yield* botThreads.findRun(threadId, messageId);
    if (run)
      yield* sql`UPDATE bot_work_workers SET run_id = ${run.runId} WHERE command_id = ${input.commandId}`;
    return { threadId, runId: run?.runId ?? null };
  });
  const dispatchLocked = (
    input: BotWorkDispatchInput,
    attachments?: readonly ChatFileAttachment[],
  ) => dispatchImpl(input, false, attachments).pipe(Effect.map((result) => result!));
  const dispatchAutomaticLocked = (input: BotWorkDispatchInput) =>
    dispatchImpl(input, false, [], true);
  const dispatch = (input: BotWorkDispatchInput) =>
    deps.withAdmission(dispatchImpl(input, true).pipe(Effect.map((result) => result!)));
  const instruct = Effect.fn("BotWork.instruct")(function* (input: BotWorkInstructInput) {
    return yield* deps.withAdmission(
      Effect.gen(function* () {
        const work = yield* read(input.workId);
        const existing = yield* worker(work.id, input.threadId);
        if (existing.state === "failed" && existing.run_id === null)
          return yield* new BotError({ reason: "conflict", detail: "Worker launch was rejected." });
        const request = yield* decodeDispatch(existing.request).pipe(
          Effect.mapError(unavailable("Decode dispatch")),
        );
        yield* authorize(work, request.mode === "direct");
        const messageId = MessageId.make(`bot-worker-instruction:${key(input.commandId)}`);
        const prior =
          yield* sql<InstructionRow>`SELECT * FROM bot_worker_instructions WHERE command_id = ${input.commandId}`;
        if (
          prior[0] &&
          (prior[0].work_id !== work.id ||
            prior[0].thread_id !== input.threadId ||
            prior[0].text !== input.text)
        )
          return yield* new BotError({
            reason: "conflict",
            detail: "Instruction command is already bound to another request.",
          });
        if (prior[0]?.invalidated)
          return yield* new BotError({
            reason: "forbidden",
            detail: "Instruction authorization was revoked.",
          });
        if (
          (work.status === "done" || work.status === "cancelled") &&
          (!prior[0] || !(yield* threads.hasReceipt(input.commandId)))
        )
          return yield* new BotError({ reason: "conflict", detail: "Work is closed." });
        if (!prior[0]) {
          yield* requireSlot(work.botId, input.threadId);
          yield* sql`INSERT INTO bot_worker_instructions (command_id, work_id, thread_id, message_id, text, state) VALUES (${input.commandId}, ${work.id}, ${input.threadId}, ${messageId}, ${input.text}, 'pending')`;
        }
        const result = yield* threads
          .sendToThread({
            projectId: work.projectId,
            threadId: input.threadId,
            commandId: input.commandId,
            messageId,
            text: input.text,
            attachments: [],
            mode: "queue",
            createdBy: "user",
            creationSource: "server",
          })
          .pipe(Effect.mapError(unavailable("Instruct worker")));
        return result.run.id;
      }),
    );
  });
  const stop = Effect.fn("BotWork.stop")(function* (input: BotWorkStopInput) {
    yield* deps.requireEnabled;
    const work = yield* read(input.workId);
    yield* worker(work.id, input.threadId);
    const records = yield* threads
      .getThreadRecords(input.threadId, ["runs"])
      .pipe(Effect.mapError(unavailable("Read worker runs")));
    if (!records.runs.some((run) => run.id === input.runId))
      return yield* invalid("Run does not belong to this worker.");
    yield* threads
      .interruptThread({
        projectId: work.projectId,
        threadId: input.threadId,
        runId: input.runId,
        commandId: input.commandId,
      })
      .pipe(Effect.mapError(unavailable("Stop worker")));
  });
  const reconcileOwnerAnswersLocked = Effect.fn("BotWork.reconcileOwnerAnswersLocked")(
    function* () {
      yield* deps.requireEnabled;
      const roomThreadIds = new Set<ThreadId>();
      const answers = yield* sql<{
        command_id: string;
        work_snapshot: string;
        answer: string;
      }>`SELECT command_id, work_snapshot, answer FROM bot_work_owner_answers WHERE delivered = 0 ORDER BY rowid`;
      for (const answer of answers) {
        const work = yield* decodeWork(answer.work_snapshot).pipe(
          Effect.mapError(unavailable("Decode work")),
        );
        const outcome = yield* deps.withAdmission(
          Effect.gen(function* () {
            if ((yield* Effect.result(deps.requireActive(work.botId)))._tag === "Failure")
              return null;
            if (!deps.deliverOwnerAnswer)
              return { ok: false as const, reason: "Owner answer delivery is unavailable." };
            return yield* deps
              .deliverOwnerAnswer({
                work,
                question: work.waitingReason,
                answer: answer.answer,
                commandId: CommandId.make(`bot-owner-answer:${key(answer.command_id)}`),
              })
              .pipe(
                Effect.orElseSucceed(() => ({
                  ok: false as const,
                  reason: "Owner answer delivery failed.",
                })),
              );
          }),
        );
        if (outcome === null) continue;
        if (outcome.ok) {
          yield* sql`UPDATE bot_work_owner_answers SET delivered = 1, delivery_error = NULL WHERE command_id = ${answer.command_id}`;
          if (outcome.roomThreadId) roomThreadIds.add(outcome.roomThreadId);
        } else
          yield* sql`UPDATE bot_work_owner_answers SET delivery_error = ${outcome.reason} WHERE command_id = ${answer.command_id}`;
      }
      return [...roomThreadIds] as ReadonlyArray<ThreadId>;
    },
  );
  const reconcileOwnerAnswers = () => reconcileLock.withPermit(reconcileOwnerAnswersLocked());
  const reconcile = Effect.fn("BotWork.reconcile")(function* () {
    return yield* reconcileLock.withPermit(
      Effect.gen(function* () {
        const roomThreadIds = yield* reconcileOwnerAnswersLocked();
        const instructions =
          yield* sql<InstructionRow>`SELECT * FROM bot_worker_instructions WHERE state = 'pending' AND invalidated = 0 ORDER BY rowid`;
        for (const instruction of instructions) {
          const records = yield* threads
            .getThreadRecords(ThreadId.make(instruction.thread_id), ["runs"])
            .pipe(Effect.result);
          if (
            records._tag === "Failure" ||
            records.success.runs.some((run) => run.userMessageId === instruction.message_id)
          )
            continue;
          yield* instruct({
            commandId: CommandId.make(instruction.command_id),
            workId: BotWorkId.make(instruction.work_id),
            threadId: ThreadId.make(instruction.thread_id),
            text: instruction.text,
          }).pipe(Effect.result);
        }
        yield* sql`UPDATE bot_work_workers SET delivery_error = 'Worker run was stopped or cancelled.' WHERE state = 'stopped' AND delivery_error IS NULL`;
        const rows =
          yield* sql<WorkerRow>`SELECT * FROM bot_work_workers WHERE (state = 'pending' AND invalidated = 0) OR (state = 'completed' AND delivered = 0 AND invalidated = 0 AND result IS NOT NULL)`;
        for (const row of rows) {
          const work = yield* read(BotWorkId.make(row.work_id));
          let found =
            row.state === "pending"
              ? yield* botThreads
                  .findRun(ThreadId.make(row.thread_id), MessageId.make(row.message_id))
                  .pipe(Effect.orElseSucceed(() => null))
              : null;
          if (row.state === "pending" && found === null) {
            // Only the inbox can revalidate the original device and grant before relaunch.
            if (row.command_id.startsWith("bot-remote-dispatch:")) continue;
            const request = yield* decodeDispatch(row.request).pipe(
              Effect.mapError(unavailable("Decode dispatch")),
            );
            const retried = yield* dispatch(request).pipe(Effect.result);
            if (retried._tag === "Failure") {
              yield* sql`UPDATE bot_work_workers SET delivery_error = 'Worker dispatch could not be resumed.' WHERE command_id = ${row.command_id} AND state = 'pending'`;
              continue;
            }
            found = yield* botThreads
              .findRun(ThreadId.make(row.thread_id), MessageId.make(row.message_id))
              .pipe(Effect.orElseSucceed(() => null));
          }
          if (found && found.state !== "pending") {
            const event: BotWorkEvent = {
              commandId: CommandId.make(`bot-worker-result:${key(row.command_id)}`),
              kind: "result",
              text: found.reply ?? "",
              createdAt: DateTime.formatIso(yield* DateTime.now),
            };
            const eventData = yield* encodeEvent(event).pipe(
              Effect.mapError(unavailable("Encode work event")),
            );
            yield* sql.withTransaction(
              Effect.gen(function* () {
                const failure =
                  found.state === "failed"
                    ? "Worker run failed."
                    : found.state === "stopped"
                      ? "Worker run was stopped or cancelled."
                      : found.reply === null
                        ? "Worker completed without a final result."
                        : null;
                yield* sql`UPDATE bot_work_workers SET state = ${found.state}, run_id = ${found.runId}, result = ${found.reply}, delivery_error = ${failure} WHERE command_id = ${row.command_id} AND state = 'pending'`;
                if (found.state === "completed")
                  yield* sql`INSERT OR IGNORE INTO bot_work_events (command_id, work_id, data) VALUES (${event.commandId}, ${work.id}, ${eventData})`;
              }),
            );
            row.state = found.state;
            row.run_id = found.runId;
            row.result = found.reply;
            row.delivery_error =
              found.state === "failed"
                ? "Worker run failed."
                : found.state === "stopped"
                  ? "Worker run was stopped or cancelled."
                  : found.reply === null
                    ? "Worker completed without a final result."
                    : null;
          } else if (found) {
            yield* sql`UPDATE bot_work_workers SET run_id = ${found.runId} WHERE command_id = ${row.command_id}`;
          }
          if (row.state !== "completed" || row.delivered || row.invalidated || !row.run_id)
            continue;
          if (row.result === null) {
            yield* sql`UPDATE bot_work_workers SET delivery_error = 'Worker completed without a final result.' WHERE command_id = ${row.command_id}`;
            continue;
          }
          if (work.source === null) {
            yield* sql`UPDATE bot_work_workers SET delivered = 1, delivery_error = NULL WHERE command_id = ${row.command_id}`;
            continue;
          }
          const source = work.source;
          const runId = RunId.make(row.run_id);
          const result = row.result;
          const outcome = yield* deliverWorkerResult({
            work,
            row,
            commandId: row.command_id,
            instruction: false,
            source,
            runId,
            result,
          });
          if (outcome === null) continue;
          if (outcome.ok)
            yield* sql`UPDATE bot_work_workers SET delivered = 1, delivery_error = NULL WHERE command_id = ${row.command_id}`;
          else
            yield* sql`UPDATE bot_work_workers SET delivery_error = ${outcome.reason} WHERE command_id = ${row.command_id}`;
        }
        const followups =
          yield* sql<InstructionRow>`SELECT * FROM bot_worker_instructions WHERE invalidated = 0 AND (state = 'pending' OR (state = 'completed' AND delivered = 0 AND result IS NOT NULL)) ORDER BY rowid`;
        const blocked = new Set<string>();
        const deliveryBlocked = new Set<string>();
        for (const instruction of followups) {
          if (blocked.has(instruction.thread_id)) continue;
          const work = yield* read(BotWorkId.make(instruction.work_id));
          const initial = yield* worker(work.id, ThreadId.make(instruction.thread_id));
          if (instruction.state === "pending") {
            const found = yield* botThreads
              .findRun(ThreadId.make(instruction.thread_id), MessageId.make(instruction.message_id))
              .pipe(Effect.orElseSucceed(() => null));
            if (!found || found.state === "pending") {
              if (found)
                yield* sql`UPDATE bot_worker_instructions SET run_id = ${found.runId} WHERE command_id = ${instruction.command_id}`;
              blocked.add(instruction.thread_id);
              continue;
            }
            const failure =
              found.state === "failed"
                ? "Worker run failed."
                : found.state === "stopped"
                  ? "Worker run was stopped or cancelled."
                  : found.reply === null
                    ? "Worker completed without a final result."
                    : null;
            const event = yield* encodeEvent({
              commandId: CommandId.make(
                `bot-worker-instruction-result:${key(instruction.command_id)}`,
              ),
              kind: "result",
              text: found.reply ?? "",
              createdAt: DateTime.formatIso(yield* DateTime.now),
            }).pipe(Effect.mapError(unavailable("Encode work event")));
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`UPDATE bot_worker_instructions SET state = ${found.state}, run_id = ${found.runId}, result = ${found.reply}, delivery_error = ${failure} WHERE command_id = ${instruction.command_id} AND state = 'pending'`;
                if (found.state === "completed")
                  yield* sql`INSERT OR IGNORE INTO bot_work_events (command_id, work_id, data) VALUES (${`bot-worker-instruction-result:${key(instruction.command_id)}`}, ${work.id}, ${event})`;
              }),
            );
            instruction.state = found.state;
            instruction.run_id = found.runId;
            instruction.result = found.reply;
          }
          if (
            instruction.state !== "completed" ||
            instruction.delivered ||
            instruction.invalidated ||
            !instruction.run_id
          )
            continue;
          if (instruction.result === null) {
            yield* sql`UPDATE bot_worker_instructions SET delivery_error = 'Worker completed without a final result.' WHERE command_id = ${instruction.command_id}`;
            continue;
          }
          if (
            deliveryBlocked.has(instruction.thread_id) ||
            (initial.state === "pending" && !initial.invalidated) ||
            (initial.state === "completed" &&
              initial.result !== null &&
              !initial.delivered &&
              !initial.invalidated &&
              work.source !== null)
          ) {
            deliveryBlocked.add(instruction.thread_id);
            continue;
          }
          if (work.source === null) {
            yield* sql`UPDATE bot_worker_instructions SET delivered = 1, delivery_error = NULL WHERE command_id = ${instruction.command_id}`;
            continue;
          }
          const source = work.source;
          const result = instruction.result;
          const runId = RunId.make(instruction.run_id);
          const outcome = yield* deliverWorkerResult({
            work,
            row: initial,
            commandId: instruction.command_id,
            instruction: true,
            source,
            runId,
            result,
          });
          if (outcome?.ok)
            yield* sql`UPDATE bot_worker_instructions SET delivered = 1, delivery_error = NULL WHERE command_id = ${instruction.command_id}`;
          else {
            if (outcome)
              yield* sql`UPDATE bot_worker_instructions SET delivery_error = ${outcome.reason} WHERE command_id = ${instruction.command_id}`;
            deliveryBlocked.add(instruction.thread_id);
          }
        }
        return roomThreadIds;
      }),
    );
  });
  return {
    create,
    createLocked,
    list,
    get,
    update,
    accept,
    updateLocked,
    dispatch,
    dispatchLocked,
    dispatchAutomaticLocked,
    instruct,
    stop,
    activeWorkers,
    reconcileOwnerAnswers,
    reconcile,
  };
});
