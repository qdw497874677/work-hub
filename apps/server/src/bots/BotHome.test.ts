// @effect-diagnostics nodeBuiltinImport:off - the filesystem fixture creates symbolic links.
import * as NodeFSP from "node:fs/promises";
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
      expect(yield* fs.readFileString(path.join(dir, "AGENTS.md"))).toContain("MEMORY.md");
      expect((yield* fs.stat(path.join(dir, "memory"))).type).toBe("Directory");
      yield* fs.writeFileString(path.join(dir, "SOUL.md"), "personalized");
      yield* home.ensure("bot-1", "different purpose");
      const original = yield* home.read("bot-1", "SOUL.md");
      expect(original.content).toBe("personalized");
      yield* fs.writeFileString(path.join(dir, "SOUL.md"), "external");
      const conflict = yield* Effect.flip(home.save("bot-1", "SOUL.md", "lost", original.revision));
      expect(conflict.reason).toBe("conflict");
      const current = yield* home.read("bot-1", "SOUL.md");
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
