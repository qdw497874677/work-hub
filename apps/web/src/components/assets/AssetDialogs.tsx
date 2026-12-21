import type {
  AgentMcpServer,
  EnvironmentId,
  McpServerConfig,
  SkillPackageResult,
  SkillPackageSource,
} from "@t3tools/contracts";
import { AuthSettingsWriteScope, suggestMcpServerName } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useManagedPolicy } from "../../state/managedPolicy";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useMcpServerDialog } from "../settings/McpServerDialog";
import { AgentMcpServerRows } from "../settings/ToolsSettingsPanel";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { AssetTransfer, canTransferAsset } from "./AssetTransfer";
import { parseMcpImport } from "./mcpImport";
import type { Asset, AssetDialogsProps } from "./model";

function downloadJson(name: string, value: unknown) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

// Commands, arguments, addresses and variable values may all contain credentials.
function redactedMcp(name: string, config: McpServerConfig) {
  const transport = config.transport;
  return {
    mcpServers: {
      [name]:
        transport.type === "stdio"
          ? {
              command: "<redacted>",
              args: transport.args.map(() => "<redacted>"),
              env: Object.fromEntries(transport.env.map(({ name: key }) => [key, "<redacted>"])),
            }
          : {
              url: "<redacted>",
              headers: Object.fromEntries(
                transport.headers.map(({ name: key }) => [key, "<redacted>"]),
              ),
            },
    },
  };
}

export function AssetDialogs(props: AssetDialogsProps) {
  const { center, dialog, close, select } = props;
  const gt = useGT();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(center.environmentId));
  const canManageMcp = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(center.environmentId),
  );
  const canWrite = useEnvironmentScope(center.environmentId, AuthSettingsWriteScope);
  const policy = useManagedPolicy(center.environmentId);
  const configs = settings?.mcpServers ?? {};
  const canEdit =
    canManageMcp && canWrite && settings !== null && !policy?.lockedSettings.includes("mcpServers");
  const lockedReason = policy?.lockedSettings.includes("mcpServers")
    ? gt`Managed by ${{ organization: policy?.organization ?? "" }}.`
    : undefined;
  const servers = useMcpServerDialog({
    environmentId: center.environmentId,
    names: new Set(Object.keys(configs)),
    onAdded: (name) => {
      close();
      select("mcp", name);
    },
  });
  const [view, setView] = useState<"choice" | "skill" | "discover" | "mcp-json" | "transfer">(
    "choice",
  );
  const [sourceKind, setSourceKind] = useState<"directory" | "zip" | "git" | "bundle">("directory");
  const [location, setLocation] = useState("");
  const [gitRef, setGitRef] = useState("");
  const [subdir, setSubdir] = useState("");
  const [preview, setPreview] = useState<{
    source: SkillPackageSource;
    result: SkillPackageResult;
    from?: EnvironmentId;
  } | null>(null);
  const from = preview?.from;
  const canExport = useAtomValue(serverEnvironment.managePackage.permissionAtom(from ?? null));
  const lostConnection = from && !center.directEnvironments.some((e) => e.environmentId === from);
  const denied = gt`This connection lacks permission to change settings on the selected environment.`;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [seen, setSeen] = useState(dialog);
  if (seen !== dialog) {
    setSeen(dialog);
    setView("choice");
    setLocation("");
    setGitRef("");
    setSubdir("");
    setSourceKind("directory");
    setPreview(null);
    setFailure(null);
  } else if (from && (lostConnection || !canExport || !center.canInstall)) {
    setPreview(null);
    setView("choice");
    setFailure(lostConnection ? gt`Environment disconnected` : denied);
  }
  const asset = dialog && dialog.kind !== "add" ? dialog.asset : undefined;
  const discoveredPath =
    dialog?.kind === "import" && asset?.kind === "skill" ? asset.path : undefined;
  const initialPath = discoveredPath?.replace(/[\\/]SKILL\.md$/i, "");
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setFailure(null);
    try {
      await action();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    }
    setBusy(false);
  };
  const source = (): SkillPackageSource => {
    if (sourceKind === "git")
      return {
        kind: "git",
        url: location.trim(),
        ...(gitRef.trim() ? { ref: gitRef.trim() } : {}),
        ...(subdir.trim() ? { subdir: subdir.trim() } : {}),
      };
    if (sourceKind === "bundle") {
      const value: unknown = JSON.parse(location);
      if (
        typeof value !== "object" ||
        value === null ||
        !("kind" in value) ||
        value.kind !== "bundle" ||
        !("files" in value) ||
        !Array.isArray(value.files) ||
        !value.files.every(
          (file: unknown) =>
            typeof file === "object" &&
            file !== null &&
            "path" in file &&
            typeof file.path === "string" &&
            "data" in file &&
            typeof file.data === "string",
        )
      )
        throw new Error(gt`Enter a valid exported Skill bundle.`);
      return { kind: "bundle", files: value.files };
    }
    return { kind: sourceKind, path: (initialPath && !location ? initialPath : location).trim() };
  };
  const doPreview = () =>
    run(async () => {
      const selected = source();
      const result = await center.execute({ type: "preview", source: selected });
      if (dialog?.kind === "update" && result.skill.name !== asset?.name) {
        throw new Error(gt`The package name does not match the Skill being updated.`);
      }
      setPreview({ source: selected, result });
    });
  const install = () =>
    run(async () => {
      if (!preview) return;
      if (preview.from && !canTransferAsset(preview.from, center.environmentId, "skill")) {
        setPreview(null);
        setView("choice");
        throw new Error(denied);
      }
      const result = await center.execute({
        type: "install",
        source: preview.source,
        version: preview.result.skill.version,
        ...(preview.result.skill.previousVersion
          ? { expectedVersion: preview.result.skill.previousVersion }
          : {}),
      });
      close();
      select("skill", result.skill.name);
      center.refresh();
    });
  const skillAction = (type: "rollback" | "reinstall" | "uninstall" | "export", target: Asset) =>
    run(async () => {
      if (!target.skill) return;
      const result = await center.execute({
        type,
        name: target.name,
        expectedVersion: target.skill.version,
      });
      if (type === "export") {
        if (!result.bundle) throw new Error(gt`No bundle was returned.`);
        downloadJson(`${target.name}.skill.json`, result.bundle);
      } else {
        center.refresh();
      }
      close();
    });
  const showSkill =
    (dialog?.kind === "import" && asset?.kind === "skill") ||
    view === "skill" ||
    (view === "transfer" && preview !== null);
  return (
    <>
      <Dialog
        open={dialog !== null}
        onOpenChange={(open) => {
          if (!open && !busy) close();
        }}
      >
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {dialog?.kind === "add"
                ? gt`Add asset`
                : dialog?.kind === "remove"
                  ? gt`Uninstall Skill`
                  : dialog?.kind === "update"
                    ? gt`Manage Skill version`
                    : dialog?.kind === "edit"
                      ? gt`Export asset`
                      : gt`Import asset`}
            </DialogTitle>
            <DialogDescription>
              {showSkill ? (
                <T>
                  Review the package before installing it. Installing does not run scripts or
                  install dependencies.
                </T>
              ) : (
                <T>Manage assets in this environment.</T>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {dialog?.kind === "add" && view === "choice" && (
              <div className="grid gap-2">
                <Button variant="outline" onClick={() => setView("skill")}>
                  <T>Import a Skill</T>
                </Button>
                <Button
                  variant="outline"
                  disabled={!canEdit}
                  onClick={() => {
                    close();
                    servers.add();
                  }}
                >
                  <T>Add an MCP server</T>
                </Button>
                <Button variant="outline" disabled={!canEdit} onClick={() => setView("mcp-json")}>
                  <T>Import MCP JSON</T>
                </Button>
                {center.directEnvironments.length > 1 && (
                  <Button variant="outline" onClick={() => setView("transfer")}>
                    <T>Import from another environment</T>
                  </Button>
                )}
                <Button
                  variant="outline"
                  disabled={!canManageMcp}
                  onClick={() => setView("discover")}
                >
                  <T>Discover MCP servers</T>
                </Button>
                {!canEdit && (
                  <p className="text-xs text-muted-foreground">
                    {lockedReason ?? (
                      <T>
                        Changing MCP servers requires permission to manage providers and settings.
                      </T>
                    )}
                  </p>
                )}
              </div>
            )}
            {view === "discover" && (
              <AgentMcpServerRows
                environmentId={center.environmentId}
                configs={configs}
                serversOff={settings?.disabledAgentMcpServers ?? []}
                projectOverrides={settings?.projectSettingsOverrides ?? {}}
                canSwitch={canWrite && settings !== null}
                canAdd={canEdit}
                addLockedReason={lockedReason}
                editDisabledReason={undefined}
                onImport={(found, name) => {
                  close();
                  servers.importServer(found, name);
                }}
              />
            )}
            {dialog?.kind === "add" && view === "mcp-json" && (
              <McpJsonImport
                canEdit={canEdit}
                onBack={() => setView("choice")}
                onSelect={(found) => {
                  if (!canEdit || !found.transport) return;
                  close();
                  servers.importServer(
                    found,
                    suggestMcpServerName(found.name, new Set(Object.keys(configs))),
                  );
                }}
              />
            )}
            {dialog?.kind === "add" && view === "transfer" && preview === null && (
              <AssetTransfer
                center={center}
                canEdit={canEdit}
                busy={busy}
                onBack={() => setView("choice")}
                onMcp={(server) => {
                  if (!canEdit || !server.transport) return;
                  close();
                  servers.importServer(
                    server,
                    suggestMcpServerName(server.name, new Set(Object.keys(configs))),
                  );
                }}
                onSkill={(source, result, from) => setPreview({ source, result, from })}
                run={run}
              />
            )}
            {dialog?.kind === "import" && asset?.kind === "mcp" && (
              <div className="grid gap-3">
                <p className="text-sm text-muted-foreground">
                  <T>Import this server without changing the original agent configuration.</T>
                </p>
                <Button
                  disabled={!canEdit || !asset.discovered?.transport}
                  onClick={() => {
                    if (asset.discovered?.transport) {
                      const found = asset.discovered;
                      close();
                      servers.importServer(
                        found,
                        suggestMcpServerName(found.name, new Set(Object.keys(configs))),
                      );
                    }
                  }}
                >
                  <T>Review server configuration</T>
                </Button>
                {asset.discovered && !asset.discovered.transport && (
                  <p className="text-xs text-muted-foreground">
                    <T>This server uses an unsupported transport and cannot be imported.</T>
                  </p>
                )}
              </div>
            )}
            {showSkill &&
              (!preview ? (
                <div className="grid gap-4">
                  <ToggleGroup
                    aria-label={gt`Skill source`}
                    value={[sourceKind]}
                    onValueChange={(values) => {
                      const value = values[0];
                      if (
                        value === "directory" ||
                        value === "zip" ||
                        value === "git" ||
                        value === "bundle"
                      ) {
                        setSourceKind(value);
                        setLocation("");
                      }
                    }}
                  >
                    <ToggleGroupItem value="directory">
                      <T>Directory</T>
                    </ToggleGroupItem>
                    <ToggleGroupItem value="zip">ZIP</ToggleGroupItem>
                    <ToggleGroupItem value="git">
                      <T>Git</T>
                    </ToggleGroupItem>
                    <ToggleGroupItem value="bundle">
                      <T>Bundle</T>
                    </ToggleGroupItem>
                  </ToggleGroup>
                  <label className="grid gap-1.5 text-sm">
                    <span>
                      {sourceKind === "git" ? (
                        <T>Repository URL</T>
                      ) : sourceKind === "bundle" ? (
                        <T>Exported bundle JSON</T>
                      ) : sourceKind === "zip" ? (
                        <T>ZIP path on the environment</T>
                      ) : (
                        <T>Directory path on the environment</T>
                      )}
                    </span>
                    {sourceKind === "bundle" ? (
                      <Textarea
                        value={location}
                        onChange={(event) => setLocation(event.target.value)}
                        rows={6}
                      />
                    ) : (
                      <Input
                        value={location}
                        placeholder={sourceKind === "directory" ? initialPath : undefined}
                        onChange={(event) => setLocation(event.target.value)}
                      />
                    )}
                  </label>
                  {sourceKind === "git" && (
                    <>
                      <label className="grid gap-1.5 text-sm">
                        <T>Git ref (optional)</T>
                        <Input value={gitRef} onChange={(event) => setGitRef(event.target.value)} />
                      </label>
                      <label className="grid gap-1.5 text-sm">
                        <T>Subdirectory (optional)</T>
                        <Input value={subdir} onChange={(event) => setSubdir(event.target.value)} />
                      </label>
                    </>
                  )}
                  <Button
                    disabled={
                      !center.canInstall ||
                      busy ||
                      !(location.trim() || (sourceKind === "directory" && initialPath))
                    }
                    onClick={() => void doPreview()}
                  >
                    <T>Preview package</T>
                  </Button>
                </div>
              ) : (
                <div className="grid gap-3">
                  <div>
                    <h3 className="font-semibold">{preview.result.skill.name}</h3>
                    <p className="text-sm text-muted-foreground">
                      {preview.result.skill.description}
                    </p>
                  </div>
                  <p className="break-all text-xs text-muted-foreground">
                    <T>Package fingerprint</T>: {preview.result.skill.version}
                  </p>
                  {preview.result.skill.installationPath && (
                    <div className="min-w-0 text-xs text-muted-foreground">
                      <p>
                        <T>Installation path</T>
                      </p>
                      <p className="mt-1 break-all font-mono">
                        {preview.result.skill.installationPath}
                      </p>
                    </div>
                  )}
                  {preview.result.skill.previousVersion && (
                    <p className="text-xs text-warning">
                      <T>Installing will replace the existing managed Skill with this name.</T>
                    </p>
                  )}
                  <p className="text-sm font-medium">
                    <T>Package files</T>
                  </p>
                  <ul className="max-h-48 overflow-auto rounded-md border text-xs">
                    {preview.result.skill.files.map((file) => (
                      <li key={file} className="break-all border-b px-3 py-2 last:border-0">
                        {file}
                      </li>
                    ))}
                  </ul>
                  {preview.result.readme && (
                    <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-xs">
                      {preview.result.readme}
                    </pre>
                  )}
                  <p className="rounded-md bg-muted p-3 text-xs text-muted-foreground">
                    <T>
                      Review the source and files before installing. Scripts in this package may be
                      used later by agents.
                    </T>
                  </p>
                  <div className="flex gap-2">
                    <Button variant="outline" onClick={() => setPreview(null)} disabled={busy}>
                      <T>Back</T>
                    </Button>
                    <Button disabled={busy || !center.canInstall} onClick={() => void install()}>
                      <T>Confirm installation</T>
                    </Button>
                  </div>
                </div>
              ))}
            {dialog?.kind === "remove" && asset?.skill && (
              <div className="grid gap-3">
                <p className="text-sm">
                  <T>Remove this installed package? The original source is not changed.</T>
                </p>
                <Button
                  variant="destructive"
                  disabled={busy || !center.canInstall}
                  onClick={() => void skillAction("uninstall", asset)}
                >
                  <T>Uninstall</T>
                </Button>
              </div>
            )}
            {dialog?.kind === "update" && asset?.skill && view !== "skill" && (
              <div className="grid gap-3">
                <p className="break-all text-sm text-muted-foreground">
                  <T>Current version</T>: {asset.skill.version}
                </p>
                <Button
                  variant="outline"
                  disabled={busy || !center.canInstall}
                  onClick={() => setView("skill")}
                >
                  <T>Update from a source</T>
                </Button>
                <Button
                  variant="outline"
                  disabled={busy || !center.canInstall}
                  onClick={() => void skillAction("reinstall", asset)}
                >
                  <T>Reinstall current version</T>
                </Button>
                {asset.skill.previousVersion && (
                  <Button
                    variant="outline"
                    disabled={busy || !center.canInstall}
                    onClick={() => void skillAction("rollback", asset)}
                  >
                    <T>Roll back</T>
                  </Button>
                )}
              </div>
            )}
            {dialog?.kind === "edit" && asset && (
              <div className="grid gap-3">
                <p className="text-sm text-muted-foreground">
                  {asset.kind === "mcp" ? (
                    <T>
                      Addresses, commands, arguments, headers and environment values are redacted.
                      Fill them in before using this configuration.
                    </T>
                  ) : (
                    <T>Export the installed package as a bundle.</T>
                  )}
                </p>
                <Button
                  disabled={busy || (asset.kind === "skill" ? !asset.skill : !asset.mcp)}
                  onClick={() => {
                    if (asset.kind === "skill") void skillAction("export", asset);
                    else if (asset.mcp) {
                      downloadJson(`${asset.name}.mcp.json`, redactedMcp(asset.name, asset.mcp));
                      close();
                    }
                  }}
                >
                  <T>Export</T>
                </Button>
              </div>
            )}
            {failure && (
              <p role="alert" className="mt-3 text-sm text-destructive-foreground">
                {failure}
              </p>
            )}
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button variant="outline" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      {servers.dialog}
    </>
  );
}

function McpJsonImport({
  canEdit,
  onBack,
  onSelect,
}: {
  readonly canEdit: boolean;
  readonly onBack: () => void;
  readonly onSelect: (server: AgentMcpServer) => void;
}) {
  const gt = useGT();
  const [json, setJson] = useState("");
  const [parsed, setParsed] = useState<readonly AgentMcpServer[] | null>(null);
  const [invalid, setInvalid] = useState(false);
  const review = () => {
    try {
      const result = parseMcpImport(json);
      setParsed(result?.length ? result : null);
      setInvalid(!result?.length);
    } catch {
      setParsed(null);
      setInvalid(true);
    }
  };
  return (
    <div className="grid gap-3">
      <label className="grid gap-1.5 text-sm">
        <span>
          <T>Paste an mcpServers object without secrets. Review each server before saving.</T>
        </span>
        <Textarea
          value={json}
          onChange={(event) => {
            setJson(event.target.value);
            setParsed(null);
            setInvalid(false);
          }}
          rows={7}
          spellCheck={false}
          autoComplete="off"
        />
      </label>
      {invalid && (
        <p role="alert" className="text-sm text-destructive-foreground">
          <T>Invalid MCP configuration.</T>
        </p>
      )}
      <div className="flex gap-2">
        <Button variant="outline" onClick={onBack}>
          <T>Back</T>
        </Button>
        <Button disabled={!canEdit || !json.trim()} onClick={review}>
          <T>Review server configuration</T>
        </Button>
      </div>
      {parsed && (
        <div className="grid gap-2" aria-label={gt`Import MCP JSON`}>
          {parsed.map((server) => (
            <Button
              key={server.name}
              variant="outline"
              disabled={!canEdit || !server.transport}
              onClick={() => onSelect(server)}
            >
              {server.name}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
