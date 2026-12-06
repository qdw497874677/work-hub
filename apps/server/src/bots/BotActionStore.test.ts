// @effect-diagnostics nodeBuiltinImport:off - verify the persisted request digest.
import * as NodeCrypto from "node:crypto";
import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import migration from "../persistence/Migrations/136_BotActionStore.ts";
import { makeBotActionStore } from "./BotActionStore.ts";
import { decodeBotActionRequest } from "./BotActionRequest.ts";

const hash = (request: string) =>
  NodeCrypto.createHash("sha256").update(request, "utf8").digest("hex");

it.effect("bounds certified Bot schedule requests to native shapes without signing secrets", () =>
  Effect.gen(function* () {
    const request = {
      type: "create_schedule",
      title: "Report",
      prompt: "Summarize",
      enabled: true,
      target: { type: "current_home" },
      schedule: { type: "webhook" },
    };
    expect((yield* decodeBotActionRequest(JSON.stringify(request)).pipe(Effect.result))._tag).toBe(
      "Success",
    );
    for (const schedule of [
      { type: "interval", everyMs: 1 },
      {
        type: "webhook",
        signature: { header: "x-signature", encoding: "hex", prefix: "", secret: "secret" },
      },
    ])
      expect(
        (yield* decodeBotActionRequest(JSON.stringify({ ...request, schedule })).pipe(
          Effect.result,
        ))._tag,
      ).toBe("Failure");
  }),
);

it.effect(
  "binds claims atomically to the exact thread, session, digest and run across reconstruction",
  () =>
    Effect.gen(function* () {
      yield* migration;
      const store = yield* makeBotActionStore;
      const request = '{"text":"hello"}';
      const receipt = yield* store.stage({
        threadId: "thread",
        providerSessionId: "session",
        request,
      });
      expect(receipt).toMatch(
        /^workhub-bot-receipt:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      const entry = { receipt, requestSha256: hash(request) };
      const claim = {
        threadId: "thread",
        providerSessionId: "session",
        runId: "run",
        receipts: [entry],
      };
      for (const invalid of [
        { ...claim, threadId: "other" },
        { ...claim, providerSessionId: "other" },
        { ...claim, receipts: [{ ...entry, requestSha256: hash("other") }] },
      ])
        expect((yield* store.claim(invalid).pipe(Effect.result))._tag).toBe("Failure");
      const second = yield* store.stage({
        threadId: "thread",
        providerSessionId: "session",
        request: "second",
      });
      expect(
        (yield* store
          .claim({
            ...claim,
            runId: "rolled-back",
            receipts: [entry, { receipt: second, requestSha256: hash("wrong") }],
          })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      const result = [{ receipt, threadId: "thread", runId: "run", request }];
      expect(yield* store.claim(claim)).toEqual(result);
      expect(yield* store.claim(claim)).toEqual(result);
      expect((yield* store.claim({ ...claim, runId: "other" }).pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      const reconstructed = yield* makeBotActionStore;
      expect(yield* reconstructed.pending({})).toEqual([{ ...result[0], rowid: 1 }]);
      expect(yield* reconstructed.pending({ threadId: "other" })).toEqual([]);
      yield* reconstructed.defer({ receipt, runId: "run", error: "unconfirmed" });
      expect(yield* reconstructed.pending({ afterRowId: 1 })).toEqual([]);
      expect(yield* reconstructed.pending({})).toEqual([{ ...result[0], rowid: 1 }]);
      expect(
        (yield* reconstructed.finish({ receipt, runId: "other", error: null }).pipe(Effect.result))
          ._tag,
      ).toBe("Failure");
      yield* reconstructed.finish({ receipt, runId: "run", error: "failure" });
      yield* reconstructed.finish({ receipt, runId: "run", error: null });
      expect(yield* reconstructed.pending({})).toEqual([]);
      expect(yield* reconstructed.claim(claim)).toEqual([]);
      expect(
        (yield* reconstructed.claim({ ...claim, runId: "other" }).pipe(Effect.result))._tag,
      ).toBe("Failure");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("bounds and expires only unclaimed reservations", () =>
  Effect.gen(function* () {
    yield* migration;
    const store = yield* makeBotActionStore;
    const input = { threadId: "thread", providerSessionId: "session", request: "data" };
    expect(
      (yield* store.stage({ ...input, request: "x".repeat(65_537) }).pipe(Effect.result))._tag,
    ).toBe("Failure");
    const first = yield* store.stage(input);
    let stale = "";
    for (let index = 1; index < 100; index++) stale = yield* store.stage(input);
    expect((yield* store.stage(input).pipe(Effect.result))._tag).toBe("Failure");
    const claimed = yield* store.claim({
      ...input,
      runId: "run",
      receipts: [{ receipt: first, requestSha256: hash(input.request) }],
    });
    yield* TestClock.adjust("24 hours");
    expect(
      (yield* store
        .claim({
          ...input,
          runId: "run",
          receipts: [{ receipt: stale, requestSha256: hash(input.request) }],
        })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    const next = yield* store.stage(input);
    expect(next).not.toBe(first);
    expect(yield* store.pending({})).toEqual([{ ...claimed[0], rowid: 1 }]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
