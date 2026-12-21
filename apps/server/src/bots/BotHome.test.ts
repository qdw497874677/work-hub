// oxlint-disable effecttsgo/node-builtin-import -- the filesystem fixture creates symbolic links.
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { makeBotHome } from "./BotHome.ts";

it.layer(NodeServices.layer)("BotHome", (it) => {
  it.effect("preserves existing files and detects external edits and competing saves", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const home = yield* makeBotHome(root);
      const dir = yield* home.ensure("bot-1", "Help with reviews");
      expect(path.isAbsolute(dir)).toBe(true);
      expect(yield* fs.readFileString(path.join(dir, "AGENTS.md"))).toContain("SOUL.md");
      expect(yield* fs.readFileString(path.join(dir, "AGENTS.md"))).not.toContain("MEMORY.md");
      expect((yield* fs.stat(path.join(dir, "memory"))).type).toBe("Directory");
      yield* fs.writeFileString(path.join(dir, "SOUL.md"), "personalized");
      yield* home.ensure("bot-1", "different purpose");
      const original = yield* home.read("bot-1", "SOUL.md");
      expect(original.content).toBe("personalized");
      yield* fs.writeFileString(path.join(dir, "SOUL.md"), "external");
      const conflict = yield* Effect.flip(home.save("bot-1", "SOUL.md", "lost", original.revision));
      expect(conflict.reason).toBe("conflict");
      const current = yield* home.read("bot-1", "SOUL.md");
      expect(current.previous).toEqual(original);
      const other = yield* makeBotHome(root);
      const results = yield* Effect.all(
        [
          Effect.result(home.save("bot-1", "SOUL.md", "first", current.revision)),
          Effect.result(other.save("bot-1", "SOUL.md", "second", current.revision)),
        ],
        { concurrency: "unbounded" },
      );
      expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
      expect(results.filter((result) => result._tag === "Failure")).toHaveLength(1);
      const saved = yield* home.read("bot-1", "SOUL.md");
      expect(saved.previous).toEqual({ content: current.content, revision: current.revision });
      expect(yield* home.save("bot-1", "SOUL.md", saved.content, saved.revision)).toEqual(saved);
      expect(yield* home.read("bot-1", "SOUL.md")).toEqual(saved);
      expect(
        (yield* Effect.flip(home.save("bot-1", "SOUL.md", saved.content, current.revision))).reason,
      ).toBe("conflict");
      const undone = yield* home.save("bot-1", "SOUL.md", current.content, saved.revision);
      expect(undone.previous?.content).toBe(saved.content);
    }),
  );

  it.effect("replays remembered suggestions without duplicating or undoing subsequent edits", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const home = yield* makeBotHome(root);
      const dir = yield* home.ensure("bot-1", "purpose");
      const before = yield* home.read("bot-1", "MEMORY.md");
      yield* home.remember("bot-1", "reviewed", before.revision, "command-1");
      const after = yield* home.read("bot-1", "MEMORY.md");
      expect(after.previous).toEqual(before);
      expect(yield* home.hasRemembered("bot-1", "reviewed", before.revision, "command-1")).toBe(
        true,
      );
      expect(yield* home.hasRemembered("bot-1", "other", before.revision, "command-1")).toBe(false);
      const receipt = path.join(
        dir,
        ".bot-home-receipts",
        NodeCrypto.createHash("sha256").update("command-1").digest("hex"),
      );
      const pending = JSON.parse(yield* fs.readFileString(receipt));
      pending.done = false;
      yield* fs.writeFileString(receipt, JSON.stringify(pending));
      expect(yield* home.hasRemembered("bot-1", "reviewed", before.revision, "command-1")).toBe(
        true,
      );
      expect(JSON.parse(yield* fs.readFileString(receipt)).done).toBe(false);
      const historyFile = path.join(dir, ".bot-home-MEMORY.md.history");
      const validHistory = yield* fs.readFileString(historyFile);
      yield* fs.writeFileString(historyFile, '{"current":"bad","previous":{}}');
      expect(
        (yield* Effect.result(
          home.hasRemembered("bot-1", "reviewed", before.revision, "command-1"),
        ))._tag,
      ).toBe("Failure");
      expect(
        (yield* Effect.result(home.remember("bot-1", "reviewed", before.revision, "command-1")))
          ._tag,
      ).toBe("Failure");
      yield* fs.writeFileString(historyFile, validHistory);
      yield* home.remember("bot-1", "reviewed", before.revision, "command-1");
      expect((yield* home.read("bot-1", "MEMORY.md")).content).toBe(after.content);
      expect(JSON.parse(yield* fs.readFileString(receipt)).done).toBe(true);
      yield* fs.writeFileString(path.join(dir, "MEMORY.md"), "outside edit");
      yield* home.remember("bot-1", "reviewed", before.revision, "command-1");
      const external = yield* home.read("bot-1", "MEMORY.md");
      expect(external.content).toBe("outside edit");
      expect(external.previous?.content).toBe(after.content);
      expect(
        (yield* Effect.flip(home.remember("bot-1", "other", before.revision, "command-2"))).reason,
      ).toBe("conflict");
      expect(
        (yield* Effect.flip(home.remember("bot-1", "other", before.revision, "command-1"))).reason,
      ).toBe("conflict");
      yield* fs.writeFileString(receipt, '{"done":"true"}');
      expect(
        (yield* Effect.result(
          home.hasRemembered("bot-1", "reviewed", before.revision, "command-1"),
        ))._tag,
      ).toBe("Failure");
      expect(
        (yield* Effect.result(home.remember("bot-1", "reviewed", before.revision, "command-1")))
          ._tag,
      ).toBe("Failure");
      yield* fs.writeFileString(
        path.join(dir, ".bot-home-MEMORY.md.history"),
        '{"current":"bad","previous":{}}',
      );
      expect((yield* Effect.result(home.read("bot-1", "MEMORY.md")))._tag).toBe("Failure");
      expect(
        (yield* Effect.result(home.save("bot-1", "MEMORY.md", external.content, external.revision)))
          ._tag,
      ).toBe("Failure");
    }),
  );

  it.effect(
    "rejects traversal, oversized content and symlinks without touching their targets",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const outside = path.join(root, "outside");
        yield* fs.writeFileString(outside, "protected");
        const home = yield* makeBotHome(path.join(root, "homes"));
        expect((yield* Effect.flip(home.ensure("../escape", "x"))).reason).toBe("invalid");
        const dir = yield* home.ensure("safe", "x");
        const before = yield* home.read("safe", "MEMORY.md");
        expect(
          (yield* Effect.flip(
            home.save("safe", "MEMORY.md", "x".repeat(1024 * 1024 + 1), before.revision),
          )).reason,
        ).toBe("invalid");
        yield* Effect.promise(() => NodeFSP.unlink(path.join(dir, "SOUL.md")));
        yield* Effect.promise(() => NodeFSP.symlink(outside, path.join(dir, "SOUL.md")));
        expect((yield* Effect.flip(home.read("safe", "SOUL.md"))).reason).not.toBe("conflict");
        expect((yield* Effect.flip(home.ensure("safe", "x"))).reason).not.toBe("conflict");
        expect(yield* fs.readFileString(outside)).toBe("protected");
        yield* fs.writeFileString(path.join(dir, "MEMORY.md"), "x".repeat(1024 * 1024 + 1));
        expect((yield* Effect.flip(home.read("safe", "MEMORY.md"))).reason).toBe("invalid");
        yield* Effect.promise(() => NodeFSP.symlink(root, path.join(root, "homes", "alias")));
        expect((yield* Effect.flip(home.ensure("alias", "x"))).reason).toBe("invalid");
      }),
  );
});
