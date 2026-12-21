// oxlint-disable-next-line effecttsgo/node-builtin-import -- These fixtures exercise real filesystem links and conflicts in an isolated temporary root.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The native filesystem fixtures construct host paths.
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../config.ts";
import { SkillPackages, layer, layerForRoots } from "./SkillPackages.ts";
import type { SkillPackageBundle, SkillPackageCommand } from "@t3tools/contracts";

function bundle(text: string): SkillPackageBundle {
  return {
    kind: "bundle",
    files: [
      {
        path: "SKILL.md",
        data: Buffer.from(`---\nname: example\ndescription: Example skill\n---\n${text}`).toString(
          "base64",
        ),
      },
      { path: "scripts/run.sh", data: Buffer.from("echo hello").toString("base64") },
    ],
  };
}

async function setup() {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "workhub-skills-test-"));
  const skills = NodePath.join(root, "home", ".agents", "skills");
  const metadata = NodePath.join(root, "state");
  const layer = layerForRoots(skills, metadata);
  const execute = (command: SkillPackageCommand) =>
    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The fixture drives a Promise API with an isolated service layer.
    Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* SkillPackages;
        return yield* service.execute(command);
      }).pipe(Effect.provide(layer)),
    );
  const list = () =>
    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The isolated Promise fixture drives a service layer.
    Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* SkillPackages;
        return yield* service.list;
      }).pipe(Effect.provide(layer)),
    );
  return {
    root,
    skills,
    metadata,
    execute,
    list,
    cleanup: () => NodeFSP.rm(root, { recursive: true, force: true }),
  };
}

describe("SkillPackages", () => {
  it("imports complete packages, checks versions, exports, rolls back and reinstalls", async () => {
    const test = await setup();
    try {
      const first = bundle("first");
      const second = bundle("second");
      expect(await test.list()).toEqual([]);
      await expect(NodeFSP.stat(test.metadata)).rejects.toThrow();
      await expect(NodeFSP.stat(test.skills)).rejects.toThrow();
      const preview = await test.execute({ type: "preview", source: first });
      await expect(
        test.execute({ type: "install", source: second, version: preview.skill.version }),
      ).rejects.toThrow();
      const installed = await test.execute({
        type: "install",
        source: first,
        version: preview.skill.version,
      });
      expect(
        await NodeFSP.readFile(NodePath.join(test.skills, "example", "scripts", "run.sh"), "utf8"),
      ).toBe("echo hello");
      const preview2 = await test.execute({ type: "preview", source: second });
      const updated = await test.execute({
        type: "install",
        source: second,
        version: preview2.skill.version,
        expectedVersion: installed.skill.version,
      });
      expect(updated.skill.previousVersion).toBe(installed.skill.version);
      const reinstalled = await test.execute({
        type: "install",
        source: second,
        version: updated.skill.version,
        expectedVersion: updated.skill.version,
      });
      expect(reinstalled.skill.previousVersion).toBe(installed.skill.version);
      const exported = await test.execute({
        type: "export",
        name: "example",
        expectedVersion: updated.skill.version,
      });
      expect(exported.bundle).toEqual(second);
      const rolled = await test.execute({
        type: "rollback",
        name: "example",
        expectedVersion: updated.skill.version,
      });
      expect(rolled.skill.version).toBe(installed.skill.version);
      await test.execute({
        type: "uninstall",
        name: "example",
        expectedVersion: rolled.skill.version,
      });
      await expect(NodeFSP.stat(NodePath.join(test.skills, "example"))).rejects.toThrow();
      await test.execute({
        type: "reinstall",
        name: "example",
        expectedVersion: rolled.skill.version,
      });
      expect(
        await NodeFSP.readFile(NodePath.join(test.skills, "example", "SKILL.md"), "utf8"),
      ).toContain("first");
    } finally {
      await test.cleanup();
    }
  });

  it("rejects unsafe paths, links and changes to managed or unmanaged files", async () => {
    const test = await setup();
    try {
      const source = bundle("first");
      await expect(
        test.execute({ type: "export", name: "../escape", expectedVersion: "anything" }),
      ).rejects.toThrow();
      await expect(
        test.execute({
          type: "preview",
          source: { kind: "bundle", files: [...source.files, { path: "../escape", data: "" }] },
        }),
      ).rejects.toThrow();
      await expect(
        test.execute({
          type: "preview",
          source: {
            kind: "bundle",
            files: [
              ...source.files,
              { path: "huge", data: Buffer.alloc(2 * 1024 * 1024).toString("base64") },
            ],
          },
        }),
      ).rejects.toThrow();
      const sourceDir = NodePath.join(test.root, "source");
      await NodeFSP.mkdir(sourceDir);
      await NodeFSP.symlink(NodePath.join(test.root, "outside"), NodePath.join(sourceDir, "link"));
      await expect(
        test.execute({ type: "preview", source: { kind: "directory", path: sourceDir } }),
      ).rejects.toThrow();
      const preview = await test.execute({ type: "preview", source });
      const target = NodePath.join(test.skills, "example");
      await NodeFSP.mkdir(target);
      await NodeFSP.writeFile(NodePath.join(target, "unmanaged"), "keep");
      await expect(
        test.execute({ type: "install", source, version: preview.skill.version }),
      ).rejects.toThrow();
      expect(await NodeFSP.readFile(NodePath.join(target, "unmanaged"), "utf8")).toBe("keep");
      await NodeFSP.rm(target, { recursive: true });
      await test.execute({ type: "install", source, version: preview.skill.version });
      await NodeFSP.mkdir(NodePath.join(target, "unexpected"));
      await expect(
        test.execute({
          type: "uninstall",
          name: "example",
          expectedVersion: preview.skill.version,
        }),
      ).rejects.toThrow();
      await NodeFSP.rmdir(NodePath.join(target, "unexpected"));
      await NodeFSP.writeFile(NodePath.join(target, "extra"), "keep");
      await expect(
        test.execute({
          type: "uninstall",
          name: "example",
          expectedVersion: preview.skill.version,
        }),
      ).rejects.toThrow();
      expect(await NodeFSP.readFile(NodePath.join(target, "extra"), "utf8")).toBe("keep");
    } finally {
      await test.cleanup();
    }
  });

  it("preserves executable files, detects mode edits and rejects an existing cross-process lock", async () => {
    const test = await setup();
    try {
      const sourceDir = NodePath.join(test.root, "source");
      await NodeFSP.mkdir(sourceDir);
      await NodeFSP.writeFile(
        NodePath.join(sourceDir, "SKILL.md"),
        Buffer.from(bundle("first").files[0]!.data, "base64"),
      );
      await NodeFSP.writeFile(NodePath.join(sourceDir, "run.sh"), "echo hello");
      if (HostProcess.Platform.defaultValue() !== "win32")
        await NodeFSP.chmod(NodePath.join(sourceDir, "run.sh"), 0o755);
      const source = { kind: "directory" as const, path: sourceDir };
      const preview = await test.execute({ type: "preview", source });
      expect(preview.skill.installationPath).toBe(NodePath.join(test.skills, "example"));
      const lock = NodePath.join(NodePath.dirname(test.skills), ".skills.work-hub.lock");
      await NodeFSP.mkdir(lock);
      await expect(
        test.execute({ type: "install", source, version: preview.skill.version }),
      ).rejects.toThrow("locked");
      await NodeFSP.rmdir(lock);
      await test.execute({ type: "install", source, version: preview.skill.version });
      const target = NodePath.join(test.skills, "example", "run.sh");
      const exported = await test.execute({
        type: "export",
        name: "example",
        expectedVersion: preview.skill.version,
      });
      if (HostProcess.Platform.defaultValue() !== "win32") {
        expect((await NodeFSP.stat(target)).mode & 0o777).toBe(0o700);
        expect(exported.bundle?.files.find((file) => file.path === "run.sh")?.executable).toBe(
          true,
        );
        await NodeFSP.chmod(target, 0o600);
        await expect(
          test.execute({
            type: "uninstall",
            name: "example",
            expectedVersion: preview.skill.version,
          }),
        ).rejects.toThrow();
        expect(await NodeFSP.readFile(target, "utf8")).toBe("echo hello");
      }
      const metadataPath = NodePath.join(test.metadata, "example.json");
      const saved = await NodeFSP.readFile(metadataPath, "utf8");
      const record = JSON.parse(saved);
      record.installationPath = NodePath.join(test.root, "other");
      await NodeFSP.writeFile(metadataPath, JSON.stringify(record));
      await expect(
        test.execute({ type: "export", name: "example", expectedVersion: preview.skill.version }),
      ).rejects.toThrow();
      await NodeFSP.writeFile(metadataPath, saved);
      expect((await NodeFSP.readdir(test.skills)).sort()).toEqual(["example"]);
    } finally {
      await test.cleanup();
    }
  });

  it.effect("uses the configured isolated state directory for installed skills", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const service = yield* SkillPackages;
      const preview = yield* service.execute({ type: "preview", source: bundle("isolated") });
      expect(preview.skill.installationPath).toBe(
        NodePath.join(config.stateDir, "skills", "example"),
      );
      yield* service.execute({
        type: "install",
        source: bundle("isolated"),
        version: preview.skill.version,
      });
      expect((yield* service.list)[0]?.installationPath).toBe(preview.skill.installationPath);
    }).pipe(
      Effect.provide(
        layer.pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "skill-packages-config-" }),
          ),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
  );
});
