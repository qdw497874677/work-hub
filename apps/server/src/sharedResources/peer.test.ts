import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { ProjectId } from "@t3tools/contracts";
import { makeMemberCache } from "./MemberCache.ts";
import { editAckSchema, projectSchema, resourceRequest, serveResourcePacket } from "./peer.ts";
import type { SharedResourceRegistry } from "./Registry.ts";

const projectId = ProjectId.make("project");
const project = {
  target: { environmentId: "member", projectId },
  revision: 1,
  listId: null,
  listRevision: 0,
  pins: Array.from({ length: 32 }, (_, index) => ({
    assetId: `asset-${index}-${"x".repeat(80)}`,
    version: 1,
  })),
  canEdit: true,
};

describe("shared resource peer", () => {
  it.effect(
    "binds edits to the authenticated member and returns a compact acknowledgement without replaying the write",
    () =>
      Effect.gen(function* () {
        const edit = vi.fn((_target: { environmentId: string; projectId: string }) =>
          Effect.succeed(project),
        );
        const read = vi.fn(() => Effect.succeed(project));
        const registry = {
          peerEditProject: edit,
          peerProject: read,
        } as unknown as SharedResourceRegistry["Service"];
        // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The simulated carrier callback requires a Promise.
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        const call = (packet: string) => run(serveResourcePacket(registry, "member", packet));
        const ack = yield* resourceRequest(
          call,
          { op: "edit", projectId, command: { type: "setPins", expectedRevision: 0, pins: [] } },
          editAckSchema,
        );
        expect(ack.revision).toBe(1);
        expect(edit).toHaveBeenCalledOnce();
        expect(edit.mock.calls[0]?.[0]).toEqual({ environmentId: "member", projectId });
        const result = yield* resourceRequest(call, { op: "project", projectId }, projectSchema);
        expect(result).toEqual(project);
        expect(read).toHaveBeenCalledOnce();
      }),
  );

  it.effect("does not replay an edit after an ambiguous lost acknowledgement", () =>
    Effect.gen(function* () {
      const edit = vi.fn(() => Effect.succeed(project));
      const registry = { peerEditProject: edit } as unknown as SharedResourceRegistry["Service"];
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The simulated carrier callback requires a Promise.
      const run = Effect.runPromiseWith(yield* Effect.context<never>());
      const call = async (packet: string) => {
        await run(serveResourcePacket(registry, "member", packet));
        throw new Error("response lost");
      };
      const result = yield* Effect.result(
        resourceRequest(
          call,
          { op: "edit", projectId, command: { type: "setPins", expectedRevision: 0, pins: [] } },
          editAckSchema,
        ),
      );
      expect(result._tag).toBe("Failure");
      expect(edit).toHaveBeenCalledOnce();
    }),
  );

  it.effect(
    "persists invalidation after an online denial so the former offline snapshot is not reused",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const cache = yield* makeMemberCache;
        const snapshot = { project, items: [] };
        yield* cache.save(dir, "pin", "member", projectId, snapshot);
        expect((yield* cache.read(dir, "pin", "member", projectId)).status).toBe("cached");
        yield* cache.invalidate(dir, "pin", "member", projectId);
        const restarted = yield* makeMemberCache;
        expect((yield* restarted.read(dir, "pin", "member", projectId)).status).toBe("invalid");
        yield* cache.save(dir, "pin", "member", projectId, snapshot);
        yield* cache.invalidateAuthority(dir, "pin", "member");
        expect((yield* restarted.read(dir, "pin", "member", projectId)).status).toBe("invalid");
        expect((yield* restarted.read(dir, "other-pin", "member", projectId)).status).toBe(
          "missing",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
