import {
  EMPTY_ASSET_LIBRARY,
  ServerSettingsError,
  assetSwitch,
  AssetLibrary,
  type AssetLibraryChange,
  type ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const validLibrary = Schema.is(AssetLibrary);

function changeSwitch(
  settings: ServerSettings,
  key: string,
  projectId: ProjectId | null,
  enabled: boolean | null,
): ServerSettings | null {
  const name = key.slice(key.indexOf(":") + 1);
  if (!name.trim() || name.trim() !== name || name === "__proto__") return null;
  const skill = key.startsWith("skill:");
  const otherSkill = (s: string) => s.toLowerCase() !== name.toLowerCase();
  const global = Object.hasOwn(settings.mcpServers, name) ? settings.mcpServers[name] : undefined;
  if (projectId === null) {
    if (enabled === null) return null;
    if (skill) {
      const others = settings.disabledSkills.filter(otherSkill);
      return { ...settings, disabledSkills: enabled ? others : [...others, name] };
    }
    if (!global) return null;
    return { ...settings, mcpServers: { ...settings.mcpServers, [name]: { ...global, enabled } } };
  }
  const projects = settings.projectSettingsOverrides;
  const project = { ...projects[projectId] };
  if (skill) {
    const overrides = Object.fromEntries(
      Object.entries(project.disabledSkills ?? {}).filter(([s]) => otherSkill(s)),
    );
    if (enabled !== null) overrides[name] = !enabled;
    project.disabledSkills = overrides;
  } else {
    const servers = { ...project.mcpServers };
    const prior = Object.hasOwn(servers, name) ? servers[name] : undefined;
    if (!global && !prior?.transport) return null;
    // Resetting a switch must not remove the project's independent server or its credentials.
    if (enabled === null && prior?.transport) return null;
    if (enabled === null) delete servers[name];
    else servers[name] = { ...prior, enabled };
    project.mcpServers = servers;
  }
  return { ...settings, projectSettingsOverrides: { ...projects, [projectId]: project } };
}

export const applyAssetChange = Effect.fn("AssetLibrary.applyChange")(function* (
  settings: ServerSettings,
  { revision, action }: AssetLibraryChange,
) {
  const conflict = () =>
    new ServerSettingsError({ settingsPath: "assetLibrary", operation: "asset-conflict" });
  const library = settings.assetLibrary ?? EMPTY_ASSET_LIBRARY;
  if (library.revision !== revision) return yield* conflict();
  let { favorites, groups, bindings } = library;
  let next = settings;
  switch (action.type) {
    case "favorite": {
      favorites = favorites.filter((id) => id !== action.key);
      if (action.favorite) favorites = [...favorites, action.key];
      break;
    }
    case "group": {
      const group = { name: action.group.name, items: [...new Set(action.group.items)] };
      groups = groups.filter((entry) => entry.name !== group.name);
      if (action.remove) {
        bindings = bindings
          .map((entry) => ({
            ...entry,
            groups: entry.groups.filter((name) => name !== group.name),
          }))
          .filter((entry) => entry.groups.length > 0);
      } else {
        groups = [...groups, group];
      }
      break;
    }
    case "bind": {
      const names = new Set(action.groups);
      const selected = groups.filter((group) => names.has(group.name));
      if (selected.length !== names.size) return yield* conflict();
      const previous = bindings.find((entry) => entry.projectId === action.projectId)?.groups;
      const added = new Set(
        selected.filter((group) => !previous?.includes(group.name)).flatMap((group) => group.items),
      );
      // Apply only the switches shown at confirmation. Replaying retained groups can undo a reset.
      for (const key of new Set(action.enable)) {
        if (!added.has(key) || assetSwitch(next, key, action.projectId) !== null)
          return yield* conflict();
        const changed = changeSwitch(next, key, action.projectId, true);
        if (!changed) return yield* conflict();
        next = changed;
      }
      bindings = bindings.filter((entry) => entry.projectId !== action.projectId);
      if (names.size) bindings = [...bindings, { projectId: action.projectId, groups: [...names] }];
      break;
    }
    case "switch": {
      if (assetSwitch(settings, action.key, action.projectId) !== action.expected)
        return yield* conflict();
      const changed = changeSwitch(settings, action.key, action.projectId, action.enabled);
      if (!changed) return yield* conflict();
      next = changed;
      break;
    }
  }
  const assetLibrary: AssetLibrary = { revision: revision + 1, favorites, groups, bindings };
  if (!validLibrary(assetLibrary)) return yield* conflict();
  return { ...next, assetLibrary };
});
