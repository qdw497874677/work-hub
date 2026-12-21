import { useAtomValue } from "@effect/atom-react";
import { createPersonalClusterEnvironmentAtoms } from "@t3tools/client-runtime/state/personalCluster";
import { AuthAccessReadScope, type EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { usePrimaryEnvironment } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { PersonalClusterEnrollment } from "./PersonalClusterEnrollment";
import { PersonalClusterMembers } from "./PersonalClusterMembers";

const personalCluster = createPersonalClusterEnvironmentAtoms(connectionAtomRuntime);

export function PersonalClusterPage() {
  const gt = useGT();
  const environment = usePrimaryEnvironment();
  const available =
    environment?.connection.phase === "connected" &&
    environment.serverConfig?.environment.capabilities.personalNetwork === true;
  return (
    <>
      {!available || !environment ? (
        <SettingsSection id="personal-cluster" title={gt`My devices`}>
          <SettingsRow
            title={gt`Device pairing unavailable`}
            description={gt`Connect to a computer that supports device pairing.`}
          />
        </SettingsSection>
      ) : (
        <PersonalClusterSettings
          key={environment.environmentId}
          environmentId={environment.environmentId}
          environmentLabel={environment.label}
          enrollmentAvailable={
            environment.serverConfig?.environment.capabilities.personalNetworkEnrollment === true
          }
          membersAvailable={
            environment.serverConfig?.environment.capabilities.personalNetworkMembers === true
          }
        />
      )}
    </>
  );
}

function PersonalClusterSettings(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly enrollmentAvailable: boolean;
  readonly membersAvailable: boolean;
}) {
  const canRead = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  const gt = useGT();
  return canRead ? (
    <PersonalClusterSection {...props} />
  ) : (
    <SettingsSection id="personal-cluster" title={gt`My devices`}>
      <SettingsRow
        title={gt`Device pairing unavailable`}
        description={gt`Your account cannot view cluster settings on this machine.`}
      />
    </SettingsSection>
  );
}

function PersonalClusterSection({
  environmentId,
  environmentLabel,
  enrollmentAvailable,
  membersAvailable,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly enrollmentAvailable: boolean;
  readonly membersAvailable: boolean;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(personalCluster.status({ environmentId, input: {} }));
  const canEnable = useAtomValue(
    personalCluster.setEnabled.permissionAtom(environmentId, {
      enabled: true,
    }),
  );
  const canDisable = useAtomValue(
    personalCluster.setEnabled.permissionAtom(environmentId, { enabled: false }),
  );
  const setEnabled = useAtomCommand(personalCluster.setEnabled, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useLiveRefresh(
    () => {
      if (!query.isPending) query.refresh();
    },
    {
      key: `personal-network:${environmentId}`,
      intervalMs: null,
      refreshOnShow: true,
    },
  );
  const status = query.data;
  const problem =
    status?.problem === "not-configured"
      ? null
      : status?.problem === "policy"
        ? gt`This machine's policy does not allow cluster connections.`
        : status?.problem === "invalid-config"
          ? gt`The cluster configuration is invalid. Ask an administrator to check it.`
          : status?.problem === "startup-failed"
            ? gt`The cluster could not start or stop. Check the server logs.`
            : status?.problem === "persist-failed"
              ? !status.enabled && !status.running
                ? gt`The network is stopped now, but the setting could not be saved. It may start again after a restart. Retry saving.`
                : gt`The setting could not be saved. Retry saving.`
              : status?.problem
                ? gt`The cluster could not be started. Check the advanced settings and try again.`
                : null;
  const change = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    const result = await setEnabled({ environmentId, input: { enabled } });
    if (AsyncResult.isFailure(result)) {
      setError(gt`The setting could not be saved.`);
      query.refresh();
    }
    setBusy(false);
  };
  const advanced = status?.configured ? (
    <>
      <SettingsRow
        title={gt`Enable device connections`}
        description={
          membersAvailable
            ? gt`Turning this off stops connections on this machine, but does not leave the network.`
            : gt`This setting applies only to this machine.`
        }
        control={
          <Switch
            aria-label={gt`Enable device connections`}
            checked={status.enabled}
            disabled={
              (!status.enabled && status.role === "member" && status.peerIds.length === 0) ||
              !(status.enabled ? canDisable : canEnable) ||
              busy ||
              query.isPending
            }
            onCheckedChange={(value) => void change(value)}
          />
        }
      />
      {!membersAvailable ? (
        <SettingsRow
          title={gt`Status`}
          description={status.running ? gt`Running` : gt`Not running`}
        />
      ) : null}
      {!membersAvailable && status.role ? (
        <SettingsRow
          title={gt`Role`}
          description={status.role === "gateway" ? gt`Gateway` : gt`Member`}
        />
      ) : null}
      {!membersAvailable ? (
        <SettingsRow
          title={gt`Peers`}
          description={gt`${{ connected: status.connectedPeerIds.length }} of ${{ total: status.peerIds.length }} connected`}
          control={
            <Button size="xs" variant="outline" disabled={query.isPending} onClick={query.refresh}>
              {gt`Refresh`}
            </Button>
          }
        />
      ) : null}
    </>
  ) : null;
  return (
    <SettingsSection id="personal-cluster" title={gt`My devices`} hideTitle>
      {!status ? (
        <SettingsRow
          title={
            query.error ? gt`Could not load devices. Please try again.` : gt`Loading machines…`
          }
          control={
            query.error ? (
              <Button
                size="xs"
                variant="outline"
                disabled={query.isPending}
                onClick={query.refresh}
              >{gt`Retry`}</Button>
            ) : null
          }
        />
      ) : (
        <>
          {membersAvailable ? (
            <PersonalClusterMembers
              environmentId={environmentId}
              environmentLabel={environmentLabel}
              status={status}
              onChanged={query.refresh}
              advanced={advanced}
            />
          ) : enrollmentAvailable ? (
            <PersonalClusterEnrollment
              environmentId={environmentId}
              status={status}
              onChanged={query.refresh}
            />
          ) : (
            <SettingsRow
              title={gt`Machines in this network`}
              description={gt`This host does not support enrollment from Settings. An administrator can configure it on the machine.`}
            >
              <div className="mt-3 divide-y rounded-md border">
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-3">
                  <span className="text-sm font-medium">{gt`This machine`}</span>
                  <span className="text-xs text-muted-foreground">
                    {status.configured ? (status.running ? gt`Running` : gt`Offline`) : null}
                  </span>
                </div>
                {status.peerIds.map((peerId) => (
                  <div
                    key={peerId}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-3"
                  >
                    <span className="font-mono text-sm">{peerId.slice(0, 12)}</span>
                    <span className="text-xs text-muted-foreground">
                      {status.running && status.connectedPeerIds.includes(peerId)
                        ? gt`Connected`
                        : gt`Offline`}
                    </span>
                  </div>
                ))}
              </div>
            </SettingsRow>
          )}
          {!membersAvailable && advanced ? (
            <details className="px-3 py-3 sm:px-4">
              <summary className="cursor-pointer text-sm text-muted-foreground">{gt`Advanced`}</summary>
              {advanced}
            </details>
          ) : null}
          {problem ? (
            <SettingsRow
              title={gt`Cluster problem`}
              description={problem}
              control={
                status.problem === "persist-failed" || status.problem === "startup-failed" ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy || query.isPending || !(status.enabled ? canEnable : canDisable)}
                    onClick={() => void change(status.enabled)}
                  >
                    {status.problem === "persist-failed" ? gt`Retry saving` : gt`Retry`}
                  </Button>
                ) : undefined
              }
            />
          ) : null}
          {error || query.error ? (
            <SettingsRow
              title={gt`Cluster request failed`}
              description={error ?? gt`Please try again.`}
            />
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}
