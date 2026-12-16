// @effect-diagnostics nodeBuiltinImport:off - no-follow file descriptors and atomic replacement are required here.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { BotHomeFile } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
const SnapshotSchema = Schema.Struct({ content: Schema.String, revision: Schema.String });
const HistorySchema = Schema.Struct({
  current: Schema.String,
  currentContent: Schema.optionalKey(Schema.String),
  previous: Schema.optionalKey(SnapshotSchema),
});
const isHistory = Schema.is(HistorySchema);
const ReceiptSchema = Schema.Struct({
  revision: Schema.String,
  textHash: Schema.String,
  next: Schema.String,
  done: Schema.Boolean,
});
const isReceipt = Schema.is(ReceiptSchema);
const validReceipt = (receipt: Schema.Schema.Type<typeof ReceiptSchema>) =>
  [receipt.revision, receipt.textHash, receipt.next].every((value) =>
    /^[0-9a-f]{64}$/.test(value),
  ) && receipt.revision !== receipt.next;
const appendMemory = (content: string, text: string) =>
  `${content}${content.endsWith("\n") || content === "" ? "" : "\n"}${text}\n`;

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readBounded(file, 12 * MAX_BYTES)) as T;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

async function replaceFile(file: string, content: string, syncDirectory: boolean): Promise<void> {
  const temp = `${file}.${NodeCrypto.randomUUID()}.tmp`;
  let created = false;
  try {
    const handle = await NodeFSP.open(temp, "wx", 0o600);
    created = true;
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await NodeFSP.rename(temp, file);
    created = false;
    if (syncDirectory) {
      const dir = await NodeFSP.open(NodePath.dirname(file), "r");
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    }
  } finally {
    if (created)
      await NodeFSP.unlink(temp).catch((error: unknown) => {
        if (!isMissing(error)) throw error;
      });
  }
}
const isMissing = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
const isExists = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";

async function readBounded(file: string, maxBytes = MAX_BYTES): Promise<string> {
  if (!(await NodeFSP.lstat(file)).isFile()) throw invalid();
  const { constants } = NodeFSP;
  const handle = await NodeFSP.open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    if (!(await handle.stat()).isFile()) throw invalid();
    const buffer = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) throw invalid();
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
  const platform = yield* HostProcess.Platform;
  const absoluteRoot = path.resolve(root);
  const replace = (file: string, content: string) =>
    replaceFile(file, content, platform !== "win32");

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
        "# Bot Home\n\nRead SOUL.md for identity.\n",
      );
      return dir;
    });
  });

  const readHistory = async (
    dir: string,
    file: HomeFile,
    current: ReturnType<typeof result>,
  ): Promise<BotHomeFile> => {
    const historyFile = path.join(dir, `.bot-home-${file}.history`);
    const history = await readJson<unknown>(historyFile);
    if (history !== undefined && !isHistory(history)) throw invalid();
    if (
      history?.currentContent !== undefined &&
      result(history.currentContent).revision !== history.current
    )
      throw invalid();
    if (
      history?.previous !== undefined &&
      result(history.previous.content).revision !== history.previous.revision
    )
      throw invalid();
    if (history?.current === current.revision) {
      return history.previous ? { ...current, previous: history.previous } : current;
    }
    if (history?.previous?.revision === current.revision) return current;
    const previous =
      history?.currentContent === undefined ? undefined : result(history.currentContent);
    await replace(
      historyFile,
      JSON.stringify({
        current: current.revision,
        currentContent: current.content,
        ...(previous ? { previous } : {}),
      }),
    );
    return previous ? { ...current, previous } : current;
  };

  const read = Effect.fn("BotHome.read")(function* (botId: string, file: HomeFile) {
    return yield* run(botId, async (dir) => {
      validateFile(file);
      await assertHome(dir);
      const current = result(await readBounded(path.join(dir, file)));
      return readHistory(dir, file, current);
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
      const previous = result(await readBounded(target));
      if (previous.revision !== expectedRevision) {
        throw new BotHomeError({ reason: "conflict" });
      }
      if (previous.content === content) return readHistory(dir, file, previous);
      const current = result(content);
      await replace(
        path.join(dir, `.bot-home-${file}.history`),
        JSON.stringify({ current: current.revision, currentContent: current.content, previous }),
      );
      if (result(await readBounded(target)).revision !== expectedRevision)
        throw new BotHomeError({ reason: "conflict" });
      await replace(target, content);
      return { ...current, previous };
    });
  });

  const remember = Effect.fn("BotHome.remember")(function* (
    botId: string,
    text: string,
    revision: string,
    commandId: string,
  ) {
    return yield* run(botId, async (dir) => {
      await assertHome(dir);
      const target = path.join(dir, "MEMORY.md");
      const receipts = path.join(dir, ".bot-home-receipts");
      await directory(receipts);
      const receiptFile = path.join(
        receipts,
        NodeCrypto.createHash("sha256").update(commandId).digest("hex"),
      );
      const textHash = result(text).revision;
      const receipt = await readJson<unknown>(receiptFile);
      if (receipt !== undefined && (!isReceipt(receipt) || !validReceipt(receipt))) throw invalid();
      if (receipt && (receipt.revision !== revision || receipt.textHash !== textHash))
        throw new BotHomeError({ reason: "conflict" });
      if (receipt?.done) return;
      const previous = result(await readBounded(target));
      if (receipt && previous.revision === receipt.next) {
        const history = await readJson<unknown>(path.join(dir, ".bot-home-MEMORY.md.history"));
        if (
          !isHistory(history) ||
          history.current !== receipt.next ||
          history.previous === undefined ||
          history.previous.revision !== revision ||
          result(history.previous.content).revision !== revision ||
          result(appendMemory(history.previous.content, text)).revision !== receipt.next
        )
          throw invalid();
        await replace(receiptFile, JSON.stringify({ ...receipt, done: true }));
        return;
      }
      if (previous.revision !== revision) throw new BotHomeError({ reason: "conflict" });
      const content = appendMemory(previous.content, text);
      if (
        Buffer.byteLength(content, "utf8") > MAX_BYTES ||
        Buffer.from(content, "utf8").toString("utf8") !== content
      )
        throw invalid();
      const current = result(content);
      const pending = { revision, textHash, next: current.revision, done: false };
      await replace(receiptFile, JSON.stringify(pending));
      await replace(
        path.join(dir, ".bot-home-MEMORY.md.history"),
        JSON.stringify({ current: current.revision, currentContent: current.content, previous }),
      );
      if (result(await readBounded(target)).revision !== revision)
        throw new BotHomeError({ reason: "conflict" });
      await replace(target, content);
      await replace(receiptFile, JSON.stringify({ ...pending, done: true }));
    });
  });
  const hasRemembered = Effect.fn("BotHome.hasRemembered")(function* (
    botId: string,
    text: string,
    revision: string,
    commandId: string,
  ) {
    return yield* run(botId, async (dir) => {
      await assertHome(dir);
      const receiptFile = path.join(
        dir,
        ".bot-home-receipts",
        NodeCrypto.createHash("sha256").update(commandId).digest("hex"),
      );
      const receipt = await readJson<unknown>(receiptFile);
      if (receipt === undefined) return false;
      if (!isReceipt(receipt) || !validReceipt(receipt)) throw invalid();
      if (receipt.revision !== revision || receipt.textHash !== result(text).revision) return false;
      if (receipt.done) return true;
      const current = result(await readBounded(path.join(dir, "MEMORY.md")));
      if (current.revision !== receipt.next) return false;
      const history = await readJson<unknown>(path.join(dir, ".bot-home-MEMORY.md.history"));
      if (!isHistory(history) || history.previous === undefined) throw invalid();
      if (
        history.current !== receipt.next ||
        history.previous.revision !== revision ||
        result(history.previous.content).revision !== revision ||
        result(appendMemory(history.previous.content, text)).revision !== receipt.next
      )
        throw invalid();
      return true;
    });
  });
  return { ensure, read, save, remember, hasRemembered };
});
