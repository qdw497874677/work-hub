import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import * as LocalEnrollment from "../personalNetwork/localEnrollment.ts";
import { personalNetworkCommand, readBundle } from "./personalNetwork.ts";

const layer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  TestConsole.layer,
);
const runCli = (args: readonly string[]) =>
  Command.runWith(personalNetworkCommand, { version: "0.0.0" })(args);

it.effect("bounds bundle input and rejects non-files", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "work-hub-network-cli-" });
    const file = path.join(dir, "bundle.json");
    yield* fs.writeFileString(file, "public bundle");
    assert.strictEqual(yield* readBundle(file), "public bundle");
    yield* fs.writeFileString(file, "x".repeat(64 * 1024 + 1));
    assert.include(String(yield* readBundle(file).pipe(Effect.flip)), "64 KiB");
    assert.include(String(yield* readBundle(dir).pipe(Effect.flip)), "regular file");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refuses an existing output before changing enrollment", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "work-hub-network-cli-" });
    const out = path.join(dir, "invite.json");
    yield* fs.writeFileString(out, "keep this");
    using action = vi.spyOn(LocalEnrollment, "runEnrollmentAction");
    yield* runCli([
      "invite",
      "--member-id",
      "member-1",
      "--dialer",
      "member",
      "--host",
      "gateway.example",
      "--port",
      "12345",
      "--out",
      out,
      "--base-dir",
      dir,
    ]).pipe(Effect.flip);
    assert.strictEqual(yield* fs.readFileString(out), "keep this");
    assert.strictEqual(action.mock.calls.length, 0);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("requires an independently supplied pin and complete listener options", () =>
  Effect.gen(function* () {
    using action = vi.spyOn(LocalEnrollment, "runEnrollmentAction");
    yield* runCli(["request", "--from", "bundle.json", "--out", "request.json"]).pipe(Effect.flip);
    const failure = yield* runCli(["init", "--role", "member", "--listen-host", "127.0.0.1"]).pipe(
      Effect.flip,
    );
    assert.include(String(failure), "both --listen-host and --listen-port");
    assert.strictEqual(action.mock.calls.length, 0);
  }).pipe(Effect.provide(layer)),
);

it.effect("passes the file contents and separate peer fingerprint to request", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "work-hub-network-cli-" });
    const input = path.join(dir, "invite.json");
    const output = path.join(dir, "request.json");
    yield* fs.writeFileString(input, "public invitation");
    const pin = "a".repeat(43);
    using action = vi.spyOn(LocalEnrollment, "runEnrollmentAction").mockReturnValue(
      Effect.succeed({
        id: "member",
        role: "member",
        pin,
        enabled: false,
        peerIds: [],
        bundle: "public request",
      }),
    );
    yield* runCli([
      "request",
      "--from",
      input,
      "--expected-pin",
      pin,
      "--out",
      output,
      "--base-dir",
      dir,
    ]);
    assert.deepStrictEqual(action.mock.calls[0]?.[1], {
      type: "request",
      bundle: "public invitation",
      expectedPeerPin: pin,
    });
    assert.strictEqual(yield* fs.readFileString(output), "public request");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
