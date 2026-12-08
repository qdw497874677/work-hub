import { useAtomValue } from "@effect/atom-react";
import { createPersonalNetworkEnvironmentAtoms } from "@t3tools/client-runtime/state/personalNetwork";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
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
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { PersonalNetworkEnrollment } from "./PersonalNetworkEnrollment";
import { PersonalNetworkMembers } from "./PersonalNetworkMembers";

const personalNetwork = createPersonalNetworkEnvironmentAtoms(connectionAtomRuntime);

export function PersonalNetworkPage() {
  const gt = useGT();
  const environment = usePrimaryEnvironment();
  const available =
    environment?.connection.phase === "connected" &&
    environment.serverConfig?.environment.capabilities.personalNetwork === true;
  return (
    <SettingsPageContainer>
      <SettingsSection id="personal-network" title={gt`Personal network`} variant="plain">
        <p className="px-3 text-sm text-muted-foreground sm:px-4">{gt`Manage the machines in your personal network.`}</p>
      </SettingsSection>
      {!available || !environment ? (
        <p className="px-3 text-sm text-muted-foreground">{gt`Connect a machine that supports personal network to manage it here.`}</p>
      ) : (
        <PersonalNetworkSettings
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
    </SettingsPageContainer>
  );
}

function PersonalNetworkSettings(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly enrollmentAvailable: boolean;
  readonly membersAvailable: boolean;
}) {
  const canRead = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  const gt = useGT();
  return canRead ? (
    <PersonalNetworkSection {...props} />
  ) : (
    <SettingsSection title={gt`Personal network · ${{ environment: props.environmentLabel }}`}>
      <SettingsRow
        title={gt`Personal network unavailable`}
        description={gt`Your account cannot view personal network settings on this machine.`}
      />
    </SettingsSection>
  );
}

function PersonalNetworkSection({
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
  const query = useEnvironmentQuery(personalNetwork.status({ environmentId, input: {} }));
  const canEnable = useAtomValue(
    personalNetwork.setEnabled.permissionAtom(environmentId, {
      enabled: true,
    }),
  );
  const canDisable = useAtomValue(
    personalNetwork.setEnabled.permissionAtom(environmentId, { enabled: false }),
  );
  const setEnabled = useAtomCommand(personalNetwork.setEnabled, { reportFailure: false });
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
        ? gt`This machine's policy does not allow personal network connections.`
        : status?.problem === "invalid-config"
          ? gt`The personal network configuration is invalid. Ask an administrator to check it.`
          : status?.problem === "startup-failed"
            ? gt`The personal network could not start or stop. Check the server logs.`
            : status?.problem === "persist-failed"
              ? !status.enabled && !status.running
                ? gt`The network is stopped now, but the setting could not be saved. It may start again after a restart. Retry saving.`
                : gt`The setting could not be saved. Retry saving.`
              : status?.problem;
  const change = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    const result = await setEnabled({ environmentId, input: { enabled } });
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(cause instanceof Error ? cause.message : gt`The setting could not be saved.`);
      query.refresh();
    }
    setBusy(false);
  };
  return (
    <SettingsSection title={gt`Personal network · ${{ environment: environmentLabel }}`}>
      {!status ? (
        <SettingsRow
          title={query.error ? gt`Could not load personal network` : gt`Loading personal network…`}
          description={query.error}
        />
      ) : (
        <>
          {membersAvailable ? (
            <PersonalNetworkMembers
              environmentId={environmentId}
              environmentLabel={environmentLabel}
              status={status}
              onChanged={query.refresh}
            />
          ) : enrollmentAvailable ? (
            <PersonalNetworkEnrollment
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
                    {status.running ? gt`Running` : gt`Offline`}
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
          <SettingsRow
            title={gt`Enable personal network`}
            description={
              status.configured
                ? gt`This setting applies only to this machine.`
                : enrollmentAvailable
                  ? gt`Set up this machine's identity first.`
                  : gt`Ask an administrator to provision this machine's identity and roster first.`
            }
            control={
              <Switch
                aria-label={gt`Enable personal network`}
                checked={status.enabled}
                disabled={
                  !status.configured ||
                  (!status.enabled && status.role === "member" && status.peerIds.length === 0) ||
                  !(status.enabled ? canDisable : canEnable) ||
                  busy ||
                  query.isPending
                }
                onCheckedChange={(value) => void change(value)}
              />
            }
          />
          <SettingsRow
            title={gt`Status`}
            description={status.running ? gt`Running` : gt`Not running`}
          />
          {status.role ? (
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
                <Button
                  size="xs"
                  variant="outline"
                  disabled={query.isPending}
                  onClick={query.refresh}
                >
                  {gt`Refresh`}
                </Button>
              }
            />
          ) : null}
          {problem ? (
            <SettingsRow
              title={gt`Personal network problem`}
              description={problem}
              control={
                status.problem === "persist-failed" ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy || query.isPending || !(status.enabled ? canEnable : canDisable)}
                    onClick={() => void change(status.enabled)}
                  >{gt`Retry saving`}</Button>
                ) : undefined
              }
            />
          ) : null}
          {error || query.error ? (
            <SettingsRow
              title={gt`Personal network request failed`}
              description={error ?? query.error}
            />
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}
