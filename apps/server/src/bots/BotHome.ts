// @effect-diagnostics nodeBuiltinImport:off - no-follow file descriptors and atomic replacement are required here.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";

const MAX_BYTES = 1024 * 1024;
type HomeFile = "SOUL.md" | "MEMORY.md";

export class BotHomeError extends Schema.TaggedError<BotHomeError>()("BotHomeError", {
  reason: Schema.Literals(["conflict", "invalid", "io"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Bot home operation failed: ${this.reason}.`;
  }
}

const invalid = () => new BotHomeError({ reason: "invalid" });
const result = (content: string) => ({
  content,
  revision: NodeCrypto.createHash("sha256").update(content, "utf8").digest("hex"),
});
const isMissing = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
const isExists = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";

async function readBounded(file: string): Promise<string> {
  if (!(await NodeFSP.lstat(file)).isFile()) throw invalid();
  const { constants } = NodeFSP;
  const handle = await NodeFSP.open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    if (!(await handle.stat()).isFile()) throw invalid();
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_BYTES) throw invalid();
    const bytes = buffer.subarray(0, offset);
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw invalid();
    }
    return bytes.toString("utf8");
  } finally {
    await handle.close();
  }
}

async function directory(dir: string): Promise<void> {
  try {
    await NodeFSP.mkdir(dir);
  } catch (error) {
    if (!isExists(error)) throw error;
  }
  if (!(await NodeFSP.lstat(dir)).isDirectory()) throw invalid();
}

async function initializeFile(file: string, content: string): Promise<void> {
  try {
    const handle = await NodeFSP.open(file, "wx", 0o600);
    try {
      await handle.writeFile(content, "utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!isExists(error)) throw error;
    await readBounded(file);
  }
}

const isHomeError = Schema.is(BotHomeError);

export const makeBotHome = Effect.fn("makeBotHome")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absoluteRoot = path.resolve(root);

  const run = <A>(botId: string, operation: (dir: string) => Promise<A>) => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$/.test(botId)) return Effect.fail(invalid());
    const dir = path.join(absoluteRoot, botId);
    return withWorkspaceLease(
      dir,
      Effect.tryPromise({
        try: async () => {
          if (!(await NodeFSP.lstat(absoluteRoot)).isDirectory()) throw invalid();
          return operation(dir);
        },
        catch: (cause) => (isHomeError(cause) ? cause : new BotHomeError({ reason: "io", cause })),
      }).pipe(Effect.uninterruptible),
    );
  };

  const assertHome = async (dir: string) => {
    if (!(await NodeFSP.lstat(dir)).isDirectory()) throw invalid();
  };
  const validateFile = (file: HomeFile) => {
    if (file !== "SOUL.md" && file !== "MEMORY.md") throw invalid();
  };

  const ensure = Effect.fn("BotHome.ensure")(function* (botId: string, purpose: string) {
    if (Buffer.byteLength(purpose, "utf8") > MAX_BYTES - 32) return yield* invalid();
    yield* fs
      .makeDirectory(absoluteRoot, { recursive: true })
      .pipe(Effect.mapError((cause) => new BotHomeError({ reason: "io", cause })));
    return yield* run(botId, async (dir) => {
      await directory(dir);
      await directory(path.join(dir, "memory"));
      await initializeFile(path.join(dir, "SOUL.md"), `# Soul\n\n${purpose}\n`);
      await initializeFile(path.join(dir, "MEMORY.md"), "# Memory\n");
      await initializeFile(
        path.join(dir, "AGENTS.md"),
        "# Bot Home\n\nRead SOUL.md for identity and MEMORY.md for long-term memory.\n",
      );
      return dir;
    });
  });

  const read = Effect.fn("BotHome.read")(function* (botId: string, file: HomeFile) {
    return yield* run(botId, async (dir) => {
      validateFile(file);
      await assertHome(dir);
      return result(await readBounded(path.join(dir, file)));
    });
  });

  const save = Effect.fn("BotHome.save")(function* (
    botId: string,
    file: HomeFile,
    content: string,
    expectedRevision: string,
  ) {
    return yield* run(botId, async (dir) => {
      validateFile(file);
      if (
        Buffer.byteLength(content, "utf8") > MAX_BYTES ||
        Buffer.from(content, "utf8").toString("utf8") !== content
      )
        throw invalid();
      await assertHome(dir);
      const target = path.join(dir, file);
      if (result(await readBounded(target)).revision !== expectedRevision) {
        throw new BotHomeError({ reason: "conflict" });
      }
      const temp = path.join(dir, `.bot-home-${NodeCrypto.randomUUID()}.tmp`);
      let created = false;
      try {
        const handle = await NodeFSP.open(temp, "wx", 0o600);
        created = true;
        try {
          await handle.writeFile(content, "utf8");
        } finally {
          await handle.close();
        }
        await NodeFSP.rename(temp, target);
        created = false;
      } finally {
        if (created)
          await NodeFSP.unlink(temp).catch((error: unknown) => {
            if (!isMissing(error)) throw error;
          });
      }
      return result(content);
    });
  });

  return { ensure, read, save };
});
