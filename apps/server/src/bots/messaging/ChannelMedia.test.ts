// oxlint-disable effecttsgo/node-builtin-import -- Attachments are tested against isolated local files.
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPath,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { makeChannelMedia } from "./ChannelMedia.ts";

const layer = ServerConfig.layerTest(process.cwd(), { prefix: "channel-media-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

describe("ChannelMedia", () => {
  it.effect(
    "publishes bounded validated bytes to a deterministic isolated thread and discards them",
    () =>
      Effect.gen(function* () {
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const media = yield* makeChannelMedia;
        const input = { kind: "file" as const, key: "file_1", name: "report.pdf" };
        const bytes = Buffer.from("%PDF-test");
        const attachment = yield* media.publish(
          ThreadId.make("thread:one"),
          "reservation",
          input,
          bytes,
        );
        expect(parseThreadSegmentFromAttachmentId(attachment.id)).toBe("thread-one");
        const path = resolveAttachmentPath({ attachmentsDir, attachment })!;
        expect(NodeFS.readFileSync(path)).toEqual(bytes);
        expect(
          yield* media.publish(ThreadId.make("thread:one"), "reservation", input, bytes),
        ).toEqual(attachment);
        expect(
          (yield* Effect.result(
            media.publish(
              ThreadId.make("thread:one"),
              "reservation",
              input,
              Buffer.from("%PDF-other"),
            ),
          ))._tag,
        ).toBe("Failure");
        expect(
          (yield* Effect.result(
            media.publish(ThreadId.make("thread:one"), "other", input, Buffer.from("not pdf")),
          ))._tag,
        ).toBe("Failure");
        expect(
          (yield* Effect.result(
            media.publish(
              ThreadId.make("thread:one"),
              "other",
              { ...input, name: "../unsafe.pdf" },
              bytes,
            ),
          ))._tag,
        ).toBe("Failure");
        expect(
          (yield* Effect.result(
            media.publish(
              ThreadId.make("thread:one"),
              "other",
              input,
              Buffer.alloc(2 * 1024 * 1024 + 1),
            ),
          ))._tag,
        ).toBe("Failure");
        expect(
          (yield* Effect.result(
            media.publish(
              ThreadId.make("thread:one"),
              "json",
              { ...input, name: "data.json" },
              Buffer.from("not json"),
            ),
          ))._tag,
        ).toBe("Failure");
        const image = yield* media.publish(
          ThreadId.make("thread:two"),
          "image",
          { kind: "image", key: "img_1", name: "image" },
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        );
        expect(image).toMatchObject({ type: "image", mimeType: "image/png", name: "image.png" });
        yield* media.discard(attachment);
        expect(NodeFS.existsSync(path)).toBe(false);
      }).pipe(Effect.provide(layer)),
  );
});
