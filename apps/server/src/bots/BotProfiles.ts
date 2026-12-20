import {
  BotError,
  BotPolicy,
  BotProfile,
  ModelSelection,
  ThreadId,
  CommandId,
  type BotChat,
  type BotChatInput,
  type BotCreateInput,
  type BotHomeReadInput,
  type BotHomeSaveInput,
  type BotId,
  type BotPolicyInput,
  type BotSetGrantInput,
  type BotUpdateInput,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../config.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { makeBotHome, type BotHomeError } from "./BotHome.ts";
import * as BotMemory from "./BotMemory.ts";
import type { BotThreadOwnershipShape } from "./BotThreadOwnership.ts";
import { makeBotThreads } from "./BotThreads.ts";
import { recordTidyHomeEdit } from "./BotTidyChanges.ts";

const fail = (reason: BotError["reason"], detail: string) => new BotError({ reason, detail });
const isBotError = Schema.is(BotError);
const unavailable = fail("unavailable", "Bot storage is unavailable.");
const missing = fail("not-found", "Bot not found.");
const changedHome = fail(
  "conflict",
  "This Home file changed on disk. Read the latest version before saving.",
);
const mapHomeError = (error: BotHomeError) =>
  error.reason === "conflict"
    ? changedHome
    : fail(error.reason === "invalid" ? "invalid" : "unavailable", error.message);

const botHomeProjectPrefix = "bot-home:";

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const native = yield* makeBotThreads;
  const home = yield* makeBotHome(path.join(config.stateDir, "bots"));
  const semaphore = yield* Semaphore.make(1);
  const withAdmission = semaphore.withPermit;
  const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError(() => unavailable));
  const stableKey = (namespace: string, ...components: ReadonlyArray<string>) =>
    digest.digest(Digest.sha256, new TextEncoder().encode(JSON.stringify(components))).pipe(
      Effect.map((bytes) => `${namespace}-${Hex.encode(bytes)}`),
      Effect.mapError(() => unavailable),
    );
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const readEnabled = settings.getSettings.pipe(
    Effect.map((value) => value.botsEnabled),
    Effect.mapError(() => fail("unavailable", "Bot settings are unavailable.")),
  );
  const requireEnabled = readEnabled.pipe(
    Effect.flatMap((enabled) =>
      enabled
        ? Effect.void
        : Effect.fail(fail("disabled", "Enable Bots in General settings first.")),
    ),
  );
  const decodeProfile = Schema.decodeUnknownEffect(BotProfile);
  const policyJson = Schema.fromJsonString(BotPolicy);
  const decodePolicy = Schema.decodeEffect(policyJson);
  const encodePolicy = Schema.encodeEffect(policyJson);
  const modelSelectionJson = Schema.fromJsonString(ModelSelection);
  const decodeModelSelection = Schema.decodeEffect(modelSelectionJson);
  const encodeModelSelection = Schema.encodeEffect(modelSelectionJson);
  interface ProfileRow {
    readonly id: BotId;
    readonly handle: string;
    readonly display_name: string;
    readonly avatar: string;
    readonly purpose: string;
    readonly model_selection_json: string;
    readonly runtime_mode: string;
    readonly paused: number;
    readonly home_thread_id: string | null;
    readonly created_at: string;
    readonly archived_at: string | null;
    readonly policy_json: string | null;
    readonly policy_revision: number;
  }
  const decode = (row: ProfileRow) =>
    database(
      Effect.all([
        decodeModelSelection(row.model_selection_json),
        row.policy_json == null ? Effect.undefined : decodePolicy(row.policy_json),
      ]).pipe(
        Effect.flatMap(([modelSelection, policy]) =>
          decodeProfile({
            id: row.id,
            handle: row.handle,
            displayName: row.display_name,
            avatar: row.avatar,
            purpose: row.purpose,
            modelSelection,
            runtimeMode: row.runtime_mode,
            paused: row.paused !== 0,
            ...(policy === undefined ? {} : { policy, policyRevision: row.policy_revision }),
            homeThreadId: row.home_thread_id,
            createdAt: row.created_at,
            ...(row.archived_at === null ? {} : { archivedAt: row.archived_at }),
          }),
        ),
      ),
    );
  const getBot = Effect.fn("BotProfiles.getBot")(function* (botId: BotId) {
    const [row] = yield* database(
      sql<ProfileRow>`SELECT * FROM bot_profiles WHERE id = ${botId} AND deleted_at IS NULL`,
    );
    return row === undefined ? null : yield* decode(row);
  });
  const requireBot = (botId: BotId) =>
    getBot(botId).pipe(
      Effect.filterOrFail(
        (bot) => bot !== null,
        () => missing,
      ),
    );
  const requireActive = (botId: BotId) =>
    requireEnabled.pipe(
      Effect.andThen(requireBot(botId)),
      Effect.filterOrFail(
        (bot) => !bot.paused && bot.archivedAt === undefined,
        (bot) => fail("paused", `@${bot.handle} is paused.`),
      ),
    );
  const list = requireEnabled.pipe(
    Effect.andThen(
      database(sql<ProfileRow>`
      SELECT * FROM bot_profiles WHERE deleted_at IS NULL AND archived_at IS NULL ORDER BY created_at, id
    `),
    ),
    Effect.flatMap((rows) => Effect.forEach(rows, decode)),
  );
  const archived = requireEnabled.pipe(
    Effect.andThen(
      database(sql<ProfileRow>`
        SELECT * FROM bot_profiles WHERE deleted_at IS NULL AND archived_at IS NOT NULL ORDER BY created_at, id
      `),
    ),
    Effect.flatMap((rows) => Effect.forEach(rows, decode)),
  );
  const archiveLocked = Effect.fn("BotProfiles.archiveLocked")(function* (
    botId: BotId,
    archived: boolean,
  ) {
    yield* requireEnabled;
    const bot = yield* requireBot(botId);
    if ((bot.archivedAt !== undefined) === archived) return bot;
    const archivedAt = archived ? (bot.archivedAt ?? (yield* now)) : null;
    const [row] = yield* database(sql<ProfileRow>`
      UPDATE bot_profiles SET archived_at = ${archivedAt}, paused = 1,
        archive_revision = archive_revision + ${archived && bot.archivedAt === undefined ? 1 : 0}
      WHERE id = ${botId} AND deleted_at IS NULL RETURNING *
    `);
    if (row === undefined) return yield* missing;
    if (archived) {
      yield* database(sql`
        UPDATE scheduled_tasks SET enabled = 0, next_run_at = NULL, updated_at = ${archivedAt}
        WHERE task_id IN (SELECT task_id FROM bot_schedule_bindings WHERE bot_id = ${botId})
      `);
      yield* database(sql`
        UPDATE bot_schedule_results SET state = 'delivered', error = NULL
        WHERE bot_id = ${botId} AND state = 'pending' AND EXISTS (
          SELECT 1 FROM orchestration_command_receipts r
          WHERE r.command_id = 'bot-schedule-result:' || bot_schedule_results.message_id
            AND r.aggregate_kind = 'thread' AND r.aggregate_id = bot_schedule_results.destination_thread_id
            AND r.command_type = 'message.dispatch' AND r.status = 'accepted'
        )
      `);
      yield* database(sql`
        UPDATE bot_schedule_results SET state = 'failed', error = 'Bot was archived before delivery.'
        WHERE bot_id = ${botId} AND state = 'pending'
      `);
      yield* database(sql`
        UPDATE scheduled_task_webhook_pending SET state = 'completed'
        WHERE state = 'running' AND EXISTS (
          SELECT 1 FROM bot_schedule_bindings b
          JOIN orchestration_command_receipts r
            ON r.command_id = 'scheduled-task:' || scheduled_task_webhook_pending.task_id || ':webhook:' || scheduled_task_webhook_pending.delivery_id
          WHERE b.task_id = scheduled_task_webhook_pending.task_id AND b.bot_id = ${botId}
            AND r.aggregate_kind = 'thread'
            AND r.aggregate_id = scheduled_task_webhook_pending.bot_source_thread_id
            AND r.command_type = 'message.dispatch' AND r.status = 'accepted'
        )
      `);
      yield* database(sql`
        UPDATE scheduled_task_webhook_pending SET state = 'failed'
        WHERE state IN ('pending', 'dispatching', 'running') AND task_id IN (
          SELECT task_id FROM bot_schedule_bindings WHERE bot_id = ${botId}
        )
      `);
    }
    return yield* decode(row);
  });
  const getChats = (botId: BotId) =>
    database(sql<BotChat>`
      SELECT thread_id AS "threadId", kind, created_at AS "createdAt"
      FROM bot_chats WHERE bot_id = ${botId} ORDER BY created_at DESC, thread_id
    `);
  const getGrants = (botId: BotId) =>
    database(sql<{ readonly projectId: ProjectId; readonly mode: "worktree" | "direct" }>`
      SELECT project_id AS "projectId", mode
      FROM bot_project_grants WHERE bot_id = ${botId} ORDER BY project_id
    `);
  const getGrant = (botId: BotId, projectId: ProjectId) =>
    database(sql<{ readonly mode: "worktree" | "direct" }>`
      SELECT mode FROM bot_project_grants WHERE bot_id = ${botId} AND project_id = ${projectId}
    `).pipe(Effect.map(([row]) => row?.mode ?? null));
  const detail = Effect.fn("BotProfiles.detail")(function* (botId: BotId) {
    yield* requireEnabled;
    const bot = yield* requireBot(botId);
    const chats = yield* getChats(botId);
    const grants = yield* getGrants(botId);
    const homeProjectId = yield* native.homeProjectId(bot.id);
    return { bot, homeProjectId, chats, grants };
  });

  const createLocked = Effect.fn("BotProfiles.createLocked")(function* (
    input: BotCreateInput,
    options?: { readonly beforeInsert: Effect.Effect<void, BotError> },
  ) {
    yield* requireEnabled;
    const [prior] = yield* database(sql<ProfileRow & { readonly deleted_at: string | null }>`
        SELECT * FROM bot_profiles WHERE command_id = ${input.commandId}
      `);
    if (prior !== undefined) {
      if (options !== undefined || prior.deleted_at !== null || prior.handle !== input.handle) {
        return yield* fail("conflict", "This command has already been used.");
      }
      return yield* decode(prior);
    }
    const [collision] = yield* database(sql<{ readonly id: string }>`
        SELECT id FROM bot_profiles WHERE handle = ${input.handle}
      `);
    if (collision !== undefined)
      return yield* fail("conflict", "This handle has already been used.");
    // A failed draft insert can leave its Home behind; a changed purpose needs a fresh Home.
    const id =
      options === undefined
        ? yield* stableKey("bot", input.commandId)
        : yield* stableKey("bot", input.commandId, input.purpose);
    yield* home.ensure(id, input.purpose).pipe(Effect.mapError(mapHomeError));
    const createdAt = yield* now;
    const modelSelection = yield* database(encodeModelSelection(input.modelSelection));
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (options !== undefined) yield* options.beforeInsert;
          const [inserted] = yield* database(sql<ProfileRow>`
        INSERT INTO bot_profiles (
          id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at
        ) VALUES (
          ${id}, ${input.commandId}, ${input.handle}, ${input.displayName}, ${input.avatar},
          ${input.purpose}, ${modelSelection}, ${input.runtimeMode}, ${createdAt}
        ) RETURNING *
      `);
          return inserted === undefined ? yield* unavailable : yield* decode(inserted);
        }),
      )
      .pipe(Effect.mapError((error) => (isBotError(error) ? error : unavailable)));
  });
  const create = (input: BotCreateInput) => withAdmission(createLocked(input));
  const updateLocked = Effect.fn("BotProfiles.update")(function* (input: BotUpdateInput) {
    yield* requireEnabled;
    const bot = yield* requireBot(input.botId);
    if (bot.archivedAt !== undefined && input.paused === false) {
      return yield* fail("paused", "Restore this Bot before resuming it.");
    }
    const modelSelection = yield* database(
      encodeModelSelection(input.modelSelection ?? bot.modelSelection),
    );
    const [row] = yield* database(sql<ProfileRow>`
        UPDATE bot_profiles SET
          display_name = ${input.displayName ?? bot.displayName},
          avatar = ${input.avatar ?? bot.avatar},
          purpose = ${input.purpose ?? bot.purpose},
          model_selection_json = ${modelSelection},
          runtime_mode = ${input.runtimeMode ?? bot.runtimeMode},
          paused = ${(input.paused ?? bot.paused) ? 1 : 0}
        WHERE id = ${input.botId} AND deleted_at IS NULL
        RETURNING *
      `);
    return row === undefined ? yield* missing : yield* decode(row);
  });
  const setPolicy = Effect.fn("BotProfiles.setPolicy")(function* (input: BotPolicyInput) {
    return yield* withAdmission(
      Effect.gen(function* () {
        yield* requireEnabled;
        const policy = yield* database(encodePolicy(input.policy));
        const [row] = yield* database(sql<ProfileRow>`
          UPDATE bot_profiles SET policy_json = ${policy}, policy_revision = policy_revision + 1
          WHERE id = ${input.botId} AND deleted_at IS NULL AND archived_at IS NULL
            AND policy_revision = ${input.expectedRevision}
          RETURNING *
        `);
        if (row === undefined)
          return yield* fail("conflict", "Bot settings have changed. Reload before saving.");
        return yield* decode(row);
      }),
    );
  });
  const setGrant = Effect.fn("BotProfiles.setGrant")(function* (input: BotSetGrantInput) {
    yield* withAdmission(
      Effect.gen(function* () {
        yield* requireEnabled;
        yield* requireBot(input.botId);
        if (input.mode === null) {
          yield* database(sql`
          DELETE FROM bot_project_grants WHERE bot_id = ${input.botId} AND project_id = ${input.projectId}
        `);
          return;
        }
        const project = yield* database(projects.getById(input.projectId));
        if (Option.isNone(project) || input.projectId.startsWith(botHomeProjectPrefix)) {
          return yield* fail("not-found", "No eligible project was found.");
        }
        yield* database(sql`
        INSERT INTO bot_project_grants (bot_id, project_id, mode)
        VALUES (${input.botId}, ${input.projectId}, ${input.mode})
        ON CONFLICT (bot_id, project_id) DO UPDATE SET mode = excluded.mode
      `);
      }),
    );
  });
  const softDeleteLocked = Effect.fn("BotProfiles.softDelete")(function* (botId: BotId) {
    yield* requireEnabled;
    const deletedAt = yield* now;
    yield* database(sql`
      UPDATE bot_profiles SET deleted_at = ${deletedAt}, paused = 1
      WHERE id = ${botId} AND deleted_at IS NULL
    `);
  });
  const prepare = Effect.fn("BotProfiles.prepare")(function* (bot: BotProfile) {
    const cwd = yield* home.ensure(bot.id, bot.purpose).pipe(Effect.mapError(mapHomeError));
    return yield* native.ensureHomeProject(bot, cwd);
  });
  const getChatOwner = (threadId: ThreadId) =>
    database(sql<{ readonly bot_id: BotId }>`
      SELECT bot_id FROM bot_chats WHERE thread_id = ${threadId}
    `).pipe(Effect.map(([row]) => row?.bot_id ?? null));
  const openChatLocked = Effect.fn("BotProfiles.openChat")(function* (input: BotChatInput) {
    const bot = yield* requireActive(input.botId);
    const commandId = yield* stableKey("bot-chat", bot.id, input.commandId);
    const [existing] = yield* database(sql<BotChat>`
      SELECT thread_id AS "threadId", kind, created_at AS "createdAt"
      FROM bot_chats
      WHERE bot_id = ${bot.id} AND ${
        input.target === "home" && bot.homeThreadId !== null
          ? sql`thread_id = ${bot.homeThreadId}`
          : sql`command_id = ${commandId}`
      }
    `);
    if (existing !== undefined) return existing;
    const projectId = yield* prepare(bot);
    const threadId = ThreadId.make(commandId);
    const kind = input.target === "new-chat" ? "chat" : "home";
    const createdAt = yield* now;
    yield* native.openChat({
      bot,
      projectId,
      threadId,
      commandId: CommandId.make(commandId),
      title: `${bot.displayName} · ${kind === "home" ? "Home" : "Chat"}`,
    });
    yield* database(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
        INSERT INTO bot_chats (thread_id, command_id, bot_id, kind, created_at)
        VALUES (${threadId}, ${commandId}, ${bot.id}, ${kind}, ${createdAt})
      `;
          if (kind === "home") {
            yield* sql`UPDATE bot_profiles SET home_thread_id = ${threadId} WHERE id = ${bot.id}`;
          }
        }),
      ),
    );
    return { threadId, kind, createdAt } satisfies BotChat;
  });
  const openChat = (input: BotChatInput) => withAdmission(openChatLocked(input));
  const readHome = Effect.fn("BotProfiles.readHome")(function* (input: BotHomeReadInput) {
    yield* requireEnabled;
    yield* requireBot(input.botId);
    if (input.scope !== undefined) {
      if (input.file !== "MEMORY.md")
        return yield* fail("invalid", "Scoped memory is only available for MEMORY.md.");
      return yield* BotMemory.readScopedMemory(input.botId, input.scope).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
    }
    return yield* home.read(input.botId, input.file).pipe(Effect.mapError(mapHomeError));
  });
  const saveHome = Effect.fn("BotProfiles.saveHome")(function* (input: BotHomeSaveInput) {
    return yield* withAdmission(
      Effect.gen(function* () {
        yield* requireEnabled;
        yield* requireBot(input.botId);
        if (input.scope !== undefined) {
          if (input.file !== "MEMORY.md")
            return yield* fail("invalid", "Scoped memory is only available for MEMORY.md.");
          return yield* BotMemory.saveScopedMemory(
            input.botId,
            input.scope,
            input.content,
            input.revision,
          ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
        }
        if (input.file === "MEMORY.md") {
          const current = yield* home
            .read(input.botId, input.file)
            .pipe(Effect.mapError(mapHomeError));
          if (current.revision !== input.revision) return yield* changedHome;
          // Record the edit before replacing the file: a crash may block undo, never erase a later edit.
          if (current.content !== input.content) {
            yield* database(
              recordTidyHomeEdit(input.botId, current.content, input.content).pipe(
                Effect.provideService(SqlClient.SqlClient, sql),
              ),
            );
          }
        }
        return yield* home
          .save(input.botId, input.file, input.content, input.revision)
          .pipe(Effect.mapError(mapHomeError));
      }),
    );
  });
  const saveMemoryLocked = Effect.fn("BotProfiles.saveMemoryLocked")(function* (
    botId: BotId,
    content: string,
    revision: string,
  ) {
    return yield* home
      .save(botId, "MEMORY.md", content, revision)
      .pipe(Effect.mapError(mapHomeError));
  });
  const rememberLocked = Effect.fn("BotProfiles.rememberLocked")(function* (
    botId: BotId,
    text: string,
    revision: string,
    commandId: CommandId,
  ) {
    yield* requireEnabled;
    yield* requireBot(botId);
    yield* home.remember(botId, text, revision, commandId).pipe(Effect.mapError(mapHomeError));
  });
  const hasRemembered = Effect.fn("BotProfiles.hasRemembered")(function* (
    botId: BotId,
    text: string,
    revision: string,
    commandId: CommandId,
  ) {
    return yield* home
      .hasRemembered(botId, text, revision, commandId)
      .pipe(Effect.mapError(mapHomeError));
  });
  const getLiveChat = Effect.fn("BotProfiles.getLiveChat")(function* (
    botId: BotId,
    threadId: ThreadId,
  ) {
    if ((yield* getChatOwner(threadId)) !== botId) {
      return yield* fail("forbidden", "The target chat does not belong to this Bot.");
    }
    const shell = yield* database(threads.getThreadShell(threadId));
    if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) {
      return yield* fail("not-found", "The target chat is no longer available.");
    }
    return { threadId, projectId: shell.projectId };
  });
  const lookup = Effect.fn("BotProfiles.lookupThread")(function* (
    threadId: ThreadId | null,
    projectId?: ProjectId,
  ) {
    if (threadId?.startsWith("bot-im:")) return { kind: "home-project" as const, botId: null };
    if (threadId !== null) {
      const [binding] = yield* database(sql<{
        readonly kind: "chat" | "room" | "worker";
        readonly botId: BotId;
      }>`
        SELECT 'chat' AS kind, bot_id AS "botId" FROM bot_chats WHERE thread_id = ${threadId}
        UNION ALL SELECT 'room', bot_id FROM bot_room_members WHERE thread_id = ${threadId}
        UNION ALL SELECT 'worker', w.bot_id FROM bot_work_workers r
          JOIN bot_work w ON w.id = r.work_id WHERE r.thread_id = ${threadId}
        LIMIT 1
      `);
      if (binding !== undefined) return binding;
    }
    const effectiveProject =
      projectId ??
      (threadId === null
        ? undefined
        : (yield* database(threads.getThreadShell(threadId)))?.projectId);
    return effectiveProject?.startsWith(botHomeProjectPrefix)
      ? { kind: "home-project" as const, botId: null }
      : null;
  });
  const ownership = {
    lookup,
    admitOwnerMessage: Effect.fn("BotProfiles.admitOwnerMessage")(function* <A, E, R>(
      threadId: ThreadId,
      effect: Effect.Effect<A, E, R>,
      accepted?: (result: A) => Effect.Effect<void>,
    ) {
      const binding = yield* lookup(threadId);
      if (binding === null) return yield* effect;
      if (binding.kind !== "chat")
        return yield* fail("forbidden", "Use the Bot room or item to send another message.");
      return yield* withAdmission(
        requireActive(binding.botId).pipe(
          Effect.andThen(accepted === undefined ? effect : Effect.tap(effect, accepted)),
        ),
      );
    }),
  } satisfies BotThreadOwnershipShape;

  return {
    withAdmission,
    readEnabled,
    requireEnabled,
    requireActive,
    getBot,
    getGrant,
    detail,
    list,
    archived,
    archiveLocked,
    create,
    createLocked,
    updateLocked,
    setPolicy,
    setGrant,
    prepare,
    openChat,
    openChatLocked,
    softDeleteLocked,
    readHome,
    saveHome,
    saveMemoryLocked,
    rememberLocked,
    hasRemembered,
    getChatOwner,
    getLiveChat,
    ownership,
  };
});

export class BotProfiles extends Context.Service<BotProfiles, Effect.Success<typeof make>>()(
  "work-hub/bots/BotProfiles",
) {}

export const layer = Layer.effect(BotProfiles, make);
