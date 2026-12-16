import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  EMPTY_ASSET_LIBRARY,
  EnvironmentId,
  ProjectId,
  assetSwitch,
  type AssetLibraryChange,
  type SkillPackageCommand,
} from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useProjects } from "../../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { environmentSummaries } from "../../state/presentation";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { isBotHomeProjectId } from "../bots/botSidebar";
import { isAgentMcpServerInT3 } from "../settings/toolsSettings.logic";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { AssetCenter } from "./AssetCenter";
import type { Asset, AssetCenterProps, AssetProject } from "./model";

export function AssetsPage() {
  const gt = useGT();
  const search = useSearch({ from: "/_chat/assets" });
  const navigate = useNavigate();
  const primary = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const connected = useAtomValue(environmentSummaries.connectedEnvironmentIdsAtom);
  const available = environments.filter(
    (item) =>
      connected.includes(item.environmentId) &&
      item.entry.target._tag !== "PersonalClusterConnectionTarget",
  );
  const selected = search.env
    ? EnvironmentId.make(search.env)
    : (primary ?? available[0]?.environmentId);
  const environment = available.find((item) => item.environmentId === selected);
  const supported = available.filter(
    (item) => item.serverConfig?.environment.capabilities.assetCenter,
  );
  const picker =
    available.length > 1 || !environment ? (
      <Select
        value={environment?.environmentId ?? null}
        onValueChange={(id) => {
          if (id) void navigate({ to: "/assets", search: { env: id, project: undefined } });
        }}
      >
        <SelectTrigger size="sm" aria-label={gt`Environment`}>
          <SelectValue>{environment?.label ?? gt`Select environment`}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {available.map((item) => (
            <SelectItem key={item.environmentId} value={item.environmentId}>
              {item.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    ) : null;
  return (
    <SidebarInset {...workspaceAreaProps("assets", 1)} className="h-dvh min-h-0 overflow-hidden">
      {environment && supported.includes(environment) ? (
        <EnvironmentAssets
          key={`${environment.environmentId}:${search.project ?? ""}`}
          environmentId={environment.environmentId}
          directEnvironments={supported.map(({ environmentId, label }) => ({
            environmentId,
            label,
          }))}
          picker={picker}
          projectId={search.project ? ProjectId.make(search.project) : undefined}
        />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-sm">
          {environment ? (
            gt`This environment does not support this setting. Update Work Hub on it.`
          ) : (
            <T>Connect directly to an environment to manage its assets.</T>
          )}
          {available.length > 0 && picker}
        </div>
      )}
    </SidebarInset>
  );
}

function EnvironmentAssets({
  environmentId,
  directEnvironments,
  picker,
  projectId,
}: {
  environmentId: EnvironmentId;
  directEnvironments: AssetCenterProps["directEnvironments"];
  picker: ReactNode;
  projectId: ProjectId | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const canRead = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canManage = useAtomValue(
    serverEnvironment.updateAssetLibrary.permissionAtom(environmentId),
  );
  const canInstall = useAtomValue(serverEnvironment.managePackage.permissionAtom(environmentId));
  const input = { environmentId, input: {} };
  const packages = useEnvironmentQuery(canRead ? serverEnvironment.skillPackages(input) : null, m);
  const agents = useEnvironmentQuery(canRead ? serverEnvironment.agentMcpServers(input) : null, m);
  const gateway = useEnvironmentQuery(serverEnvironment.mcpGatewayServers(input), m);
  const update = useAtomCommand(serverEnvironment.updateAssetLibrary, { reportFailure: false });
  const manage = useAtomCommand(serverEnvironment.managePackage, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const allProjects = useProjects().filter(
    (p) => p.environmentId === environmentId && (p.id === projectId || !isBotHomeProjectId(p.id)),
  );
  if (!settings) return null;
  const library = settings.assetLibrary ?? EMPTY_ASSET_LIBRARY;
  const favorite = new Set(library.favorites);
  const skills = new Map<string, Asset>();
  for (const provider of providers ?? []) {
    if (!provider.enabled) continue;
    for (const skill of provider.skills) {
      if (!skill.enabled) continue;
      const id = `skill:${skill.name.toLowerCase()}`;
      const prior = skills.get(id);
      const enabled = assetSwitch(settings, id, null) === true;
      skills.set(id, {
        id,
        kind: "skill",
        name: skill.name,
        description: skill.shortDescription ?? skill.description ?? "",
        favorite: favorite.has(id),
        enabled,
        managed: false,
        path: prior?.path ?? skill.path,
        status: enabled ? gt`Found locally` : gt`Disabled`,
        tone: "neutral",
        providers: [
          ...new Set([...(prior?.providers ?? []), provider.displayName ?? provider.instanceId]),
        ],
      });
    }
  }
  for (const skill of packages.data ?? []) {
    const id = `skill:${skill.name.toLowerCase()}`;
    const native = skills.get(id);
    const enabled = assetSwitch(settings, id, null) === true;
    skills.set(id, {
      id,
      kind: "skill",
      name: skill.name,
      description: skill.description,
      skill,
      favorite: favorite.has(id),
      enabled,
      managed: true,
      providers: native?.providers ?? [],
      status: !skill.installed
        ? gt`Uninstalled`
        : !enabled
          ? gt`Disabled`
          : native
            ? gt`Installed`
            : gt`Installed · not detected`,
      tone: !skill.installed || !enabled ? "neutral" : native ? "success" : "warning",
    });
  }
  const assets = [...skills.values()];
  for (const [name, mcp] of Object.entries(settings.mcpServers)) {
    const id = `mcp:${name}`;
    const server = gateway.data?.servers.find((item) => item.name === name);
    const auth = server?.signIn;
    const status = !mcp.enabled
      ? gt`Disabled`
      : mcp.transport.type === "stdio"
        ? gt`Local command`
        : auth === "signed-in"
          ? gt`Signed in`
          : auth === "signed-out"
            ? gt`Needs sign-in`
            : auth === "unreachable"
              ? gt`Unreachable`
              : gt`Configured`;
    assets.push({
      id,
      kind: "mcp",
      name,
      description: server?.summary ?? mcp.transport.type,
      favorite: favorite.has(id),
      managed: true,
      enabled: mcp.enabled,
      status,
      tone: !mcp.enabled
        ? "neutral"
        : auth === "signed-in"
          ? "success"
          : auth === "unreachable" || auth === "signed-out"
            ? "warning"
            : "neutral",
      providers: [],
      mcp,
      ...(server && { gateway: server }),
    });
  }
  for (const [index, discovered] of (agents.data?.servers ?? []).entries()) {
    if (isAgentMcpServerInT3(discovered, settings.mcpServers)) continue;
    const sources = [...new Set(discovered.sources.map((source) => source.agent))];
    assets.push({
      id: `found:${index}:${discovered.name}`,
      kind: "mcp",
      name: discovered.name,
      description: sources.join(", "),
      providers: sources,
      discovered,
      favorite: false,
      enabled: false,
      managed: false,
      tone: "neutral",
      status: discovered.unsupported ? gt`Unsupported` : gt`Found locally`,
    });
  }
  const projects = allProjects.map(({ id, title }): AssetProject => {
    const enabled: string[] = [];
    const overridden: string[] = [];
    const overrides = settings.projectSettingsOverrides[id];
    for (const asset of assets) {
      if (asset.discovered || asset.skill?.installed === false) continue;
      const value = assetSwitch(settings, asset.id, id);
      if (value ?? asset.enabled) enabled.push(asset.id);
      if (value !== null && !(asset.mcp && overrides?.mcpServers?.[asset.name]?.transport))
        overridden.push(asset.id);
    }
    return {
      id,
      name: title,
      enabled,
      overridden,
      groups: library.bindings.find((binding) => binding.projectId === id)?.groups ?? [],
    };
  });
  const refresh = () => {
    if (canRead) {
      packages.refresh();
      agents.refresh();
    }
    gateway.refresh();
  };
  async function change(action: AssetLibraryChange["action"], revision?: number) {
    setPending(true);
    const result = await update({
      environmentId,
      input: { revision: revision ?? library.revision, action },
    });
    setPending(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not update assets`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return false;
    }
    return true;
  }
  async function execute(command: SkillPackageCommand) {
    setPending(true);
    const result = await manage({ environmentId, input: { command } });
    setPending(false);
    if (result._tag === "Failure") throw new Error(formatEnvironmentQueryError(result.cause, m));
    if (command.type !== "preview" && command.type !== "export") packages.refresh();
    return result.value;
  }
  return (
    <AssetCenter
      environmentId={environmentId}
      directEnvironments={directEnvironments}
      environmentPicker={picker}
      initialProjectId={projectId}
      projects={projects}
      revision={library.revision}
      groups={library.groups}
      assets={assets}
      canManage={canManage}
      canInstall={canInstall}
      pending={pending}
      loading={packages.isPending && !packages.data && !assets.length}
      error={packages.error ?? agents.error ?? gateway.error}
      refresh={refresh}
      favorite={(asset) => change({ type: "favorite", key: asset.id, favorite: !asset.favorite })}
      saveGroup={(revision, group, remove = false) =>
        change({ type: "group", group, remove }, revision)
      }
      bind={(revision, project, groups, enable) =>
        change({ type: "bind", projectId: project.id, groups, enable }, revision)
      }
      toggle={(asset, project, enabled) =>
        change({
          type: "switch",
          key: asset.id,
          projectId: project?.id ?? null,
          enabled,
          expected: assetSwitch(settings, asset.id, project?.id ?? null),
        })
      }
      execute={execute}
    />
  );
}
