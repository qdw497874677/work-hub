// @effect-diagnostics nodeBuiltinImport:off -- Exercise the actual filesystem boundary.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Projections from "../orchestration-v2/ProjectionStore.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Terminals from "../terminal/Manager.ts";
import * as Resources from "./proxyResources.ts";

describe("project proxy resources", () => {
  it.live("reads only bounded top-level regular UTF-8 files of the requested project", () =>
    Effect.gen(function* () {
      const temp = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "proxy-resources-")),
      );
      const root = NodePath.join(temp, "project");
      const outside = NodePath.join(temp, "outside");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(root);
        await NodeFSP.mkdir(outside);
        await NodeFSP.writeFile(NodePath.join(root, "text"), "\\".repeat(1025));
        await NodeFSP.writeFile(NodePath.join(root, "plain"), "hello");
        await NodeFSP.writeFile(NodePath.join(root, "binary"), Buffer.from([0, 1]));
        await NodeFSP.writeFile(NodePath.join(root, "controls"), "abc\u0001def");
        await NodeFSP.writeFile(NodePath.join(outside, "secret"), "secret");
        await NodeFSP.symlink(NodePath.join(outside, "secret"), NodePath.join(root, "link"));
      });
      const projectId = ProjectId.make("project");
      const project = {
        id: projectId,
        title: "Project",
        workspaceRoot: root,
        repositoryIdentity: null,
        faviconPath: null,
        defaultModelSelection: null,
        defaultThreadEnvMode: null,
        autoPull: false,
        projectIcon: null,
        scripts: [],
        trackedFolders: [],
        pinnedAt: null,
        archivedAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        deletedAt: null,
      };
      const deps = Layer.mergeAll(
        Layer.mock(Projects.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              id === projectId
                ? Option.some(project)
                : id === "deleted"
                  ? Option.some({ ...project, deletedAt: "2026-01-01T00:00:00.000Z" })
                  : Option.none(),
            ),
        }),
        Layer.mock(Projections.ProjectionStoreV2)({
          getProjectThreadLineage: () =>
            Effect.succeed({
              nodes: Array.from({ length: 9 }, (_, i) => ({
                threadId: ThreadId.make(i === 0 ? "\u0001bad" : `thread-${i}`),
                title: "label\u0001text",
                parentThreadId: null,
                relationship: null,
                sourceUnavailable: false,
                tags: [],
                visibilityParentThreadId: null,
                visibilitySourceUnavailable: false,
                archived: false,
                worktree: false,
                running: false,
                createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
              })),
              nextCursor: ThreadId.make("more"),
            }),
        }),
        Layer.mock(Terminals.TerminalManager)({ listThreadMetadata: () => Effect.succeed([]) }),
      );
      try {
        yield* Effect.gen(function* () {
          const service = yield* Resources.ProxyResources;
          const read = (relativePath: string, id = "project") =>
            service.read({ type: "files.read", projectId: id, relativePath });
          if ((yield* HostProcess.Platform) === "linux") {
            const result = yield* read("text");
            expect(result.ok).toBe(true);
            expect(result.truncated).toBe(true);
            expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(3200);
            expect((yield* read("plain")).text).toBe("hello");
            for (const file of [
              "link",
              "../outside/secret",
              "binary",
              "controls",
              "/etc/passwd",
              "bad\nname",
            ]) {
              expect((yield* read(file)).ok).toBe(false);
            }
            expect((yield* read("text", "missing")).ok).toBe(false);
            expect((yield* read("text", "deleted")).ok).toBe(false);
            const sessions = yield* service.read({ type: "sessions.list", projectId: "project" });
            expect(sessions.truncated).toBe(true);
            expect(sessions.entries).toHaveLength(8);
            expect(sessions.entries?.[0]).toEqual({ id: "thread-1", label: "label text" });
            const terminals = yield* service.read({ type: "terminals.list", projectId: "project" });
            expect(terminals.truncated).toBe(true);
            yield* Effect.promise(async () => {
              await NodeFSP.rename(root, `${root}-old`);
              await NodeFSP.symlink(outside, root);
            });
            expect((yield* read("secret")).ok).toBe(false);
          } else {
            expect((yield* read("text")).error).toContain("unsupported");
          }
        }).pipe(Effect.provide(Resources.layer.pipe(Layer.provide(deps))));
        const unsupported = yield* Effect.gen(function* () {
          const service = yield* Resources.ProxyResources;
          return yield* service.read({
            type: "files.read",
            projectId: "project",
            relativePath: "plain",
          });
        }).pipe(
          Effect.provide(Resources.layer.pipe(Layer.provide(deps))),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        expect(unsupported.error).toContain("unsupported");
      } finally {
        yield* Effect.promise(() => NodeFSP.rm(temp, { recursive: true, force: true }));
      }
    }),
  );
});
