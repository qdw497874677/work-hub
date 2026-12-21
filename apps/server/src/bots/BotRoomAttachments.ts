// oxlint-disable effecttsgo/node-builtin-import -- exclusive atomic publication is a filesystem boundary.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  BotError,
  ChatAttachmentId,
  getProviderAttachmentLimitError,
  type ChatAttachment,
} from "@t3tools/contracts";
import { isSvgAttachment } from "@t3tools/shared/image";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";

import {
  createDeterministicAttachmentId,
  parseAttachmentFileExtension,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPath,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";

const ROOM_SEGMENT = "bot-room-post";
const invalid = (detail: string) => new BotError({ reason: "invalid", detail });
const copyKey = (key: string, index: number, attachmentId: string) =>
  JSON.stringify([key, index, attachmentId]);

export const makeBotRoomAttachments = Effect.fn("BotRoomAttachments.make")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const documents = yield* DocumentText.DocumentText;

  const publish = Effect.fn("BotRoomAttachments.publish")(function* (
    source: string,
    target: string,
  ) {
    // Copy into a private file first, then link it atomically without replacing a prior retry.
    const temporary = `${target}.${NodeCrypto.randomUUID()}.part`;
    yield* Effect.tryPromise({
      try: async () => {
        try {
          await NodeFSP.copyFile(source, temporary, NodeFSP.constants.COPYFILE_EXCL);
          try {
            await NodeFSP.link(temporary, target);
          } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "EEXIST"))
              throw error;
          }
        } finally {
          await NodeFSP.rm(temporary, { force: true });
        }
      },
      catch: () =>
        new BotError({ reason: "unavailable", detail: "Unable to store room attachment." }),
    }).pipe(Effect.uninterruptible);
    const hashes = yield* Effect.forEach([source, target], (path) =>
      fs.stream(path).pipe(
        Stream.runFold(
          () => NodeCrypto.createHash("sha256"),
          (hash, chunk) => hash.update(chunk),
        ),
        Effect.map((hash) => hash.digest("hex")),
        Effect.tapError((error) => Effect.logDebug("Room attachment read failed", error._tag)),
        Effect.mapError(
          () => new BotError({ reason: "unavailable", detail: "Unable to read room attachment." }),
        ),
      ),
    );
    if (hashes[0] !== hashes[1]) {
      return yield* new BotError({
        reason: "conflict",
        detail: "Room attachment already exists with different content.",
      });
    }
  });

  const copy = Effect.fn("BotRoomAttachments.copy")(function* (input: {
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly sourceSegment: string;
    readonly targetSegment: string;
    readonly key: string;
  }) {
    const limit = getProviderAttachmentLimitError(input.attachments);
    if (limit) return yield* invalid(limit);
    if (
      new Set(input.attachments.map((attachment) => attachment.id)).size !==
      input.attachments.length
    )
      return yield* invalid("Duplicate attachment ids are not allowed.");
    return yield* Effect.forEach(
      input.attachments,
      (attachment, index) =>
        Effect.gen(function* () {
          if (
            !/^[a-z0-9_-]+$/i.test(attachment.id) ||
            parseThreadSegmentFromAttachmentId(attachment.id) !== input.sourceSegment
          )
            return yield* invalid("Attachment does not belong to the expected source.");
          const source = resolveAttachmentPathById({
            attachmentsDir: config.attachmentsDir,
            attachmentId: attachment.id,
          });
          const normalized: ChatAttachment = {
            ...attachment,
            name:
              attachment.type === "file" &&
              isSvgAttachment(attachment) &&
              !/\.svg$/i.test(attachment.name)
                ? `${attachment.name}.svg`
                : attachment.name,
            mimeType: attachment.mimeType.toLowerCase(),
          };
          if (
            !source ||
            resolveAttachmentPath({
              attachmentsDir: config.attachmentsDir,
              attachment: normalized,
            }) !== source
          )
            return yield* invalid("Attachment not found or type does not match the upload.");
          const info = yield* fs
            .stat(source)
            .pipe(Effect.mapError(() => invalid("Attachment not found.")));
          if (info.type !== "File" || Number(info.size) !== attachment.sizeBytes)
            return yield* invalid("Attachment stored size does not match.");
          const baseId = createDeterministicAttachmentId(
            input.targetSegment,
            copyKey(input.key, index, attachment.id),
          );
          if (!baseId) return yield* invalid("Invalid attachment destination.");
          const extension = parseAttachmentFileExtension(attachment.id);
          const result: ChatAttachment = {
            ...normalized,
            id: ChatAttachmentId.make(`${baseId}${extension ? `-${extension}` : ""}`),
          };
          const target = resolveAttachmentPath({
            attachmentsDir: config.attachmentsDir,
            attachment: result,
          });
          if (!target || NodePath.extname(target) !== NodePath.extname(source))
            return yield* invalid("Attachment type does not match the upload.");
          yield* publish(source, target);
          if (yield* fs.exists(`${source}.txt`).pipe(Effect.orElseSucceed(() => false))) {
            yield* publish(`${source}.txt`, `${target}.txt`);
          } else {
            yield* documents.ensure(target);
          }
          return result;
        }),
      { concurrency: 1 },
    );
  });

  return {
    reserve: (input: {
      readonly postId: string;
      readonly attachments: ReadonlyArray<ChatAttachment>;
    }) =>
      copy({
        attachments: input.attachments,
        sourceSegment: PENDING_ATTACHMENT_THREAD_SEGMENT,
        targetSegment: ROOM_SEGMENT,
        key: input.postId,
      }),
    // Only persisted, authorized room-post attachments may be passed here.
    copyForDelivery: (input: {
      readonly deliveryId: string;
      readonly threadId: string;
      readonly attachments: ReadonlyArray<ChatAttachment>;
    }) =>
      copy({
        attachments: input.attachments,
        sourceSegment: ROOM_SEGMENT,
        targetSegment: input.threadId,
        key: input.deliveryId,
      }),
  };
});
