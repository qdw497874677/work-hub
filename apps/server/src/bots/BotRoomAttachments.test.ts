// oxlint-disable effecttsgo/node-builtin-import -- real attachment files are the test fixture.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ChatAttachmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  createPendingAttachmentId,
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { makeBotRoomAttachments } from "./BotRoomAttachments.ts";

const layerTest = ServerConfig.layerTest(process.cwd(), { prefix: "bot-room-attachments-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(Layer.succeed(DocumentText.DocumentText, { ensure: () => Effect.undefined })),
);

describe("BotRoomAttachments", () => {
  it.effect("reserves pending uploads and isolates retryable delivery copies", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      NodeFS.mkdirSync(config.attachmentsDir, { recursive: true });
      const pending = {
        type: "file" as const,
        id: ChatAttachmentId.make(createPendingAttachmentId(".ipynb")),
        name: "notes.ipynb",
        mimeType: "APPLICATION/JSON",
        sizeBytes: 5,
      };
      const source = NodePath.join(config.attachmentsDir, `${pending.id}.ipynb`);
      NodeFS.writeFileSync(source, "hello");
      NodeFS.writeFileSync(`${source}.txt`, "extracted text");
      const helper = yield* makeBotRoomAttachments();
      const reserved = yield* helper.reserve({ postId: "post-1", attachments: [pending] });
      expect(reserved[0]?.mimeType).toBe("application/json");
      expect(yield* helper.reserve({ postId: "post-1", attachments: [pending] })).toEqual(reserved);
      expect(
        (yield* Effect.result(helper.reserve({ postId: "post-2", attachments: reserved })))._tag,
      ).toBe("Failure");
      const first = yield* helper.copyForDelivery({
        deliveryId: "delivery-1",
        threadId: "thread:one",
        attachments: reserved,
      });
      const second = yield* helper.copyForDelivery({
        deliveryId: "delivery-2",
        threadId: "thread:two",
        attachments: reserved,
      });
      expect(
        yield* helper.copyForDelivery({
          deliveryId: "delivery-1",
          threadId: "thread:one",
          attachments: reserved,
        }),
      ).toEqual(first);
      expect(first[0]?.id).not.toBe(second[0]?.id);
      expect(parseThreadSegmentFromAttachmentId(first[0]!.id)).toBe("thread-one");
      for (const attachment of [reserved[0]!, first[0]!, second[0]!]) {
        expect(attachment.id.endsWith("-ipynb")).toBe(true);
        const path = resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: attachment.id,
        });
        expect(path).not.toBeNull();
        expect(NodeFS.readFileSync(path!, "utf8")).toBe("hello");
        expect(NodeFS.readFileSync(`${path}.txt`, "utf8")).toBe("extracted text");
      }
      const firstPath = resolveAttachmentPathById({
        attachmentsDir: config.attachmentsDir,
        attachmentId: first[0]!.id,
      })!;
      NodeFS.writeFileSync(firstPath, "other");
      expect(
        (yield* Effect.result(
          helper.copyForDelivery({
            deliveryId: "delivery-1",
            threadId: "thread:one",
            attachments: reserved,
          }),
        ))._tag,
      ).toBe("Failure");
      expect(NodeFS.readFileSync(firstPath, "utf8")).toBe("other");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("normalizes SVG names and preserves image IDs", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      NodeFS.mkdirSync(config.attachmentsDir, { recursive: true });
      const svg = {
        type: "file" as const,
        id: ChatAttachmentId.make(createPendingAttachmentId(".svg")),
        name: "diagram",
        mimeType: "IMAGE/SVG+XML",
        sizeBytes: 6,
      };
      const image = {
        type: "image" as const,
        id: ChatAttachmentId.make(createPendingAttachmentId()),
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 4,
      };
      NodeFS.writeFileSync(NodePath.join(config.attachmentsDir, `${svg.id}.svg`), "<svg/>");
      NodeFS.writeFileSync(NodePath.join(config.attachmentsDir, `${image.id}.png`), "data");
      const helper = yield* makeBotRoomAttachments();
      const reserved = yield* helper.reserve({ postId: "post-svg", attachments: [svg, image] });
      expect(reserved[0]?.name).toBe("diagram.svg");
      const copies = yield* helper.copyForDelivery({
        deliveryId: "delivery-svg",
        threadId: "member",
        attachments: reserved,
      });
      expect(copies[0]?.id.endsWith("-svg")).toBe(true);
      expect(copies[1]?.id.endsWith("-png")).toBe(false);
      expect(
        resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: copies[1]!.id,
        }),
      ).not.toBeNull();
      expect(
        (yield* Effect.result(
          helper.reserve({ postId: "post-svg", attachments: [{ ...svg, id: `../${svg.id}` }] }),
        ))._tag,
      ).toBe("Failure");
    }).pipe(Effect.provide(layerTest)),
  );
});
