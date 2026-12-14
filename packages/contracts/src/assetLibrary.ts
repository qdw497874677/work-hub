import * as Schema from "effect/Schema";
import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import type { ServerSettings } from "./settings.ts";

const Name = TrimmedNonEmptyString.check(Schema.isMaxLength(96));
const ToolKey = Schema.String.check(
  Schema.isMaxLength(264),
  Schema.isPattern(/^(skill|mcp):[^\x00-\x1f]+$/),
);
const Group = Schema.Struct({
  name: Name,
  items: Schema.Array(ToolKey).check(Schema.isMaxLength(256)),
});
const GroupNames = Schema.Array(Name).check(Schema.isMaxLength(128));
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** Organization metadata only. Tools and credentials never live here. */
export const AssetLibrary = Schema.Struct({
  revision: Revision,
  favorites: Schema.Array(ToolKey).check(Schema.isMaxLength(2048)),
  groups: Schema.Array(Group).check(Schema.isMaxLength(128)),
  bindings: Schema.Array(Schema.Struct({ projectId: ProjectId, groups: GroupNames })),
});
export type AssetLibrary = typeof AssetLibrary.Type;
export const EMPTY_ASSET_LIBRARY: AssetLibrary = {
  revision: 0,
  favorites: [],
  groups: [],
  bindings: [],
};

/** Null means inheritance, distinct from an explicit switch matching the current default. */
export function assetSwitch(settings: ServerSettings, key: string, projectId: ProjectId | null) {
  const name = key.slice(key.indexOf(":") + 1);
  const project = projectId === null ? undefined : settings.projectSettingsOverrides[projectId];
  if (key.startsWith("mcp:")) {
    const servers = projectId === null ? settings.mcpServers : project?.mcpServers;
    return servers && Object.hasOwn(servers, name) ? (servers[name]?.enabled ?? null) : null;
  }
  const matches = (s: string) => s.toLowerCase() === name.toLowerCase();
  if (projectId === null) return !settings.disabledSkills.some(matches);
  const switches = Object.entries(project?.disabledSkills ?? {}).filter(([skill]) =>
    matches(skill),
  );
  const last = switches.at(-1);
  return last ? !last[1] : null;
}

export const AssetLibraryChange = Schema.Struct({
  revision: Revision,
  action: Schema.Union([
    Schema.Struct({ type: Schema.Literal("favorite"), key: ToolKey, favorite: Schema.Boolean }),
    Schema.Struct({ type: Schema.Literal("group"), group: Group, remove: Schema.Boolean }),
    Schema.Struct({
      type: Schema.Literal("bind"),
      projectId: ProjectId,
      groups: GroupNames,
      enable: Schema.Array(ToolKey).check(Schema.isMaxLength(2048)),
    }),
    Schema.Struct({
      type: Schema.Literal("switch"),
      projectId: Schema.NullOr(ProjectId),
      key: ToolKey,
      enabled: Schema.NullOr(Schema.Boolean),
      expected: Schema.NullOr(Schema.Boolean),
    }),
  ]),
});
export type AssetLibraryChange = typeof AssetLibraryChange.Type;
