import * as Schema from "effect/Schema";

export const SkillPackageFile = Schema.Struct({
  path: Schema.String,
  data: Schema.String,
  executable: Schema.optional(Schema.Boolean),
});
export type SkillPackageFile = typeof SkillPackageFile.Type;

export const SkillPackageBundle = Schema.Struct({
  kind: Schema.Literal("bundle"),
  files: Schema.Array(SkillPackageFile),
});
export type SkillPackageBundle = typeof SkillPackageBundle.Type;

export const SkillPackageSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("directory"), path: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("zip"), path: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("git"),
    url: Schema.String,
    ref: Schema.optional(Schema.String),
    subdir: Schema.optional(Schema.String),
  }),
  SkillPackageBundle,
]);
export type SkillPackageSource = typeof SkillPackageSource.Type;

export const SkillPackageInfo = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  version: Schema.String,
  source: Schema.String,
  files: Schema.Array(Schema.String),
  installed: Schema.Boolean,
  previousVersion: Schema.optional(Schema.String),
  installationPath: Schema.optional(Schema.String),
});
export type SkillPackageInfo = typeof SkillPackageInfo.Type;

export const SkillPackageCommand = Schema.Union([
  Schema.Struct({ type: Schema.Literal("preview"), source: SkillPackageSource }),
  Schema.Struct({
    type: Schema.Literal("install"),
    source: SkillPackageSource,
    version: Schema.String,
    expectedVersion: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("rollback"),
    name: Schema.String,
    expectedVersion: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("uninstall"),
    name: Schema.String,
    expectedVersion: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("reinstall"),
    name: Schema.String,
    expectedVersion: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("export"),
    name: Schema.String,
    expectedVersion: Schema.String,
  }),
]);
export type SkillPackageCommand = typeof SkillPackageCommand.Type;

export const SkillPackageResult = Schema.Struct({
  skill: SkillPackageInfo,
  readme: Schema.optional(Schema.String),
  bundle: Schema.optional(SkillPackageBundle),
});
export type SkillPackageResult = typeof SkillPackageResult.Type;

export class SkillPackageError extends Schema.TaggedError<SkillPackageError>()(
  "SkillPackageError",
  {
    message: Schema.String,
  },
) {}
