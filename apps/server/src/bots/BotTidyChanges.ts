// oxlint-disable effecttsgo/node-builtin-import -- change identifiers must be opaque.
import * as NodeCrypto from "node:crypto";
import { BotError, BotId, type BotHomeFile, type BotTidyItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import {
  isSensitive,
  type TidyAccess,
  type TidyBatchRef,
  type TidyCandidate,
  type TidyControl,
  type TidyDecisions,
  type TidySource,
} from "./BotTidyTypes.ts";

const conflict = () =>
  new BotError({ reason: "conflict", detail: "This memory change is no longer current." });
const hash = (s: string) => NodeCrypto.createHash("sha256").update(s).digest("hex");
const valid = (s: string) =>
  s.length > 0 &&
  s.length <= 1000 &&
  s === s.trim() &&
  !isSensitive(s) &&
  !/[\r\n]/u.test(s) &&
  !/[`<>]/u.test(s);

type Line = { index: number; text: string; section: string; prefix: string };
const split = (content: string) => content.split(/\r?\n/u);
const anchor = (line: string | undefined, edge: string) =>
  hash(line === undefined ? `edge:${edge}` : `line:${line}`);
const newline = (content: string) => (content.includes("\r\n") ? "\r\n" : "\n");
const lastSection = (content: string) => {
  const headings = split(content).filter((line) => /^#{1,6} /u.test(line));
  return hash(headings.at(-1) ?? "");
};
const simple = (content: string) =>
  Buffer.byteLength(content, "utf8") <= 65536 &&
  !/(?<!\r)\n/u.test(content.includes("\r\n") ? content : "") &&
  split(content).every(
    (line) => line === "" || /^#{1,6} \S[^\r]*$/u.test(line) || /^[-*] \S[^\r]*$/u.test(line),
  ) &&
  (() => {
    const headings = split(content).filter((line) => /^#{1,6} /u.test(line));
    return new Set(headings).size === headings.length;
  })();
function parse(content: string): Line[] {
  if (!simple(content)) return [];
  const result: Line[] = [];
  let section = hash("");
  for (const [index, line] of split(content).entries()) {
    if (/^#{1,6} /u.test(line)) {
      section = hash(line);
      continue;
    }
    const match = /^([-*] )([^\r]+)$/u.exec(line);
    if (match && valid(match[2]!) && !/^\s/u.test(match[2]!))
      result.push({ index, text: match[2]!, section, prefix: match[1]! });
  }
  return result;
}
const entries = (content: string): readonly string[] => parse(content).map((line) => line.text);

type Row = {
  seq: number;
  id: string;
  bot_id: string;
  batch_id: string;
  created_at: string;
  mode: BotTidyItem["mode"];
  kind: BotTidyItem["kind"];
  status: BotTidyItem["status"] | "saving";
  before_text: string | null;
  after_text: string | null;
  source_seq: number | null;
  section: string | null;
  prefix: string | null;
  applied_event: number | null;
  anchor_before: string | null;
  anchor_after: string | null;
};
const item = (row: Row): BotTidyItem => ({
  id: row.id,
  batchId: row.batch_id,
  createdAt: row.created_at,
  mode: row.mode,
  kind: row.kind,
  status: row.status === "saving" ? "uncertain" : row.status,
  before: row.before_text,
  after: row.after_text,
  hasSource: row.source_seq !== null,
});

export const tidyChangeMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE bot_tidy_changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, bot_id TEXT NOT NULL, batch_id TEXT NOT NULL, created_at TEXT NOT NULL, mode TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, before_text TEXT, after_text TEXT, proposal_after TEXT, source_seq INTEGER, section TEXT, prefix TEXT, applied_event INTEGER, anchor_before TEXT, anchor_after TEXT)`;
  yield* sql`CREATE INDEX bot_tidy_changes_bot ON bot_tidy_changes(bot_id, seq)`;
  yield* sql`CREATE TABLE bot_tidy_change_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, before_hash TEXT, after_hash TEXT, status TEXT NOT NULL)`;
  yield* sql`CREATE INDEX bot_tidy_change_events_bot ON bot_tidy_change_events(bot_id, seq)`;
  yield* sql`CREATE TABLE bot_tidy_locks (bot_id TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY (bot_id, text))`;
  yield* sql`CREATE TRIGGER bot_tidy_changes_bot_disabled AFTER UPDATE OF paused, archived_at, deleted_at ON bot_profiles WHEN NEW.paused != 0 OR NEW.archived_at IS NOT NULL OR NEW.deleted_at IS NOT NULL BEGIN UPDATE bot_tidy_changes SET status = 'stale' WHERE bot_id = OLD.id AND status = 'pending'; END`;
});

export const recordTidyHomeEdit = Effect.fn("BotTidyChanges.recordHomeEdit")(function* (
  botId: BotId,
  before: string,
  after: string,
): Effect.fn.Return<void, SqlError, SqlClient.SqlClient> {
  if (before === after) return;
  const sql = yield* SqlClient.SqlClient;
  const original = parse(before);
  const updated = parse(after);
  const complete = (content: string, lines: Line[]) =>
    simple(content) &&
    lines.length === split(content).filter((line) => /^[-*] /u.test(line)).length &&
    new Set(lines.map((line) => line.text)).size === lines.length;
  const ambiguous = !complete(before, original) || !complete(after, updated);
  const oldEntries = new Map(original.map((line) => [line.text, line]));
  const newEntries = new Map(updated.map((line) => [line.text, line]));
  const changed = new Set<string>();
  for (const line of [...original, ...updated]) {
    const oldLine = oldEntries.get(line.text);
    const newLine = newEntries.get(line.text);
    if (
      !oldLine ||
      !newLine ||
      oldLine.section !== newLine.section ||
      oldLine.prefix !== newLine.prefix
    )
      changed.add(line.text);
  }
  const oldOrder = original.filter((line) => newEntries.has(line.text)).map((line) => line.text);
  const newOrder = updated.filter((line) => oldEntries.has(line.text)).map((line) => line.text);
  if (oldOrder.some((text, index) => text !== newOrder[index])) {
    for (const text of oldOrder) changed.add(text);
  }
  yield* sql.withTransaction(
    Effect.gen(function* () {
      if (ambiguous) {
        yield* sql`INSERT INTO bot_tidy_change_events (bot_id, before_hash, after_hash, status) VALUES (${botId}, NULL, NULL, 'applied')`;
        yield* sql`UPDATE bot_tidy_changes SET status = 'stale' WHERE bot_id = ${botId} AND status = 'pending'`;
        return;
      }
      for (const text of changed) {
        yield* sql`INSERT INTO bot_tidy_change_events (bot_id, before_hash, after_hash, status) VALUES (${botId}, ${hash(text)}, NULL, 'applied')`;
        yield* sql`UPDATE bot_tidy_changes SET status = 'stale' WHERE bot_id = ${botId} AND status = 'pending' AND (before_text = ${text} OR after_text = ${text})`;
      }
    }),
  );
});

export const makeTidyChanges = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const stage = Effect.fn("BotTidyChanges.stage")(function* (
    access: TidyAccess,
    batch: TidyBatchRef,
    candidates: readonly TidyCandidate[],
    original: BotHomeFile,
  ) {
    yield* access.authorize;
    if (!simple(original.content)) return [];
    const lines = parse(original.content);
    const locks = yield* sql<{
      text: string;
    }>`SELECT text FROM bot_tidy_locks WHERE bot_id = ${access.botId}`;
    const locked = new Set(locks.map((x) => x.text));
    const created: string[] = [];
    for (const candidate of candidates) {
      const { before, after, kind, sourceSeq } = candidate;
      const matches = lines.filter((x) => x.text === before);
      const wellFormed =
        (before === null || valid(before)) &&
        (after === null || valid(after)) &&
        ((kind === "add" &&
          before === null &&
          after !== null &&
          !lines.some((x) => x.text === after)) ||
          (kind === "update" &&
            before !== null &&
            after !== null &&
            before !== after &&
            matches.length === 1 &&
            !lines.some((x) => x.text === after)) ||
          (kind === "archive" && before !== null && after === null && matches.length === 1) ||
          (kind === "merge" &&
            before !== null &&
            after === before &&
            matches.length === 2 &&
            matches[0]!.section === matches[1]!.section));
      if (!wellFormed || (kind !== "merge" && sourceSeq === null)) continue;
      if (sourceSeq !== null && !(yield* access.resolve(sourceSeq))) continue;
      const skipped =
        candidate.skip === true ||
        (before !== null && locked.has(before)) ||
        (after !== null && locked.has(after));
      const [forgotten] = yield* sql`
        SELECT 1 FROM bot_tidy_changes f
        WHERE f.bot_id = ${access.botId} AND f.kind = 'forget'
          AND f.status IN ('applied', 'uncertain')
          AND (f.before_text IS ${before} OR f.before_text IS ${after})
          AND (EXISTS (
            SELECT 1 FROM bot_tidy_changes prior
            WHERE prior.bot_id = f.bot_id AND prior.source_seq IS ${sourceSeq}
              AND prior.source_seq IS NOT NULL
              AND (prior.before_text = f.before_text OR prior.after_text = f.before_text
                OR prior.proposal_after = f.before_text)
          ) OR (${sourceSeq} IS NULL AND ${kind} = 'merge'))
        LIMIT 1`;
      if (forgotten) continue;
      const [prior] = yield* sql<{
        id: string;
      }>`SELECT id FROM bot_tidy_changes
        WHERE bot_id = ${access.botId} AND (
          (status IN ('pending', 'saving') AND (
            (before_text IS NOT NULL AND (before_text IS ${before} OR before_text IS ${after})) OR
            (after_text IS NOT NULL AND (after_text IS ${before} OR after_text IS ${after}))
          )) OR
          (source_seq IS NOT NULL AND source_seq IS ${sourceSeq} AND status IN ('ignored', 'kept', 'undone')) OR
          (source_seq IS ${sourceSeq} AND before_text IS ${before} AND proposal_after IS ${after}
            AND kind = ${kind} AND (status IN ('ignored', 'kept', 'undone', 'applied', 'uncertain') OR
              (status = 'skipped' AND ${skipped ? 1 : 0} = 1)))
        ) LIMIT 1`;
      if (prior) continue;
      const id = NodeCrypto.randomUUID();
      const section =
        kind === "add" ? lastSection(original.content) : (matches[0]?.section ?? null);
      yield* sql`INSERT INTO bot_tidy_changes
        (id, bot_id, batch_id, created_at, mode, kind, status, before_text, after_text, proposal_after, source_seq, section, prefix)
        VALUES (${id}, ${access.botId}, ${batch.id}, ${batch.createdAt}, ${batch.mode}, ${kind},
          ${skipped ? "skipped" : "pending"}, ${before}, ${after}, ${after}, ${sourceSeq}, ${section}, ${matches[0]?.prefix ?? "- "})`;
      if (!skipped) created.push(id);
    }
    return created;
  });

  const decide = Effect.fn("BotTidyChanges.decide")(function* (
    access: TidyAccess,
    decisions: TidyDecisions,
  ) {
    for (const decision of decisions) {
      const [row] =
        yield* sql<Row>`SELECT * FROM bot_tidy_changes WHERE bot_id = ${access.botId} AND id = ${decision.id}`;
      if (!row) return yield* conflict();
      if (decision.decision === "ignore" || decision.decision === "keep") {
        if (row.status === "pending")
          yield* sql`UPDATE bot_tidy_changes SET status = ${decision.decision === "ignore" ? "ignored" : "kept"} WHERE id = ${row.id} AND status = 'pending'`;
        continue;
      }
      const undo = decision.decision === "undo";
      if (undo && (row.kind === "forget" || row.kind === "undo")) return yield* conflict();
      if ((undo && row.status === "undone") || (!undo && row.status === "applied")) continue;
      if ((undo && row.status !== "applied") || (!undo && row.status !== "pending")) continue;
      if (
        decision.text !== undefined &&
        (undo || (row.kind !== "add" && row.kind !== "update") || !valid(decision.text))
      )
        return yield* conflict();
      const authorization = yield* Effect.result(access.authorize);
      if (authorization._tag === "Failure") {
        if (!undo)
          yield* sql`UPDATE bot_tidy_changes SET status = 'stale' WHERE id = ${row.id} AND status = 'pending'`;
        return yield* authorization.failure;
      }
      if (!undo && row.source_seq !== null) {
        const checked = yield* Effect.result(access.resolve(row.source_seq));
        if (checked._tag === "Failure" || !checked.success) {
          yield* sql`UPDATE bot_tidy_changes SET status = 'stale' WHERE id = ${row.id} AND status = 'pending'`;
          if (checked._tag === "Failure") return yield* checked.failure;
          continue;
        }
      }
      const home = yield* access.read;
      const parsed = parse(home.content);
      const before = row.before_text;
      const after = decision.text ?? row.after_text;
      const locked = yield* sql<{
        text: string;
      }>`SELECT text FROM bot_tidy_locks WHERE bot_id = ${access.botId}`;
      const blocked = locked.some((x) => x.text === before || x.text === after);
      const lines = split(home.content);
      const eol = newline(home.content);
      const find = (text: string | null) => parsed.filter((x) => x.text === text);
      let touched = false;
      if (undo) {
        if (row.applied_event === null || row.applied_event === undefined) touched = true;
        else {
          const beforeHash = before === null ? null : hash(before);
          const afterHash = after === null ? null : hash(after);
          const [later] = yield* sql`SELECT 1 FROM bot_tidy_change_events
            WHERE bot_id = ${access.botId} AND seq > ${row.applied_event}
              AND status IN ('saving', 'applied', 'uncertain')
              AND ((before_hash IS NULL AND after_hash IS NULL)
                OR (before_hash IS NOT NULL AND (before_hash IS ${beforeHash} OR before_hash IS ${afterHash}))
                OR (after_hash IS NOT NULL AND (after_hash IS ${beforeHash} OR after_hash IS ${afterHash})))
            LIMIT 1`;
          touched = later !== undefined;
        }
      }
      let output: string | null = null;
      let anchorBefore: string | null = null;
      let anchorAfter: string | null = null;
      if (!blocked && !touched && simple(home.content)) {
        if (
          !undo &&
          row.kind === "add" &&
          after &&
          find(after).length === 0 &&
          lastSection(home.content) === row.section
        )
          output = `${home.content}${home.content.endsWith("\n") || !home.content ? "" : eol}- ${after}${eol}`;
        else if (
          !undo &&
          row.kind === "update" &&
          before &&
          after &&
          find(before).length === 1 &&
          find(before)[0]!.section === row.section &&
          find(after).length === 0
        ) {
          lines[find(before)[0]!.index] = `${find(before)[0]!.prefix}${after}`;
          output = lines.join(eol);
        } else if (
          !undo &&
          (row.kind === "archive" || row.kind === "merge") &&
          before &&
          find(before).length === (row.kind === "merge" ? 2 : 1) &&
          find(before).every((x) => x.section === row.section)
        ) {
          const index = find(before)[0]!.index;
          anchorBefore = anchor(lines[index - 1], "start");
          anchorAfter = anchor(lines[index + 1], "end");
          lines.splice(index, 1);
          output = lines.join(eol);
        } else if (
          undo &&
          row.kind === "add" &&
          after &&
          find(after).length === 1 &&
          find(after)[0]!.section === row.section
        ) {
          lines.splice(find(after)[0]!.index, 1);
          output = lines.join(eol);
        } else if (
          undo &&
          row.kind === "update" &&
          before &&
          after &&
          find(after).length === 1 &&
          find(after)[0]!.section === row.section &&
          find(before).length === 0
        ) {
          lines[find(after)[0]!.index] = `${row.prefix ?? find(after)[0]!.prefix}${before}`;
          output = lines.join(eol);
        } else if (
          undo &&
          (row.kind === "archive" || row.kind === "merge") &&
          before &&
          find(before).length === (row.kind === "merge" ? 1 : 0) &&
          find(before).every((line) => line.section === row.section)
        ) {
          const positions: number[] = [];
          if (row.anchor_before !== null && row.anchor_after !== null) {
            let section = hash("");
            for (let index = 0; index <= lines.length; index++) {
              if (index > 0 && /^#{1,6} /u.test(lines[index - 1]!))
                section = hash(lines[index - 1]!);
              if (
                anchor(lines[index - 1], "start") === row.anchor_before &&
                anchor(lines[index], "end") === row.anchor_after &&
                section === row.section
              )
                positions.push(index);
            }
          }
          if (positions.length === 1) {
            lines.splice(positions[0]!, 0, `${row.prefix ?? "- "}${before}`);
            output = lines.join(eol);
          }
        }
      }
      if (output === null || !simple(output)) {
        if (undo) {
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* sql`INSERT INTO bot_tidy_changes (id, bot_id, batch_id, created_at, mode, kind, status, before_text, after_text, source_seq, section) VALUES (${NodeCrypto.randomUUID()}, ${access.botId}, ${row.batch_id}, ${now}, ${row.mode}, 'undo', 'stale', ${after}, ${before}, ${row.source_seq}, ${row.section})`;
        } else
          yield* sql`UPDATE bot_tidy_changes SET status = 'stale' WHERE id = ${row.id} AND status = 'pending'`;
        continue;
      }
      const expectedStatus = undo ? "applied" : "pending";
      const claimed = yield* sql<{
        id: string;
      }>`UPDATE bot_tidy_changes SET status = 'saving', after_text = ${after}, anchor_before = ${anchorBefore}, anchor_after = ${anchorAfter} WHERE id = ${row.id} AND status = ${expectedStatus} RETURNING id`;
      if (claimed.length === 0) continue;
      if (!undo && row.source_seq !== null) {
        const checked = yield* Effect.result(access.resolve(row.source_seq));
        if (checked._tag === "Failure" || !checked.success) {
          yield* sql`UPDATE bot_tidy_changes SET status = 'stale' WHERE id = ${row.id} AND status = 'saving'`;
          if (checked._tag === "Failure") return yield* checked.failure;
          continue;
        }
      }
      const [event] = yield* sql<{
        seq: number;
      }>`INSERT INTO bot_tidy_change_events (bot_id, before_hash, after_hash, status)
        VALUES (${access.botId}, ${before === null ? null : hash(before)}, ${after === null ? null : hash(after)}, 'saving') RETURNING seq`;
      if (!event) return yield* conflict();
      const authorized = yield* Effect.result(access.authorize);
      if (authorized._tag === "Failure") {
        yield* sql`UPDATE bot_tidy_changes SET status = 'stale' WHERE id = ${row.id} AND status = 'saving'`;
        yield* sql`UPDATE bot_tidy_change_events SET status = 'stale' WHERE seq = ${event.seq}`;
        return yield* authorized.failure;
      }
      const saved = yield* Effect.result(access.save(output, home.revision));
      if (saved._tag === "Failure") {
        yield* sql`UPDATE bot_tidy_changes SET status = ${saved.failure.reason === "conflict" ? "stale" : "uncertain"} WHERE id = ${row.id} AND status = 'saving'`;
        yield* sql`UPDATE bot_tidy_change_events SET status = ${saved.failure.reason === "conflict" ? "stale" : "uncertain"} WHERE seq = ${event.seq}`;
        return yield* saved.failure;
      }
      yield* sql`UPDATE bot_tidy_change_events SET status = 'applied' WHERE seq = ${event.seq}`;
      if (undo) {
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`UPDATE bot_tidy_changes SET status = 'undone' WHERE id = ${row.id}`;
        yield* sql`INSERT INTO bot_tidy_changes (id, bot_id, batch_id, created_at, mode, kind, status, before_text, after_text, source_seq, section) VALUES (${NodeCrypto.randomUUID()}, ${access.botId}, ${row.batch_id}, ${now}, ${row.mode}, 'undo', 'applied', ${after}, ${before}, ${row.source_seq}, ${row.section})`;
      } else
        yield* sql`UPDATE bot_tidy_changes SET status = 'applied', applied_event = ${event.seq} WHERE id = ${row.id}`;
    }
  });
  const control = Effect.fn("BotTidyChanges.control")(function* (
    access: TidyAccess,
    input: TidyControl,
  ) {
    yield* access.authorize;
    const home = yield* access.read;
    if (home.revision !== input.revision || !valid(input.text)) return yield* conflict();
    const matches = parse(home.content).filter((line) => line.text === input.text);
    if (matches.length !== 1) return yield* conflict();
    if (input.action === "lock") {
      yield* sql`INSERT OR IGNORE INTO bot_tidy_locks (bot_id, text) VALUES (${access.botId}, ${input.text})`;
      yield* sql`UPDATE bot_tidy_changes SET status = 'stale' WHERE bot_id = ${access.botId} AND status = 'pending' AND (before_text = ${input.text} OR after_text = ${input.text})`;
    } else if (input.action === "unlock") {
      yield* sql`DELETE FROM bot_tidy_locks WHERE bot_id = ${access.botId} AND text = ${input.text}`;
    } else {
      const [locked] =
        yield* sql`SELECT 1 FROM bot_tidy_locks WHERE bot_id = ${access.botId} AND text = ${input.text}`;
      if (locked) return yield* conflict();
      const lines = split(home.content);
      lines.splice(matches[0]!.index, 1);
      const id = NodeCrypto.randomUUID();
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`INSERT INTO bot_tidy_changes (id, bot_id, batch_id, created_at, mode, kind, status, before_text, after_text, source_seq, section) VALUES (${id}, ${access.botId}, ${id}, ${now}, 'manual', 'forget', 'saving', ${input.text}, NULL, NULL, ${matches[0]!.section})`;
      const [event] = yield* sql<{
        seq: number;
      }>`INSERT INTO bot_tidy_change_events (bot_id, before_hash, after_hash, status)
        VALUES (${access.botId}, ${hash(input.text)}, NULL, 'saving') RETURNING seq`;
      if (!event) return yield* conflict();
      const authorized = yield* Effect.result(access.authorize);
      if (authorized._tag === "Failure") {
        yield* sql`UPDATE bot_tidy_changes SET status = 'stale' WHERE id = ${id} AND status = 'saving'`;
        yield* sql`UPDATE bot_tidy_change_events SET status = 'stale' WHERE seq = ${event.seq}`;
        return yield* authorized.failure;
      }
      const saved = yield* Effect.result(
        access.save(lines.join(newline(home.content)), home.revision),
      );
      if (saved._tag === "Failure") {
        yield* sql`UPDATE bot_tidy_changes SET status = ${saved.failure.reason === "conflict" ? "stale" : "uncertain"} WHERE id = ${id} AND status = 'saving'`;
        yield* sql`UPDATE bot_tidy_change_events SET status = ${saved.failure.reason === "conflict" ? "stale" : "uncertain"} WHERE seq = ${event.seq}`;
        return yield* saved.failure;
      }
      yield* sql`UPDATE bot_tidy_change_events SET status = 'applied' WHERE seq = ${event.seq}`;
      yield* sql`UPDATE bot_tidy_changes SET status = 'stale' WHERE bot_id = ${access.botId} AND status = 'pending' AND (before_text = ${input.text} OR after_text = ${input.text})`;
      yield* sql`UPDATE bot_tidy_changes SET status = 'applied' WHERE id = ${id}`;
    }
  });
  const view = Effect.fn("BotTidyChanges.view")(function* (
    access: TidyAccess,
    before?: number,
    sourceId?: string,
  ) {
    yield* access.authorize;
    const sources = new Map<number, TidySource | null>();
    const resolve = Effect.fn("BotTidyChanges.viewSource")(function* (seq: number) {
      if (sources.has(seq)) return sources.get(seq) ?? null;
      const source = yield* access.resolve(seq);
      sources.set(seq, source);
      return source;
    });
    const rows =
      yield* sql<Row>`SELECT * FROM bot_tidy_changes WHERE bot_id = ${access.botId} AND status = 'pending' ORDER BY seq DESC`;
    const pending: BotTidyItem[] = [];
    for (const row of rows) {
      if (row.source_seq !== null && !(yield* resolve(row.source_seq))) {
        yield* sql`UPDATE bot_tidy_changes SET status = 'stale' WHERE id = ${row.id} AND status = 'pending'`;
      } else pending.push(item(row));
    }
    const historyRows =
      yield* sql<Row>`SELECT * FROM bot_tidy_changes WHERE bot_id = ${access.botId} AND status != 'pending' AND seq < ${before ?? Number.MAX_SAFE_INTEGER} ORDER BY seq DESC LIMIT 51`;
    const history: BotTidyItem[] = [];
    for (const row of historyRows.slice(0, 50)) {
      const visible = item(row);
      if (row.source_seq === null || (yield* resolve(row.source_seq))) {
        history.push(visible);
      } else if (row.status === "applied" || row.status === "undone") {
        history.push({ ...visible, hasSource: false });
      } else {
        history.push({ ...visible, before: null, after: null, hasSource: false });
      }
    }
    const locks = yield* sql<{
      text: string;
    }>`SELECT text FROM bot_tidy_locks WHERE bot_id = ${access.botId} ORDER BY text`;
    let source = null;
    if (sourceId) {
      const [row] =
        yield* sql<Row>`SELECT * FROM bot_tidy_changes WHERE bot_id = ${access.botId} AND id = ${sourceId}`;
      if (row?.source_seq !== null && row?.source_seq !== undefined) {
        const resolved = yield* resolve(row.source_seq);
        if (resolved) source = { threadId: resolved.threadId, text: resolved.text };
      }
    }
    return {
      locked: locks.map((x) => x.text),
      pending,
      history,
      nextBefore: historyRows.length > 50 ? historyRows[49]!.seq : null,
      source,
    };
  });
  const attention = Effect.gen(function* () {
    const rows = yield* sql<{
      bot_id: string;
      batch_id: string;
      created_at: string;
      count: number;
      conflicts: number;
    }>`SELECT bot_id, batch_id, MIN(created_at) AS created_at, COUNT(*) AS count,
         SUM(CASE WHEN kind = 'update' THEN 1 ELSE 0 END) AS conflicts
       FROM bot_tidy_changes WHERE status = 'pending' AND mode != 'auto'
       GROUP BY bot_id, batch_id ORDER BY MAX(seq) DESC`;
    return rows.map((row) => ({
      botId: BotId.make(row.bot_id),
      batchId: row.batch_id,
      createdAt: row.created_at,
      count: row.count,
      conflicts: row.conflicts,
    }));
  });
  const recover = Effect.gen(function* () {
    yield* sql`UPDATE bot_tidy_changes SET status = 'uncertain' WHERE status = 'saving'`;
    yield* sql`UPDATE bot_tidy_changes SET status = 'stale' WHERE status = 'pending' AND mode = 'auto'`;
  });
  const invalidate = Effect.fn("BotTidyChanges.invalidate")(function* (botId?: BotId) {
    if (botId)
      yield* sql`UPDATE bot_tidy_changes SET status = 'stale' WHERE bot_id = ${botId} AND status = 'pending'`;
    else yield* sql`UPDATE bot_tidy_changes SET status = 'stale' WHERE status = 'pending'`;
  });
  return {
    entries,
    supports: simple,
    stage,
    decide,
    control,
    view,
    attention,
    recover,
    invalidate,
  };
});
