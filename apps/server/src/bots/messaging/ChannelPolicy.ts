import { type ServerSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

const encodeEndpoints = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const refreshChannelPolicy = Effect.fn("ChannelPolicy.refresh")(function* (
  sql: SqlClient.SqlClient,
  settings: ServerSettings,
) {
  if (!settings.botsEnabled) {
    yield* sql`UPDATE bot_im_channels SET enabled = 0, revision = revision + 1 WHERE enabled = 1`;
    return;
  }
  const endpoints = yield* encodeEndpoints(
    Object.entries(settings.textGenerators).flatMap(([id, value]) =>
      value.enabled ? [{ id, kind: value.kind, url: value.baseUrl }] : [],
    ),
  );
  yield* sql`UPDATE bot_im_channels SET model_json = NULL, revision = revision + 1
    WHERE model_json IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM json_each(${endpoints}) e WHERE json_extract(e.value,'$.id') = json_extract(model_json,'$.instanceId')
        AND json_extract(e.value,'$.kind') = json_extract(model_json,'$.kind')
        AND json_extract(e.value,'$.url') = json_extract(model_json,'$.baseUrl')
    )`;
});
