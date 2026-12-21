// oxlint-disable effecttsgo/node-builtin-import -- revisions match the filesystem Home content hash.
import * as NodeCrypto from "node:crypto";
import { BotError, type BotHomeFile, type BotId, type BotMemoryScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const revisionOf = (content: string) =>
  NodeCrypto.createHash("sha256").update(content, "utf8").digest("hex");
const unavailable = () =>
  new BotError({ reason: "unavailable", detail: "Bot memory storage is unavailable." });
const forbidden = () =>
  new BotError({ reason: "forbidden", detail: "This Bot cannot access the requested memory." });
const conflict = () =>
  new BotError({
    reason: "conflict",
    detail: "This memory changed. Read the latest version before saving.",
  });
const isBotError = Schema.is(BotError);
const key = (botId: BotId, scope: BotMemoryScope) => ({
  scope: scope.type,
  bot: scope.type === "personal" ? "" : botId,
  project: scope.type === "personal" ? "" : scope.projectId,
});
type Row = {
  content: string | null;
  revision: string | null;
  previous_content: string | null;
  previous_revision: string | null;
};
const toFile = (row: Row): BotHomeFile =>
  row.content === null || row.revision === null
    ? { content: "", revision: revisionOf("") }
    : {
        content: row.content,
        revision: row.revision,
        ...(row.previous_content !== null && row.previous_revision !== null
          ? { previous: { content: row.previous_content, revision: row.previous_revision } }
          : {}),
      };

export const readScopedMemory = Effect.fn("BotMemory.readScopedMemory")(function* (
  botId: BotId,
  scope: BotMemoryScope,
) {
  const sql = yield* SqlClient.SqlClient;
  if (scope.type === "project" && scope.projectId.startsWith("bot-home:"))
    return yield* forbidden();
  const k = key(botId, scope);
  const [row] =
    yield* sql<Row>`SELECT m.content, m.revision, m.previous_content, m.previous_revision
      FROM bot_profiles b LEFT JOIN bot_scoped_memory m
        ON m.scope = ${k.scope} AND m.bot_id = ${k.bot} AND m.project_id = ${k.project}
      WHERE b.id = ${botId} AND b.deleted_at IS NULL AND (
        ${scope.type} = 'personal' OR EXISTS (
          SELECT 1 FROM bot_project_grants g JOIN projection_projects p ON p.project_id = g.project_id
          WHERE g.bot_id = b.id AND g.project_id = ${k.project} AND p.deleted_at IS NULL
        )
      )`.pipe(Effect.mapError(unavailable));
  if (row === undefined) return yield* forbidden();
  if (
    (row.content === null) !== (row.revision === null) ||
    (row.previous_content === null) !== (row.previous_revision === null) ||
    (row.content !== null && row.revision !== revisionOf(row.content)) ||
    (row.previous_content !== null && row.previous_revision !== revisionOf(row.previous_content))
  )
    return yield* unavailable();
  return toFile(row);
});

export const saveScopedMemory = Effect.fn("BotMemory.saveScopedMemory")(function* (
  botId: BotId,
  scope: BotMemoryScope,
  content: string,
  revision: string,
) {
  const sql = yield* SqlClient.SqlClient;
  if (
    Buffer.byteLength(content, "utf8") > 1024 * 1024 ||
    Buffer.from(content, "utf8").toString("utf8") !== content
  )
    return yield* new BotError({ reason: "invalid", detail: "Invalid memory content." });
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const previous = yield* readScopedMemory(botId, scope);
        if (previous.revision !== revision) return yield* conflict();
        if (previous.content === content) return previous;
        const k = key(botId, scope);
        const next = revisionOf(content);
        yield* sql`INSERT INTO bot_scoped_memory (scope, bot_id, project_id, content, revision, previous_content, previous_revision)
      VALUES (${k.scope}, ${k.bot}, ${k.project}, ${content}, ${next}, ${previous.content}, ${previous.revision})
      ON CONFLICT (scope, bot_id, project_id) DO UPDATE SET content = excluded.content, revision = excluded.revision, previous_content = excluded.previous_content, previous_revision = excluded.previous_revision`.pipe(
          Effect.mapError(unavailable),
        );
        return {
          content,
          revision: next,
          previous: { content: previous.content, revision: previous.revision },
        };
      }),
    )
    .pipe(Effect.mapError((error) => (isBotError(error) ? error : unavailable())));
});
