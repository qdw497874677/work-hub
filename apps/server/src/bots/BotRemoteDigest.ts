// oxlint-disable effecttsgo/node-builtin-import -- Both ends hash the same ordered tuple, independent of schema key order.
import * as NodeCrypto from "node:crypto";
import type { BotRemotePayload } from "@t3tools/contracts";

export const remoteDigest = (payload: BotRemotePayload) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        payload.sourceBotId,
        payload.sourceLabel,
        payload.publicationId,
        payload.operation,
        payload.text,
        payload.acceptance,
        ...(payload.file
          ? [
              [
                payload.file.name,
                payload.file.mimeType,
                payload.file.sizeBytes,
                payload.file.sha256,
              ],
            ]
          : []),
      ]),
    )
    .digest("hex");
