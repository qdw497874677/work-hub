// oxlint-disable effecttsgo/node-builtin-import -- Atomic publication of bounded attachment bytes is a filesystem boundary.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import {
  BotError,
  ChatAttachmentId,
  botRemoteFileMimeType,
  type ChatAttachment,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  attachmentFileExtension,
  createDeterministicAttachmentId,
  resolveAttachmentPath,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import type { ChannelMessage } from "./ChannelTransport.ts";

const invalid = () => new BotError({ reason: "invalid", detail: "Invalid message attachment." });
const unavailable = () =>
  new BotError({ reason: "unavailable", detail: "Could not store message attachment." });
const maxBytes = 2 * 1024 * 1024;
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

function imageType(bytes: Uint8Array) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return { name: "image.png", mimeType: "image/png" };
  if (b.length >= 3 && b[0] === 255 && b[1] === 216 && b[2] === 255)
    return { name: "image.jpg", mimeType: "image/jpeg" };
  if (b.length >= 6 && ["GIF87a", "GIF89a"].includes(b.toString("ascii", 0, 6)))
    return { name: "image.gif", mimeType: "image/gif" };
  if (
    b.length >= 12 &&
    b.toString("ascii", 0, 4) === "RIFF" &&
    b.toString("ascii", 8, 12) === "WEBP"
  )
    return { name: "image.webp", mimeType: "image/webp" };
  return undefined;
}

export const makeChannelMedia = Effect.gen(function* () {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const publish = Effect.fn("ChannelMedia.publish")(function* (
    thread: ThreadId,
    key: string,
    media: NonNullable<ChannelMessage["media"]>,
    bytes: Uint8Array,
  ) {
    if (!key || key.length > 256 || !bytes.length || bytes.length > maxBytes)
      return yield* invalid();
    const image = media.kind === "image" ? imageType(bytes) : undefined;
    const mimeType = media.kind === "image" ? image?.mimeType : botRemoteFileMimeType(media.name);
    const name = media.kind === "image" ? image?.name : media.name;
    if (!mimeType || !name) return yield* invalid();
    if (
      mimeType === "application/pdf" &&
      Buffer.from(bytes.subarray(0, 5)).toString("ascii") !== "%PDF-"
    )
      return yield* invalid();
    if (mimeType.startsWith("text/") || mimeType === "application/json") {
      const text = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        catch: invalid,
      });
      if (text.includes("\0")) return yield* invalid();
      if (mimeType === "application/json") yield* decodeJson(text).pipe(Effect.mapError(invalid));
    }
    const baseId = createDeterministicAttachmentId(thread, key);
    if (!baseId) return yield* invalid();
    const attachment: ChatAttachment = {
      type: media.kind,
      id: ChatAttachmentId.make(`${baseId}-${attachmentFileExtension(name).slice(1)}`),
      name,
      mimeType,
      sizeBytes: bytes.length,
    };
    const path = resolveAttachmentPath({ attachmentsDir, attachment });
    if (!path) return yield* invalid();
    yield* Effect.tryPromise({
      try: async () => {
        await NodeFSP.mkdir(attachmentsDir, { recursive: true });
        const temp = `${path}.${NodeCrypto.randomUUID()}.part`;
        try {
          await NodeFSP.writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
          try {
            await NodeFSP.link(temp, path);
          } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "EEXIST"))
              throw error;
          }
          const stat = await NodeFSP.lstat(path);
          if (!stat.isFile() || stat.size !== bytes.length)
            throw new Error("Invalid existing attachment");
          const fd = await NodeFSP.open(
            path,
            NodeFSP.constants.O_RDONLY | (NodeFSP.constants.O_NOFOLLOW ?? 0),
          );
          try {
            const stored = await fd.readFile();
            if (!stored.equals(Buffer.from(bytes))) throw new Error("Conflicting attachment");
          } finally {
            await fd.close();
          }
        } finally {
          await NodeFSP.rm(temp, { force: true });
        }
      },
      catch: unavailable,
    }).pipe(Effect.uninterruptible);
    return attachment;
  });
  const discard = Effect.fn("ChannelMedia.discard")(function* (attachment: ChatAttachment) {
    const path = resolveAttachmentPath({ attachmentsDir, attachment });
    if (!path) return yield* invalid();
    yield* Effect.tryPromise({ try: () => NodeFSP.rm(path, { force: true }), catch: unavailable });
  });
  return { publish, discard };
});
