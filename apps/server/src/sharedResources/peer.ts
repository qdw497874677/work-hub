// @effect-diagnostics nodeBuiltinImport:off -- SHA-256 binds pages of one registry snapshot.
// @effect-diagnostics globalJsonInEffect:off -- Packet JSON is parsed inside guarded boundaries.
// @effect-diagnostics schemaSyncInEffect:off -- Synchronous decoding runs inside tryPromise.
import * as NodeCrypto from "node:crypto";
import {
  SharedResourceCatalog,
  SharedResourceError,
  SharedResourceProject,
  SharedResourceProjectCommand,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SharedResourceRegistry } from "./Registry.ts";

const PREFIX = "work-hub.shared-resources.v1:";
const MAX_SNAPSHOT = 2 * 1024 * 1024;
const CHUNK = 4096;
const Project = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));
const Request = Schema.Union([
  Schema.Struct({ op: Schema.Literal("stamp") }),
  Schema.Struct({ op: Schema.Literal("catalog") }),
  Schema.Struct({
    op: Schema.Literal("preview"),
    assetId: Schema.String.check(Schema.isMaxLength(96)),
    version: Schema.Int,
  }),
  Schema.Struct({ op: Schema.Literal("project"), projectId: Project }),
  Schema.Struct({ op: Schema.Literal("effective"), projectId: Project }),
  Schema.Struct({
    op: Schema.Literal("edit"),
    projectId: Project,
    command: SharedResourceProjectCommand,
  }),
]);
type Request = typeof Request.Type;
const Envelope = Schema.Struct({
  request: Request,
  offset: Schema.Int,
  hash: Schema.optionalKey(Schema.String),
});
const Item = Schema.Struct({
  assetId: Schema.String,
  name: Schema.String,
  kind: Schema.Literals(["skill", "instruction"]),
  version: Schema.Int,
  body: Schema.String,
});
export const EffectiveSnapshot = Schema.Struct({
  project: SharedResourceProject,
  items: Schema.Array(Item).check(Schema.isMaxLength(32)),
});
export type EffectiveSnapshot = typeof EffectiveSnapshot.Type;
const Reply = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    hash: Schema.String,
    size: Schema.Int,
    data: Schema.String,
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    reason: Schema.Literals(["forbidden", "conflict", "invalid", "not-found", "unavailable"]),
  }),
]);
const decodeEnvelope = Schema.decodeUnknownSync(Envelope);
const decodeReply = Schema.decodeUnknownSync(Reply);
const isSharedResourceError = Schema.is(SharedResourceError);
const strict = { onExcessProperty: "error" } as const;
const failure = (reason: SharedResourceError["reason"] = "unavailable") =>
  new SharedResourceError({ reason, detail: "Shared resources are unavailable." });
const hashOf = (data: Uint8Array) => NodeCrypto.createHash("sha256").update(data).digest("hex");
const MAX_ENTRIES = 32;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const CACHE_LIFETIME_MS = 60_000;
type CachedPage = { bytes: Buffer; digest: string; revision: number; expires: number };

export function createResourcePacketCache() {
  const entries = new Map<string, CachedPage>();
  let retained = 0;
  const instance = NodeCrypto.randomBytes(16).toString("hex");
  const remove = (key: string) => {
    const entry = entries.get(key);
    if (entry) retained -= entry.bytes.length;
    entries.delete(key);
  };
  return {
    instance,
    clear: () => {
      entries.clear();
      retained = 0;
    },
    get: (key: string) => {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expires <= performance.now()) {
        remove(key);
        return undefined;
      }
      entries.delete(key);
      entries.set(key, entry);
      return entry;
    },
    put: (key: string, bytes: Buffer, digest: string, revision: number) => {
      remove(key);
      while (entries.size >= MAX_ENTRIES || retained + bytes.length > MAX_CACHE_BYTES) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) return;
        remove(oldest);
      }
      entries.set(key, { bytes, digest, revision, expires: performance.now() + CACHE_LIFETIME_MS });
      retained += bytes.length;
    },
  };
}

export type ResourcePeer = {
  readonly authorityKey: string;
  readonly catalog: () => Effect.Effect<SharedResourceCatalog, SharedResourceError>;
  readonly preview: (
    assetId: string,
    version: number,
  ) => Effect.Effect<{ readonly body: string }, SharedResourceError>;
  readonly project: (
    projectId: ProjectId,
  ) => Effect.Effect<SharedResourceProject, SharedResourceError>;
  readonly editProject: (
    projectId: ProjectId,
    command: SharedResourceProjectCommand,
  ) => Effect.Effect<SharedResourceProject, SharedResourceError>;
  readonly effective: (
    projectId: ProjectId,
  ) => Effect.Effect<EffectiveSnapshot, SharedResourceError>;
};

export const isResourcePacket = (packet: string) => packet.startsWith(PREFIX);

export const serveResourcePacket = Effect.fn("serveResourcePacket")(
  function* (
    registry: SharedResourceRegistry["Service"],
    sourceId: string,
    packet: string,
    cache: ReturnType<typeof createResourcePacketCache>,
    admitted: () => boolean = () => true,
  ) {
    const parsed = yield* Effect.try({
      try: () => decodeEnvelope(JSON.parse(packet.slice(PREFIX.length)), strict),
      catch: () => failure("invalid"),
    });
    const { request, offset, hash } = parsed;
    if (
      offset < 0 ||
      offset % CHUNK !== 0 ||
      (offset > 0 && !hash) ||
      (request.op === "edit" && offset !== 0)
    )
      return yield* failure("invalid");
    if (!admitted()) return yield* failure("forbidden");
    const target = (projectId: string) => ({ environmentId: sourceId, projectId });
    const revision = request.op === "edit" ? undefined : yield* registry.peerRevision();
    if (!admitted()) return yield* failure("forbidden");
    const key = JSON.stringify([sourceId, request]);
    const cached = request.op === "edit" || request.op === "stamp" ? undefined : cache.get(key);
    if (offset > 0 && (!cached || cached.revision !== revision || cached.digest !== hash))
      return yield* failure();
    if (cached && cached.revision === revision) {
      if (offset >= cached.bytes.length || (hash !== undefined && hash !== cached.digest))
        return yield* failure();
      return JSON.stringify({
        ok: true,
        hash: cached.digest,
        size: cached.bytes.length,
        data: cached.bytes.subarray(offset, offset + CHUNK).toString("base64"),
      });
    }
    const operation: Effect.Effect<unknown, SharedResourceError> =
      request.op === "stamp"
        ? Effect.succeed({ instance: cache.instance, revision })
        : request.op === "catalog"
          ? registry.peerCatalog()
          : request.op === "preview"
            ? registry.peerPreview(request.assetId, request.version)
            : request.op === "project"
              ? registry.peerProject(target(request.projectId))
              : request.op === "effective"
                ? registry.peerResolve(target(request.projectId))
                : registry
                    .peerEditProject(target(request.projectId), request.command)
                    .pipe(Effect.map(({ revision }) => ({ revision })));
    const result = yield* Effect.result(operation);
    if (result._tag === "Failure")
      return JSON.stringify({ ok: false, reason: result.failure.reason });
    if (request.op !== "edit" && (yield* registry.peerRevision()) !== revision)
      return yield* failure();
    if (!admitted()) return yield* failure("forbidden");
    const bytes = Buffer.from(JSON.stringify(result.success));
    const digest = hashOf(bytes);
    if (
      bytes.length > MAX_SNAPSHOT ||
      offset >= bytes.length ||
      (hash !== undefined && hash !== digest) ||
      (request.op === "edit" && bytes.length > CHUNK)
    )
      return JSON.stringify({
        ok: false,
        reason:
          request.op === "effective" && bytes.length > MAX_SNAPSHOT ? "invalid" : "unavailable",
      });
    if (request.op !== "edit" && request.op !== "stamp" && revision !== undefined)
      cache.put(key, bytes, digest, revision);
    return JSON.stringify({
      ok: true,
      hash: digest,
      size: bytes.length,
      data: bytes.subarray(offset, offset + CHUNK).toString("base64"),
    });
  },
  Effect.orElseSucceed(() => JSON.stringify({ ok: false, reason: "invalid" })),
);

export function resourceRequest<A>(
  call: (packet: string) => Promise<string>,
  request: Request,
  schema: Schema.Codec<A, unknown>,
) {
  return Effect.tryPromise({
    try: async () => {
      const chunks: Buffer[] = [];
      let size = 0;
      let digest: string | undefined;
      let offset = 0;
      do {
        const packet =
          PREFIX +
          JSON.stringify({ request, offset, ...(digest === undefined ? {} : { hash: digest }) });
        if (Buffer.byteLength(packet) > 10240) throw failure("invalid");
        const response = await call(packet);
        if (Buffer.byteLength(response) > 10240) throw failure();
        const reply = decodeReply(JSON.parse(response), strict);
        if (!reply.ok) {
          if (request.op === "effective" && reply.reason === "invalid")
            throw new SharedResourceError({
              reason: "invalid",
              detail:
                "The pinned list is invalid or too large; review its versions or reduce its size.",
            });
          throw failure(reply.reason);
        }
        const data = Buffer.from(reply.data, "base64");
        if (
          data.toString("base64") !== reply.data ||
          data.length === 0 ||
          data.length > CHUNK ||
          reply.size <= 0 ||
          reply.size > MAX_SNAPSHOT ||
          !/^[a-f0-9]{64}$/.test(reply.hash) ||
          (digest !== undefined && (digest !== reply.hash || size !== reply.size))
        )
          throw failure();
        digest = reply.hash;
        size = reply.size;
        chunks.push(data);
        offset += data.length;
        if (offset < size && data.length !== CHUNK) throw failure();
        if (offset > size || (request.op === "edit" && offset < size)) throw failure();
      } while (offset < size);
      const bytes = Buffer.concat(chunks);
      if (hashOf(bytes) !== digest || Buffer.from(bytes.toString("utf8")).compare(bytes) !== 0)
        throw failure();
      return Schema.decodeUnknownSync(schema)(JSON.parse(bytes.toString("utf8")), strict);
    },
    catch: (error) => (isSharedResourceError(error) ? error : failure()),
  });
}

export const catalogSchema = SharedResourceCatalog;
export const projectSchema = SharedResourceProject;
export const previewSchema = Schema.Struct({ body: Schema.String });
export const editAckSchema = Schema.Struct({ revision: Schema.Int });
export const stampSchema = Schema.Struct({
  instance: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type ResourceStamp = typeof stampSchema.Type;
