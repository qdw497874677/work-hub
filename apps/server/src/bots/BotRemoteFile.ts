// oxlint-disable effecttsgo/node-builtin-import -- Bound a file descriptor read and publish by exclusive link.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import {
  BOT_REMOTE_FILE_BYTES,
  botRemoteFileMimeType,
  BotError,
  ChatAttachmentId,
  type BotRemoteFile,
  type ChatFileAttachment,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import {
  attachmentFileExtension,
  createDeterministicAttachmentId,
  parseAttachmentFileExtension,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";

export const REMOTE_FILE_TTL_MS = 24 * 60 * 60 * 1000;

const invalid = () =>
  new BotError({ reason: "invalid", detail: "Invalid remote file or content." });
const digest = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

export function validManifest(file: BotRemoteFile) {
  return (
    file.mimeType === botRemoteFileMimeType(file.name) &&
    Number.isSafeInteger(file.sizeBytes) &&
    file.sizeBytes > 0 &&
    file.sizeBytes <= BOT_REMOTE_FILE_BYTES &&
    /^[0-9a-f]{64}$/.test(file.sha256)
  );
}

export function validRemoteContent(file: BotRemoteFile, base64: string) {
  if (!validManifest(file) || base64.length !== Math.ceil(file.sizeBytes / 3) * 4) return false;
  const bytes = Buffer.from(base64, "base64");
  return (
    bytes.length === file.sizeBytes &&
    bytes.toString("base64") === base64 &&
    digest(bytes) === file.sha256
  );
}

async function readBounded(path: string, size: number) {
  if (!(await NodeFSP.lstat(path)).isFile() || size < 1 || size > BOT_REMOTE_FILE_BYTES)
    throw invalid();
  const { constants } = NodeFSP;
  const fd = await NodeFSP.open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size !== size) throw invalid();
    const buffer = Buffer.alloc(size + 1);
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== size) throw invalid();
    return buffer.subarray(0, size);
  } finally {
    await fd.close();
  }
}

export const makeRemoteFiles = Effect.gen(function* () {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const stage = Effect.fn("BotRemoteFile.stage")(function* (attachment: ChatFileAttachment) {
    const mimeType = botRemoteFileMimeType(attachment.name);
    const path = resolveAttachmentPath({ attachmentsDir, attachment });
    if (
      !path ||
      !mimeType ||
      attachment.source ||
      parseThreadSegmentFromAttachmentId(attachment.id) !== PENDING_ATTACHMENT_THREAD_SEGMENT ||
      parseAttachmentFileExtension(attachment.id) !==
        attachmentFileExtension(attachment.name).slice(1)
    )
      return yield* invalid();
    const bytes = yield* Effect.tryPromise({
      try: () => readBounded(path, attachment.sizeBytes),
      catch: invalid,
    });
    const file = {
      name: attachment.name,
      mimeType,
      sizeBytes: bytes.length,
      sha256: digest(bytes),
    };
    if (!validManifest(file)) return yield* invalid();
    return { file, base64: bytes.toString("base64") };
  });
  const destination = Effect.fn("BotRemoteFile.destination")(function* (
    threadId: ThreadId,
    file: BotRemoteFile,
  ) {
    if (!validManifest(file)) return yield* invalid();
    const id = createDeterministicAttachmentId(threadId, file.sha256);
    if (!id) return yield* invalid();
    const attachment: ChatFileAttachment = {
      type: "file",
      id: ChatAttachmentId.make(`${id}-${attachmentFileExtension(file.name).slice(1)}`),
      name: file.name,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
    };
    const path = resolveAttachmentPath({ attachmentsDir, attachment });
    if (!path) return yield* invalid();
    return { attachment, path, temp: `${path}.remote.part` };
  });
  const materialize = Effect.fn("BotRemoteFile.materialize")(function* (
    threadId: ThreadId,
    file: BotRemoteFile,
    base64: string,
  ) {
    if (!validRemoteContent(file, base64)) return yield* invalid();
    const { path, temp, attachment } = yield* destination(threadId, file);
    yield* Effect.tryPromise({
      try: async () => {
        await NodeFSP.mkdir(attachmentsDir, { recursive: true });
        // Admission serializes this request. An interrupted copy may have left its staging link.
        await NodeFSP.rm(temp, { force: true });
        try {
          await NodeFSP.writeFile(temp, Buffer.from(base64, "base64"), { flag: "wx", mode: 0o600 });
          try {
            await NodeFSP.link(temp, path);
          } catch (cause) {
            if (!(cause instanceof Error && "code" in cause && cause.code === "EEXIST"))
              throw cause;
          }
          if (digest(await readBounded(path, file.sizeBytes)) !== file.sha256) throw invalid();
        } finally {
          await NodeFSP.rm(temp, { force: true });
        }
      },
      catch: () =>
        new BotError({ reason: "unavailable", detail: "Could not store remote attachment." }),
    });
    return attachment;
  });
  const discard = Effect.fn("BotRemoteFile.discard")(function* (
    threadId: ThreadId,
    file: BotRemoteFile,
  ) {
    const { path, temp } = yield* destination(threadId, file);
    yield* Effect.tryPromise({
      try: async () => {
        await NodeFSP.rm(temp, { force: true });
        await NodeFSP.rm(path, { force: true });
      },
      catch: () =>
        new BotError({
          reason: "unavailable",
          detail: "Could not clear the unclaimed remote attachment.",
        }),
    });
  });
  return { stage, materialize, discard };
});

export type RemoteFiles = Effect.Success<typeof makeRemoteFiles>;
