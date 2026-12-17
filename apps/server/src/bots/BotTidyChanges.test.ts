import { expect, it } from "@effect/vitest";
import { BotError, BotId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { makeTidyChanges, recordTidyHomeEdit, tidyChangeMigration } from "./BotTidyChanges.ts";
import type { TidyAccess, TidyCandidate } from "./BotTidyTypes.ts";

it.effect("protects independent changes, locks, undo, replay and revoked evidence", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, paused INTEGER, archived_at TEXT, deleted_at TEXT)`;
    yield* sql`INSERT INTO bot_profiles VALUES ('bot', 0, NULL, NULL)`;
    yield* tidyChangeMigration;
    const changes = yield* makeTidyChanges;
    expect(changes.entries("# Memory\n- normal\n- password: private\n")).toEqual(["normal"]);
    expect(changes.entries("# Memory\n- normal\n```\n- code\n```\n")).toEqual([]);
    let content = "# Memory\n- first\n- second\n";
    let revision = 0;
    let allowed = true;
    let source = true;
    const access: TidyAccess = {
      botId: BotId.make("bot"),
      authorize: Effect.suspend(() =>
        allowed
          ? Effect.void
          : Effect.fail(new BotError({ reason: "forbidden", detail: "forbidden" })),
      ),
      read: Effect.sync(() => ({ content, revision: String(revision) })),
      save: (next, expected) =>
        Effect.suspend(() => {
          if (expected !== String(revision))
            return Effect.fail(new BotError({ reason: "conflict", detail: "stale" }));
          content = next;
          revision++;
          return Effect.succeed({ content, revision: String(revision) });
        }),
      resolve: (seq) =>
        Effect.sync(() =>
          source ? { seq, threadId: ThreadId.make("thread"), text: "evidence" } : null,
        ),
    };
    const batch = { id: "batch", mode: "review" as const, createdAt: "2026-01-01T00:00:00.000Z" };
    const candidate = (before: string, after: string, sourceSeq: number): TidyCandidate => ({
      kind: "update",
      before,
      after,
      sourceSeq,
    });
    const [first, second] = yield* changes.stage(
      access,
      batch,
      [candidate("first", "new first", 1), candidate("second", "new second", 2)],
      yield* access.read,
    );
    if (!first || !second) return yield* Effect.die("missing changes");
    expect(
      yield* changes.stage(access, batch, [candidate("first", "new first", 1)], yield* access.read),
    ).toEqual([]);
    content = "# Memory\n- externally edited\n- second\n";
    revision++;
    yield* changes.decide(access, [
      { id: first, decision: "apply" },
      { id: second, decision: "apply" },
    ]);
    expect(content).toBe("# Memory\n- externally edited\n- new second\n");
    yield* changes.decide(access, [{ id: second, decision: "apply" }]);
    expect(revision).toBe(2);
    yield* changes.decide(access, [{ id: second, decision: "undo" }]);
    expect(content).toBe("# Memory\n- externally edited\n- second\n");
    yield* changes.decide(access, [{ id: second, decision: "undo" }]);
    expect(revision).toBe(3);
    expect(
      yield* changes.stage(
        access,
        batch,
        [candidate("second", "new second", 2)],
        yield* access.read,
      ),
    ).toEqual([]);
    yield* changes.control(access, {
      botId: access.botId,
      action: "lock",
      text: "second",
      revision: String(revision),
    });
    expect(
      yield* changes.stage(access, batch, [candidate("second", "other", 3)], yield* access.read),
    ).toEqual([]);
    yield* changes.control(access, {
      botId: access.botId,
      action: "unlock",
      text: "second",
      revision: String(revision),
    });
    const [third] = yield* changes.stage(
      access,
      batch,
      [candidate("second", "other", 3)],
      yield* access.read,
    );
    if (!third) return yield* Effect.die("missing third");
    source = false;
    yield* changes.decide(access, [{ id: third, decision: "apply" }]);
    expect(content).toContain("- second");
    expect((yield* changes.view(access, undefined, third)).source).toBeNull();
    const staleView = yield* changes.view(access, undefined, third);
    expect(staleView.history.find((x) => x.id === third)).toMatchObject({
      status: "stale",
      before: null,
      after: null,
      hasSource: false,
    });
    expect(staleView.history.find((x) => x.id === second)).toMatchObject({
      status: "undone",
      before: "second",
      after: "new second",
      hasSource: false,
    });
    source = true;
    const [fourth] = yield* changes.stage(
      access,
      batch,
      [candidate("second", "final", 4)],
      yield* access.read,
    );
    if (!fourth) return yield* Effect.die("missing fourth");
    allowed = false;
    expect(
      (yield* Effect.result(changes.decide(access, [{ id: fourth, decision: "apply" }])))._tag,
    ).toBe("Failure");
    expect(content).toContain("- second");
    allowed = true;
    yield* sql`UPDATE bot_tidy_changes SET status = 'saving' WHERE id = ${fourth}`;
    yield* changes.recover;
    yield* changes.decide(access, [{ id: fourth, decision: "apply" }]);
    expect(content).toContain("- second");
    expect(
      (yield* changes.view(access)).history.some(
        (x) => x.id === fourth && x.status === "uncertain",
      ),
    ).toBe(true);
    const [edited] = yield* changes.stage(
      access,
      batch,
      [candidate("second", "proposal", 5)],
      yield* access.read,
    );
    if (!edited) return yield* Effect.die("missing edited change");
    yield* changes.decide(access, [{ id: edited, decision: "apply", text: "owner edited" }]);
    yield* changes.decide(access, [{ id: edited, decision: "undo" }]);
    expect(
      yield* changes.stage(access, batch, [candidate("second", "proposal", 5)], yield* access.read),
    ).toEqual([]);
    const [fifth] = yield* changes.stage(
      access,
      batch,
      [candidate("second", "again", 6)],
      yield* access.read,
    );
    if (!fifth) return yield* Effect.die("missing fifth");
    yield* sql`UPDATE bot_profiles SET paused = 1 WHERE id = 'bot'`;
    expect((yield* changes.view(access)).pending).toEqual([]);
    yield* changes.decide(access, [{ id: fifth, decision: "apply" }]);
    expect(content).toContain("- second");
    yield* sql`UPDATE bot_profiles SET paused = 0 WHERE id = 'bot'`;
    yield* changes.control(access, {
      botId: access.botId,
      action: "lock",
      text: "second",
      revision: String(revision),
    });
    yield* changes.stage(
      access,
      batch,
      [candidate("second", "locked", 9), { ...candidate("second", "skip", 10), skip: true }],
      yield* access.read,
    );
    yield* changes.stage(access, batch, [candidate("second", "locked", 9)], yield* access.read);
    expect(
      (yield* changes.view(access)).history.filter(
        (x) => x.status === "skipped" && x.after === "locked",
      ),
    ).toHaveLength(1);
    yield* changes.control(access, {
      botId: access.botId,
      action: "unlock",
      text: "second",
      revision: String(revision),
    });
    content = "# Memory\r\n* second\r\n";
    revision++;
    const [crlf] = yield* changes.stage(
      access,
      batch,
      [candidate("second", "replaced", 11)],
      yield* access.read,
    );
    if (!crlf) return yield* Effect.die("missing crlf");
    yield* changes.decide(access, [{ id: crlf, decision: "apply" }]);
    expect(content).toBe("# Memory\r\n* replaced\r\n");
    yield* changes.decide(access, [{ id: crlf, decision: "undo" }]);
    expect(content).toBe("# Memory\r\n* second\r\n");
    const add: TidyCandidate = { kind: "add", before: null, after: "added", sourceSeq: 12 };
    const [moved] = yield* changes.stage(access, batch, [add], yield* access.read);
    if (!moved) return yield* Effect.die("missing add");
    content += "# Another\r\n";
    revision++;
    yield* changes.decide(access, [{ id: moved, decision: "apply" }]);
    expect(content).not.toContain("added");
    const [auto] = yield* changes.stage(
      access,
      { ...batch, mode: "auto" },
      [{ ...add, sourceSeq: 13 }],
      yield* access.read,
    );
    if (!auto) return yield* Effect.die("missing auto");
    expect(yield* changes.attention).toEqual([]);
    yield* changes.recover;
    yield* changes.decide(access, [{ id: auto, decision: "apply" }]);
    expect(content).not.toContain("added");
    const [undoAdd] = yield* changes.stage(
      access,
      batch,
      [{ ...add, sourceSeq: 14 }],
      yield* access.read,
    );
    if (!undoAdd) return yield* Effect.die("missing undo add");
    yield* changes.decide(access, [{ id: undoAdd, decision: "apply" }]);
    content = content.replace("- added\r\n", "") + "# Moved\r\n- added\r\n";
    revision++;
    yield* changes.decide(access, [{ id: undoAdd, decision: "undo" }]);
    expect(content).toContain("- added");
    expect(
      (yield* changes.view(access)).history.some((x) => x.kind === "undo" && x.status === "stale"),
    ).toBe(true);
    expect(changes.entries("# Same\n- same\n# Same\n- same\n")).toEqual([]);
    expect(changes.entries("# Memory\n- simple\n  continuation\n")).toEqual([]);
    content = "# Memory\n- forget me\n";
    revision++;
    yield* changes.control(access, {
      botId: access.botId,
      action: "forget",
      text: "forget me",
      revision: String(revision),
    });
    const forgotten = (yield* changes.view(access)).history.find((x) => x.kind === "forget");
    if (!forgotten) return yield* Effect.die("missing forget");
    expect(
      (yield* Effect.result(changes.decide(access, [{ id: forgotten.id, decision: "undo" }])))._tag,
    ).toBe("Failure");
    expect((yield* changes.view(access)).history.find((x) => x.id === forgotten.id)?.status).toBe(
      "applied",
    );

    content = "* archive item\n# Topic\n- other\n";
    revision++;
    const [archive] = yield* changes.stage(
      access,
      batch,
      [{ kind: "archive", before: "archive item", after: null, sourceSeq: 20 }],
      yield* access.read,
    );
    if (!archive) return yield* Effect.die("missing archive");
    yield* changes.decide(access, [{ id: archive, decision: "apply" }]);
    yield* changes.decide(access, [{ id: archive, decision: "undo" }]);
    expect(content).toBe("* archive item\n# Topic\n- other\n");
    expect(
      yield* changes.stage(
        access,
        batch,
        [{ kind: "update", before: "archive item", after: "different", sourceSeq: 20 }],
        yield* access.read,
      ),
    ).toEqual([]);

    content = "* repeated\n- repeated\n# Topic\n- other\n";
    revision++;
    const merge: TidyCandidate = {
      kind: "merge",
      before: "repeated",
      after: "repeated",
      sourceSeq: null,
    };
    const [merged] = yield* changes.stage(access, batch, [merge], yield* access.read);
    if (!merged) return yield* Effect.die("missing merge");
    yield* changes.decide(access, [{ id: merged, decision: "apply" }]);
    yield* changes.decide(access, [{ id: merged, decision: "undo" }]);
    expect(content).toBe("* repeated\n- repeated\n# Topic\n- other\n");
    const [mergedMoved] = yield* changes.stage(access, batch, [merge], yield* access.read);
    // The same no-source merge is blocked after undo; use fresh duplicate text instead.
    expect(mergedMoved).toBeUndefined();
    content = "* moved duplicate\n- moved duplicate\n# Topic\n";
    revision++;
    const [movedMerge] = yield* changes.stage(
      access,
      batch,
      [{ ...merge, before: "moved duplicate", after: "moved duplicate" }],
      yield* access.read,
    );
    if (!movedMerge) return yield* Effect.die("missing moved merge");
    yield* changes.decide(access, [{ id: movedMerge, decision: "apply" }]);
    content = "# Topic\n- moved duplicate\n";
    revision++;
    yield* changes.decide(access, [{ id: movedMerge, decision: "undo" }]);
    expect(content).toBe("# Topic\n- moved duplicate\n");

    content = "- ignore item\n";
    revision++;
    const [ignored] = yield* changes.stage(
      access,
      batch,
      [candidate("ignore item", "suggested", 21)],
      yield* access.read,
    );
    if (!ignored) return yield* Effect.die("missing ignored");
    yield* changes.decide(access, [{ id: ignored, decision: "ignore" }]);
    const ignoredVisible = yield* changes.view(access, undefined, ignored);
    expect(ignoredVisible.history.find((x) => x.id === ignored)).toMatchObject({
      status: "ignored",
      before: "ignore item",
      after: "suggested",
      hasSource: true,
    });
    expect(ignoredVisible.source?.text).toBe("evidence");
    source = false;
    const ignoredRevoked = yield* changes.view(access, undefined, ignored);
    expect(ignoredRevoked.source).toBeNull();
    expect(ignoredRevoked.history.find((x) => x.id === ignored)).toMatchObject({
      status: "ignored",
      before: null,
      after: null,
      hasSource: false,
    });
    const skippedRevoked = ignoredRevoked.history.find((x) => x.status === "skipped");
    expect(skippedRevoked).toMatchObject({ before: null, after: null, hasSource: false });
    source = true;
    expect(
      yield* changes.stage(
        access,
        batch,
        [{ kind: "archive", before: "ignore item", after: null, sourceSeq: 21 }],
        yield* access.read,
      ),
    ).toEqual([]);

    content = "# Memory\n" + `- ${"a ".repeat(499)}a\n`.repeat(65);
    const remaining = 65536 - Buffer.byteLength(content) - 3;
    content += `- ${"b ".repeat(Math.floor((remaining - 1) / 2))}${remaining % 2 ? "b" : "bb"}\n`;
    revision++;
    expect(Buffer.byteLength(content)).toBe(65536);
    expect(changes.supports(content)).toBe(true);
    expect(changes.supports("- item\n  continuation\n")).toBe(false);
    const [oversize] = yield* changes.stage(
      access,
      batch,
      [{ kind: "add", before: null, after: "extra", sourceSeq: 22 }],
      yield* access.read,
    );
    if (!oversize) return yield* Effect.die("missing oversize candidate");
    const full = content;
    yield* changes.decide(access, [{ id: oversize, decision: "apply" }]);
    expect(content).toBe(full);
    expect((yield* changes.view(access)).history.find((x) => x.id === oversize)?.status).toBe(
      "stale",
    );
    const unique = changes.entries(content).at(-1);
    if (!unique) return yield* Effect.die("missing unique entry");
    const [boundedUndo] = yield* changes.stage(
      access,
      batch,
      [{ kind: "archive", before: unique, after: null, sourceSeq: 23 }],
      yield* access.read,
    );
    if (!boundedUndo) return yield* Effect.die("missing bounded archive");
    yield* changes.decide(access, [{ id: boundedUndo, decision: "apply" }]);
    const fill = 65536 - Buffer.byteLength(content) - 3;
    content += `- ${"z ".repeat(Math.floor((fill - 1) / 2))}${fill % 2 ? "z" : "zz"}\n`;
    revision++;
    expect(Buffer.byteLength(content)).toBe(65536);
    const beforeUndo = content;
    yield* changes.decide(access, [{ id: boundedUndo, decision: "undo" }]);
    expect(content).toBe(beforeUndo);
    expect(
      (yield* changes.view(access)).history.some(
        (x) => x.kind === "undo" && x.status === "stale" && x.after === unique,
      ),
    ).toBe(true);

    content = "# Race\n- unrelated\n";
    revision++;
    const [raceA, unrelated] = yield* changes.stage(
      access,
      batch,
      [
        { kind: "add", before: null, after: "recreated", sourceSeq: 30 },
        { kind: "update", before: "unrelated", after: "changed independently", sourceSeq: 31 },
      ],
      yield* access.read,
    );
    if (!raceA || !unrelated) return yield* Effect.die("missing race changes");
    yield* changes.decide(access, [
      { id: raceA, decision: "apply" },
      { id: unrelated, decision: "apply" },
    ]);
    const [raceB] = yield* changes.stage(
      access,
      batch,
      [{ kind: "archive", before: "recreated", after: null, sourceSeq: 32 }],
      yield* access.read,
    );
    if (!raceB) return yield* Effect.die("missing archive race");
    yield* changes.decide(access, [{ id: raceB, decision: "apply" }]);
    const [raceC] = yield* changes.stage(
      access,
      batch,
      [{ kind: "add", before: null, after: "recreated", sourceSeq: 33 }],
      yield* access.read,
    );
    if (!raceC) return yield* Effect.die("missing recreated change");
    yield* changes.decide(access, [{ id: raceC, decision: "apply" }]);
    const raced = content;
    yield* changes.decide(access, [{ id: raceA, decision: "undo" }]);
    expect(content).toBe(raced);
    yield* changes.decide(access, [{ id: unrelated, decision: "undo" }]);
    expect(content).toBe("# Race\n- unrelated\n- recreated\n");

    content = "# Position\n- one\n* removed\n- three\n";
    revision++;
    const [position] = yield* changes.stage(
      access,
      batch,
      [{ kind: "archive", before: "removed", after: null, sourceSeq: 34 }],
      yield* access.read,
    );
    if (!position) return yield* Effect.die("missing positional archive");
    yield* changes.decide(access, [{ id: position, decision: "apply" }]);
    yield* changes.decide(access, [{ id: position, decision: "undo" }]);
    expect(content).toBe("# Position\n- one\n* removed\n- three\n");
    const [unsafePosition] = yield* changes.stage(
      access,
      batch,
      [{ kind: "archive", before: "three", after: null, sourceSeq: 35 }],
      yield* access.read,
    );
    if (!unsafePosition) return yield* Effect.die("missing unsafe positional archive");
    yield* changes.decide(access, [{ id: unsafePosition, decision: "apply" }]);
    content = content.replace("* removed\n", "* changed\n");
    revision++;
    const changedPosition = content;
    yield* changes.decide(access, [{ id: unsafePosition, decision: "undo" }]);
    expect(content).toBe(changedPosition);

    content = "# Inverse\n- initial\n";
    revision++;
    const [inverseA] = yield* changes.stage(
      access,
      batch,
      [{ kind: "add", before: null, after: "inverse target", sourceSeq: 36 }],
      yield* access.read,
    );
    if (!inverseA) return yield* Effect.die("missing inverse add");
    yield* changes.decide(access, [{ id: inverseA, decision: "apply" }]);
    const [inverseB] = yield* changes.stage(
      access,
      batch,
      [{ kind: "update", before: "inverse target", after: "modified", sourceSeq: 37 }],
      yield* access.read,
    );
    if (!inverseB) return yield* Effect.die("missing inverse update");
    yield* changes.decide(access, [{ id: inverseB, decision: "apply" }]);
    yield* changes.decide(access, [{ id: inverseB, decision: "undo" }]);
    const afterInverse = content;
    yield* changes.decide(access, [{ id: inverseA, decision: "undo" }]);
    expect(content).toBe(afterInverse);

    content = "# Raw\n- existing\n";
    revision++;
    const [rawAdded, rawUnrelated] = yield* changes.stage(
      access,
      batch,
      [
        { kind: "add", before: null, after: "raw target", sourceSeq: 40 },
        { kind: "update", before: "existing", after: "kept change", sourceSeq: 41 },
      ],
      yield* access.read,
    );
    if (!rawAdded || !rawUnrelated) return yield* Effect.die("missing raw changes");
    yield* changes.decide(access, [
      { id: rawAdded, decision: "apply" },
      { id: rawUnrelated, decision: "apply" },
    ]);
    let rawNext = content.replace("- raw target\n", "");
    yield* recordTidyHomeEdit(access.botId, content, rawNext);
    content = rawNext;
    revision++;
    rawNext = `${content}- raw target\n`;
    yield* recordTidyHomeEdit(access.botId, content, rawNext);
    content = rawNext;
    revision++;
    yield* changes.decide(access, [{ id: rawAdded, decision: "undo" }]);
    expect(content).toBe("# Raw\n- kept change\n- raw target\n");
    yield* changes.decide(access, [{ id: rawUnrelated, decision: "undo" }]);
    expect(content).toBe("# Raw\n- existing\n- raw target\n");

    const [rawPending] = yield* changes.stage(
      access,
      batch,
      [candidate("raw target", "pending target", 42)],
      yield* access.read,
    );
    if (!rawPending) return yield* Effect.die("missing pending raw change");
    rawNext = content.replace("raw target", "other raw target");
    yield* recordTidyHomeEdit(access.botId, content, rawNext);
    content = rawNext;
    revision++;
    rawNext = content.replace("other raw target", "raw target");
    yield* recordTidyHomeEdit(access.botId, content, rawNext);
    content = rawNext;
    revision++;
    yield* changes.decide(access, [{ id: rawPending, decision: "apply" }]);
    expect(content).toContain("- raw target\n");
    expect((yield* changes.view(access)).history.find((x) => x.id === rawPending)?.status).toBe(
      "stale",
    );

    const [ambiguous] = yield* changes.stage(
      access,
      batch,
      [candidate("existing", "after complex", 43)],
      yield* access.read,
    );
    if (!ambiguous) return yield* Effect.die("missing ambiguous change");
    yield* changes.decide(access, [{ id: ambiguous, decision: "apply" }]);
    rawNext = `${content}  complex continuation\n`;
    yield* recordTidyHomeEdit(access.botId, content, rawNext);
    yield* recordTidyHomeEdit(access.botId, rawNext, content);
    const originalContent = content;
    yield* changes.decide(access, [{ id: ambiguous, decision: "undo" }]);
    expect(content).toBe(originalContent);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
