import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

const Id = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const AssetId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/));
const Label = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const Revision = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2_147_483_647 }));
const Kind = Schema.Literals(["skill", "instruction"]);
const Body = TrimmedNonEmptyString.check(Schema.isMaxLength(32_768));
const Target = Schema.Struct({ environmentId: Id, projectId: Id });
export type SharedResourceTarget = typeof Target.Type;
const Pin = Schema.Struct({ assetId: AssetId, version: Revision });
export type SharedResourcePin = typeof Pin.Type;
const Pins = Schema.Array(Pin).check(Schema.isMaxLength(32));

const Asset = Schema.Struct({
  id: AssetId,
  name: Label,
  kind: Kind,
  versions: Schema.Array(
    Schema.Struct({
      version: Revision,
      revoked: Schema.Boolean,
      usage: Schema.optionalKey(Schema.Array(Target)),
    }),
  ),
});
const List = Schema.Struct({
  id: Id,
  name: Label,
  revision: Revision,
  pins: Pins,
  canMaintain: Schema.Boolean,
  usage: Schema.Array(Target),
});
export const SharedResourceCatalog = Schema.Struct({
  canAdmin: Schema.Boolean,
  canGrantLocalProjects: Schema.Boolean,
  assets: Schema.Array(Asset),
  lists: Schema.Array(List),
});
export type SharedResourceCatalog = typeof SharedResourceCatalog.Type;

export const SharedResourceProject = Schema.Struct({
  target: Target,
  revision: Revision,
  listId: Schema.NullOr(Id),
  listRevision: Revision,
  pins: Pins,
  canEdit: Schema.Boolean,
});
export type SharedResourceProject = typeof SharedResourceProject.Type;

export const SharedResourceAvailable = Schema.Array(
  Schema.Struct({
    assetId: AssetId,
    version: Revision,
    name: Label,
    kind: Kind,
  }),
);
export type SharedResourceAvailable = typeof SharedResourceAvailable.Type;

export const SharedResourceAdminCommand = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("publish"),
    assetId: AssetId,
    name: Label,
    kind: Kind,
    expectedVersion: Revision,
    body: Body,
  }),
  Schema.Struct({ type: Schema.Literal("revoke"), assetId: AssetId, version: Revision }),
  Schema.Struct({ type: Schema.Literal("createList"), listId: Id, name: Label, pins: Pins }),
  Schema.Struct({
    type: Schema.Literal("updateList"),
    listId: Id,
    expectedRevision: Revision,
    pins: Pins,
  }),
  Schema.Struct({
    type: Schema.Literal("grantProject"),
    sessionId: Id,
    target: Target,
    allow: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("grantList"),
    sessionId: Id,
    listId: Id,
    allow: Schema.Boolean,
  }),
]);
export type SharedResourceAdminCommand = typeof SharedResourceAdminCommand.Type;

export const SharedResourceProjectCommand = Schema.Union([
  Schema.Struct({ type: Schema.Literal("setPins"), expectedRevision: Revision, pins: Pins }),
  Schema.Struct({
    type: Schema.Literal("bind"),
    expectedRevision: Revision,
    expectedPreviousListRevision: Revision,
    listId: Id,
    expectedListRevision: Revision,
  }),
  Schema.Struct({
    type: Schema.Literal("detach"),
    expectedRevision: Revision,
    expectedListRevision: Revision,
  }),
]);
export type SharedResourceProjectCommand = typeof SharedResourceProjectCommand.Type;

export class SharedResourceError extends Schema.TaggedError<SharedResourceError>()(
  "SharedResourceError",
  {
    reason: Schema.Literals(["forbidden", "conflict", "invalid", "not-found", "unavailable"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}
