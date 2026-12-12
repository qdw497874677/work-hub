// @effect-diagnostics nodeBuiltinImport:off -- Cache filenames do not expose project or authority identifiers.
// @effect-diagnostics globalJsonInEffect:off -- Cache parsing and encoding are guarded by Effect boundaries.
// @effect-diagnostics schemaSyncInEffect:off -- Cache decoding errors are caught and invalidate the entry.
import * as NodeCrypto from "node:crypto";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { EffectiveSnapshot, stampSchema, type ResourceStamp } from "./peer.ts";

const decodeSnapshot = Schema.decodeUnknownSync(EffectiveSnapshot);
const decodeStamp = Schema.decodeUnknownSync(stampSchema);

export const makeMemberCache = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const context =
    yield* Effect.context<Effect.Services<ReturnType<typeof writeFileStringAtomically>>>();
  const keyPath = (
    stateDir: string,
    gatewayPin: string,
    memberId: string,
    projectId: string | null | undefined,
  ) => {
    const key = NodeCrypto.createHash("sha256")
      .update(
        JSON.stringify([
          gatewayPin,
          memberId,
          projectId === null
            ? ["authority"]
            : projectId === undefined
              ? ["stamp"]
              : ["project", projectId],
        ]),
      )
      .digest("hex");
    return path.join(stateDir, "shared-resource-cache", `${key}.json`);
  };
  const write = (filePath: string, contents: string) =>
    writeFileStringAtomically({ filePath, contents }).pipe(Effect.provide(context));
  const generationPath = (stateDir: string, pin: string, member: string) =>
    keyPath(stateDir, pin, member, null);
  const generation = Effect.fn("SharedResourceMemberCache.generation")(function* (
    stateDir: string,
    pin: string,
    member: string,
  ) {
    const file = generationPath(stateDir, pin, member);
    if (!(yield* fs.exists(file))) return "0";
    const value = yield* fs.readFileString(file);
    if (!/^[a-f0-9]{32}$/.test(value)) return yield* Effect.fail("invalid generation");
    return value;
  });
  return {
    hasAuthorityMarker: Effect.fn("SharedResourceMemberCache.hasAuthorityMarker")(function* (
      stateDir: string,
      pin: string,
      member: string,
    ) {
      return (
        (yield* fs.exists(generationPath(stateDir, pin, member))) ||
        (yield* fs.exists(keyPath(stateDir, pin, member, undefined)))
      );
    }),
    readStamp: Effect.fn("SharedResourceMemberCache.readStamp")(
      function* (stateDir: string, pin: string, member: string) {
        const file = keyPath(stateDir, pin, member, undefined);
        if (!(yield* fs.exists(file))) return null;
        return decodeStamp(JSON.parse(yield* fs.readFileString(file)), {
          onExcessProperty: "error",
        });
      },
      Effect.orElseSucceed(() => null),
    ),
    saveStamp: (stateDir: string, pin: string, member: string, stamp: ResourceStamp) =>
      write(keyPath(stateDir, pin, member, undefined), JSON.stringify(stamp)),
    invalidateAuthority: (stateDir: string, pin: string, member: string) =>
      write(generationPath(stateDir, pin, member), NodeCrypto.randomBytes(16).toString("hex")),
    invalidate: (stateDir: string, pin: string, member: string, project: string) =>
      write(keyPath(stateDir, pin, member, project), "null"),
    save: Effect.fn("SharedResourceMemberCache.save")(function* (
      stateDir: string,
      pin: string,
      member: string,
      project: string,
      value: EffectiveSnapshot,
    ) {
      const epoch = yield* generation(stateDir, pin, member);
      yield* write(keyPath(stateDir, pin, member, project), JSON.stringify({ epoch, value }));
    }),
    read: Effect.fn("SharedResourceMemberCache.read")(
      function* (stateDir: string, pin: string, member: string, project: string) {
        const file = keyPath(stateDir, pin, member, project);
        if (!(yield* fs.exists(file))) return { status: "missing" as const };
        const info = yield* fs.stat(file);
        if (info.size > 2 * 1024 * 1024) return { status: "invalid" as const };
        const epoch = yield* generation(stateDir, pin, member);
        const wrapped: unknown = JSON.parse(yield* fs.readFileString(file));
        if (
          !wrapped ||
          typeof wrapped !== "object" ||
          !("epoch" in wrapped) ||
          !("value" in wrapped) ||
          wrapped.epoch !== epoch
        )
          return { status: "invalid" as const };
        const value = decodeSnapshot(wrapped.value, {
          onExcessProperty: "error",
        });
        return value.project.target.environmentId === member &&
          value.project.target.projectId === project
          ? { status: "cached" as const, value }
          : { status: "invalid" as const };
      },
      Effect.orElseSucceed(() => ({ status: "invalid" as const })),
    ),
  };
});
