import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthStandardClientScopes,
  type AgentMcpServer,
  type EnvironmentId,
  type SkillPackageBundle,
  type SkillPackageResult,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { readEnvironment } from "../../state/environments";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { TransferPicker } from "./TransferPicker";
import { mcpTransferTemplate } from "./mcpImport";
import type { AssetCenterProps } from "./model";

interface TransferProps {
  center: AssetCenterProps;
  canEdit: boolean;
  busy: boolean;
  onBack: () => void;
  onMcp: (server: AgentMcpServer) => void;
  onSkill: (source: SkillPackageBundle, result: SkillPackageResult, from: EnvironmentId) => void;
  run: (action: () => Promise<void>) => Promise<void>;
}

export function AssetTransfer(props: TransferProps) {
  const gt = useGT();
  const { center, busy, onBack } = props;
  const [selected, setSelected] = useState<EnvironmentId | null>(null);
  const sources = center.directEnvironments.filter((e) => e.environmentId !== center.environmentId);
  const source = sources.find((e) => e.environmentId === selected);
  const target = center.directEnvironments.find((e) => e.environmentId === center.environmentId);
  const label = (item: Endpoint) =>
    center.directEnvironments.some(
      (other) => other.label === item.label && other.environmentId !== item.environmentId,
    )
      ? `${item.label} · ${item.environmentId}`
      : item.label;
  return (
    <div className="grid min-w-0 gap-3">
      <Select value={source?.environmentId ?? null} onValueChange={setSelected} disabled={busy}>
        <SelectTrigger aria-label={gt`Source environment`}>
          <SelectValue>{source ? label(source) : gt`Select environment`}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {sources.map((item) => (
            <SelectItem key={item.environmentId} value={item.environmentId}>
              {label(item)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {source && target ? (
        <SourceAssets
          key={source.environmentId}
          {...props}
          source={{ ...source, label: label(source) }}
          target={{ ...target, label: label(target) }}
        />
      ) : !sources.length || selected ? (
        <p role="alert" className="text-sm text-muted-foreground">
          <T>Connect directly to an environment to manage its assets.</T>
        </p>
      ) : null}
      {(!source || !target) && (
        <Button variant="outline" disabled={busy} onClick={onBack}>
          <T>Back</T>
        </Button>
      )}
    </div>
  );
}

type Endpoint = AssetCenterProps["directEnvironments"][number];

// Permissions and connection routes can change between export, preview and installation.
export function canTransferAsset(from: EnvironmentId, to: EnvironmentId, kind: "skill" | "mcp") {
  const scopes =
    kind === "skill"
      ? AuthStandardClientScopes
      : [AuthProvidersManageScope, AuthSettingsWriteScope];
  return (
    from !== to &&
    [from, to].every((id) => {
      const current = readEnvironment(id);
      return (
        current?.connection.phase === "connected" &&
        current.entry.target._tag !== "PersonalClusterConnectionTarget" &&
        scopes.every((scope) => readEnvironmentScope(id, scope))
      );
    })
  );
}

function SourceAssets({
  center,
  canEdit,
  busy,
  onBack,
  onSkill,
  onMcp,
  run,
  source,
  target,
}: TransferProps & { source: Endpoint; target: Endpoint }) {
  const gt = useGT();
  const m = useMessages();
  const id = source.environmentId;
  const canExport = useAtomValue(serverEnvironment.managePackage.permissionAtom(id));
  const canRead = useEnvironmentScope(id, AuthProvidersManageScope);
  const canConfigure = useEnvironmentScope(id, AuthSettingsWriteScope);
  const canTransferSkill = canExport && center.canInstall;
  const canTransferMcp = canRead && canConfigure && canEdit;
  const transfer = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel the export RPC on disconnect or revocation so late bundles cannot be forwarded.
  useEffect(() => {
    if (!canTransferSkill) return;
    return () => transfer.current?.abort();
  }, [canTransferSkill]);
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(id));
  const packages = useEnvironmentQuery(
    canTransferSkill ? serverEnvironment.skillPackages({ environmentId: id, input: {} }) : null,
    m,
  );
  const manage = useAtomCommand(serverEnvironment.managePackage, { reportFailure: false });
  const servers = canTransferMcp ? settings?.mcpServers : undefined;
  const denied = gt`This connection lacks permission to change settings on the selected environment.`;
  if (!canTransferSkill && !canTransferMcp) return <p role="alert">{denied}</p>;
  return (
    <>
      {packages.error && (
        <div className="flex items-center gap-2 text-sm text-destructive-foreground" role="alert">
          {packages.error}
          <Button variant="outline" disabled={busy} onClick={packages.refresh}>
            <T>Retry</T>
          </Button>
        </div>
      )}
      {(packages.isPending && !packages.data) || (canTransferMcp && !settings) ? (
        <p className="text-sm text-muted-foreground">
          <T>Loading…</T>
        </p>
      ) : (
        <TransferPicker
          source={source.label}
          target={target.label}
          busy={busy}
          onBack={onBack}
          skills={packages.data?.filter((skill) => skill.installed) ?? []}
          servers={Object.keys(servers ?? {})}
          onMcp={(name) =>
            void run(async () => {
              if (!canTransferAsset(id, target.environmentId, "mcp")) throw new Error(denied);
              if (servers && Object.hasOwn(servers, name))
                onMcp(mcpTransferTemplate(name, servers[name]!));
            })
          }
          onSkill={(skill) =>
            void run(async () => {
              const validate = () => {
                if (!canTransferAsset(id, target.environmentId, "skill")) throw new Error(denied);
              };
              validate();
              const controller = new AbortController();
              transfer.current = controller;
              const exported = await manage(
                {
                  environmentId: id,
                  input: {
                    command: { type: "export", name: skill.name, expectedVersion: skill.version },
                  },
                },
                { signal: controller.signal },
              );
              controller.signal.throwIfAborted();
              if (exported._tag === "Failure")
                throw new Error(formatEnvironmentQueryError(exported.cause, m));
              const { bundle } = exported.value;
              if (!bundle || bundle.kind !== "bundle") throw new Error(gt`No bundle was returned.`);
              validate();
              const preview = await center.execute({ type: "preview", source: bundle });
              controller.signal.throwIfAborted();
              validate();
              if (preview.skill.version !== skill.version || preview.skill.name !== skill.name) {
                throw new Error(gt`The Skill changed. Review it again before installing.`);
              }
              onSkill(bundle, preview, id);
            })
          }
        />
      )}
    </>
  );
}
