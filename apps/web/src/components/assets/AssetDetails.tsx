import { AuthSettingsWriteScope, isManagedSettingPath } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { BookOpenIcon, PlugIcon, StarIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useManagedPolicy } from "../../state/managedPolicy";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { McpGatewayServerRow } from "../settings/ToolsSettingsPanel";
import { useMcpServerDialog } from "../settings/McpServerDialog";
import { Button } from "../ui/button";
import type { AssetDetailsProps } from "./model";

export function AssetDetails({
  center,
  asset,
  close,
  open,
  showProject,
  showGroups,
}: AssetDetailsProps) {
  const gt = useGT();
  const [tab, setTab] = useState<"overview" | "files" | "version">("overview");
  const [failure, setFailure] = useState<string | null>(null);
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(center.environmentId));
  const canManageMcp = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(center.environmentId),
  );
  const canWrite = useEnvironmentScope(center.environmentId, AuthSettingsWriteScope);
  const policy = useManagedPolicy(center.environmentId);
  const lockedReason = isManagedSettingPath(policy, `mcpServers.${asset.name}`)
    ? gt`Managed by ${{ organization: policy?.organization ?? "" }}.`
    : undefined;
  const servers = useMcpServerDialog({
    environmentId: center.environmentId,
    names: new Set(Object.keys(settings?.mcpServers ?? {})),
  });
  const projects = center.projects.filter((project) => project.enabled.includes(asset.id));
  const groups = center.groups.filter((group) => group.items.includes(asset.id));
  const Icon = asset.kind === "skill" ? BookOpenIcon : PlugIcon;
  const toggle = async () => {
    setFailure(null);
    try {
      await center.toggle(asset, null, !asset.enabled);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    }
  };
  return (
    <aside
      aria-label={gt`Asset details`}
      className="flex h-full min-w-0 flex-col overflow-hidden bg-background"
    >
      <header className="flex h-12 shrink-0 items-center justify-between border-b px-4 text-sm font-semibold">
        <T>Asset details</T>
        <div className="flex items-center gap-1">
          {asset.managed && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={asset.favorite ? gt`Remove from favorites` : gt`Add to favorites`}
              aria-pressed={asset.favorite}
              disabled={!center.canManage || center.pending}
              onClick={() => void center.favorite(asset)}
            >
              <StarIcon className={asset.favorite ? "fill-current text-primary" : ""} />
            </Button>
          )}
          <Button variant="ghost" size="icon-sm" aria-label={gt`Close details`} onClick={close}>
            <XIcon />
          </Button>
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex items-center gap-3 px-5 pt-4 pb-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <Icon className="size-5" />
          </div>
          <div className="min-w-0">
            <h2 className="break-words text-base font-semibold">{asset.name}</h2>
            <p className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
              <span>{asset.kind === "skill" ? <T>Skill</T> : "MCP"}</span>
              <span
                aria-hidden
                className={
                  asset.tone === "success"
                    ? "size-1.5 rounded-full bg-success"
                    : asset.tone === "warning"
                      ? "size-1.5 rounded-full bg-warning"
                      : "size-1.5 rounded-full bg-muted-foreground"
                }
              />
              {asset.status}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 px-5 pb-3">
          {!asset.managed ? (
            <Button
              size="sm"
              disabled={
                center.pending ||
                (asset.kind === "skill"
                  ? !center.canInstall || !asset.path
                  : !asset.discovered?.transport ||
                    !canManageMcp ||
                    !canWrite ||
                    policy?.lockedSettings.includes("mcpServers"))
              }
              onClick={() => open({ kind: "import", asset })}
            >
              <T>Import</T>
            </Button>
          ) : null}
          {asset.managed && asset.kind === "skill" && asset.skill && (
            <Button
              size="sm"
              variant="outline"
              disabled={!center.canInstall || center.pending}
              onClick={() => open({ kind: "update", asset })}
            >
              <T>Update or reinstall</T>
            </Button>
          )}
          {asset.managed && asset.kind === "mcp" && asset.mcp && (
            <Button
              size="sm"
              variant="outline"
              disabled={!canManageMcp || !canWrite || lockedReason !== undefined}
              onClick={() => servers.edit(asset.name, asset.mcp!)}
            >
              <T>Edit configuration</T>
            </Button>
          )}
          {(asset.managed || asset.kind === "skill") && (
            <Button
              size="sm"
              variant="outline"
              disabled={
                !center.canManage ||
                center.pending ||
                (asset.kind === "mcp" && (!canManageMcp || !canWrite || lockedReason !== undefined))
              }
              onClick={() => void toggle()}
            >
              {asset.enabled ? <T>Disable</T> : <T>Enable</T>}
            </Button>
          )}
        </div>
        {failure && (
          <p role="alert" className="px-5 pb-3 text-xs text-destructive-foreground">
            {failure}
          </p>
        )}
        {asset.kind === "skill" && (
          <nav aria-label={gt`Asset details navigation`} className="flex gap-5 border-b px-5">
            {(["overview", "files", "version"] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-current={tab === value ? "page" : undefined}
                onClick={() => setTab(value)}
                className={
                  tab === value
                    ? "border-b-2 border-primary py-2 text-sm font-medium text-primary"
                    : "border-b-2 border-transparent py-2 text-sm text-muted-foreground"
                }
              >
                {value === "overview" ? (
                  <T>Overview</T>
                ) : value === "files" ? (
                  <T>Files</T>
                ) : (
                  <T>Versions</T>
                )}
              </button>
            ))}
          </nav>
        )}
        {tab === "overview" || asset.kind === "mcp" ? (
          <>
            <section className="border-b px-5 py-3 text-sm leading-relaxed text-muted-foreground">
              {asset.description || <T>No description</T>}
            </section>
            {!asset.managed && (
              <p className="mx-5 mt-3 rounded-md bg-muted p-3 text-xs text-muted-foreground">
                <T>Found on this machine. Importing does not change the original files.</T>
              </p>
            )}
            {!asset.managed && asset.kind === "mcp" && !asset.discovered?.transport && (
              <p className="mx-5 mt-3 rounded-md bg-muted p-3 text-xs text-muted-foreground">
                <T>This server uses an unsupported transport and cannot be imported.</T>
              </p>
            )}
            {asset.kind === "skill" && asset.skill?.installed && asset.providers.length === 0 && (
              <p className="mx-5 mt-3 rounded-md bg-muted p-3 text-xs text-muted-foreground">
                <T>
                  This package is installed, but no enabled provider currently reports this Skill.
                  Project settings alone do not make it available to an agent.
                </T>
              </p>
            )}
            <section className="border-b px-5 py-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">
                  <T>Project enablement</T>
                </h3>
                <Button size="sm" variant="ghost" onClick={() => showProject()}>
                  <T>Choose projects</T>
                </Button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {projects.length ? (
                  projects.map((project) => (
                    <span key={project.id} className="rounded border bg-muted px-2 py-1 text-xs">
                      {project.name}
                    </span>
                  ))
                ) : (
                  <span className="text-xs text-muted-foreground">
                    <T>Not enabled in any project</T>
                  </span>
                )}
              </div>
              <p className="mt-2 text-xs text-muted-foreground">
                <T>These are project settings, not a record of availability or use.</T>
              </p>
            </section>
            <section className="border-b px-5 py-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">
                  <T>Groups</T>
                </h3>
                <Button size="sm" variant="ghost" onClick={showGroups}>
                  <T>Manage groups</T>
                </Button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {groups.length ? (
                  groups.map((group) => (
                    <span key={group.name} className="rounded border bg-muted px-2 py-1 text-xs">
                      {group.name}
                    </span>
                  ))
                ) : (
                  <span className="text-xs text-muted-foreground">
                    <T>Not in a group</T>
                  </span>
                )}
              </div>
            </section>
            <section className="border-b px-5 py-3">
              <h3 className="mb-3 text-sm font-semibold">
                <T>Details</T>
              </h3>
              <dl className="grid grid-cols-[5rem_minmax(0,1fr)] gap-y-2 text-xs">
                <dt className="text-muted-foreground">
                  <T>Source</T>
                </dt>
                <dd className="break-all">
                  {asset.skill?.source ?? asset.path ?? (asset.providers.join(", ") || "-")}
                </dd>
                {asset.skill && (
                  <>
                    <dt className="text-muted-foreground">
                      <T>Version</T>
                    </dt>
                    <dd className="min-w-0 break-all">{asset.skill.version.slice(0, 12)}</dd>
                    {asset.skill.installed && asset.skill.installationPath && (
                      <>
                        <dt className="text-muted-foreground">
                          <T>Installation path</T>
                        </dt>
                        <dd className="min-w-0 break-all">{asset.skill.installationPath}</dd>
                      </>
                    )}
                  </>
                )}
                {asset.mcp && (
                  <>
                    <dt className="text-muted-foreground">
                      <T>Transport</T>
                    </dt>
                    <dd>{asset.mcp.transport.type}</dd>
                  </>
                )}
              </dl>
            </section>
            {asset.kind === "mcp" && asset.gateway && (
              <section className="border-b py-2">
                <div className="flex items-center justify-between px-5">
                  <h3 className="text-sm font-semibold">
                    <T>Connection status</T>
                  </h3>
                  <Button size="sm" variant="ghost" onClick={center.refresh}>
                    <T>Refresh status</T>
                  </Button>
                </div>
                <McpGatewayServerRow
                  environmentId={center.environmentId}
                  project={undefined}
                  server={asset.gateway}
                  config={asset.mcp}
                  canManage={canManageMcp}
                  canEdit={canManageMcp && canWrite && settings !== null}
                  isRefreshing={center.pending}
                  divided={false}
                  topRoundedOnNarrow={false}
                  lockedReason={lockedReason}
                  editDisabledReason={undefined}
                  onEdit={servers.edit}
                  signInNext={false}
                  onSignInNextHandled={() => {}}
                  onRecheck={center.refresh}
                />
              </section>
            )}
            {asset.kind === "mcp" && !asset.gateway && (
              <section className="border-b px-5 py-3">
                <h3 className="text-sm font-semibold">
                  <T>Connection status</T>
                </h3>
                <p className="mt-2 text-xs text-muted-foreground">
                  <T>Status is not available.</T>
                </p>
                <Button size="sm" variant="outline" onClick={center.refresh}>
                  <T>Refresh status</T>
                </Button>
              </section>
            )}
          </>
        ) : tab === "files" ? (
          <section className="px-5 py-4">
            <h3 className="text-sm font-semibold">
              <T>Files</T>
            </h3>
            <p className="mt-1 text-xs text-muted-foreground">
              <T>Read-only package contents</T>
            </p>
            <ul className="mt-3 divide-y rounded-md border">
              {asset.skill?.files.map((file) => (
                <li key={file} className="min-w-0 break-all px-3 py-2 font-mono text-xs">
                  {file === "SKILL.md" && center.canInstall && asset.skill ? (
                    <SkillReadme
                      key={`${asset.name}:${asset.skill.version}`}
                      center={center}
                      name={asset.name}
                      version={asset.skill.version}
                    />
                  ) : (
                    file
                  )}
                </li>
              ))}
            </ul>
          </section>
        ) : (
          <section className="px-5 py-4">
            <h3 className="text-sm font-semibold">
              <T>Version history</T>
            </h3>
            <div className="mt-3 min-w-0 text-xs text-muted-foreground">
              <p>
                <T>Current version</T>
              </p>
              <p className="mt-1 break-all font-mono">{asset.skill?.version ?? "-"}</p>
            </div>
            {asset.skill?.previousVersion && (
              <div className="mt-3 flex min-w-0 items-start justify-between gap-3 text-xs">
                <div className="min-w-0 flex-1">
                  <p>
                    <T>Previous version</T>
                  </p>
                  <p className="mt-1 break-all font-mono text-muted-foreground">
                    {asset.skill.previousVersion}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!center.canInstall || center.pending}
                  onClick={() => open({ kind: "update", asset })}
                >
                  <T>Roll back</T>
                </Button>
              </div>
            )}
          </section>
        )}
        {asset.managed && (
          <footer className="flex gap-1 px-4 py-3">
            <Button variant="ghost" size="sm" onClick={() => open({ kind: "edit", asset })}>
              <T>Export</T>
            </Button>
            {asset.kind === "skill" && (
              <Button
                variant="ghost-destructive"
                size="sm"
                disabled={!center.canInstall || center.pending}
                onClick={() => open({ kind: "remove", asset })}
              >
                <T>Uninstall</T>
              </Button>
            )}
          </footer>
        )}
      </div>
      {servers.dialog}
    </aside>
  );
}

function SkillReadme({
  center,
  name,
  version,
}: {
  readonly center: AssetDetailsProps["center"];
  readonly name: string;
  readonly version: string;
}) {
  const fileName = "SKILL.md";
  const [readme, setReadme] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const load = async () => {
    setLoading(true);
    setFailure(null);
    try {
      const result = await center.execute({ type: "export", name, expectedVersion: version });
      setReadme(result.readme ?? "");
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    }
    setLoading(false);
  };
  return (
    <details
      onToggle={(event) => {
        if (event.currentTarget.open && readme === null && !loading) void load();
      }}
    >
      <summary className="cursor-pointer">{fileName}</summary>
      {loading ? (
        <p className="mt-2 text-muted-foreground">
          <T>Loading file…</T>
        </p>
      ) : failure ? (
        <p role="alert" className="mt-2 text-destructive-foreground">
          {failure}
        </p>
      ) : readme !== null ? (
        <pre className="mt-2 whitespace-pre-wrap break-all text-muted-foreground">{readme}</pre>
      ) : null}
    </details>
  );
}
