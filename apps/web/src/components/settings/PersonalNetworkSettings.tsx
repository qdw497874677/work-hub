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
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { PersonalNetworkEnrollment } from "./PersonalNetworkEnrollment";
import { PersonalNetworkWebProjects } from "./PersonalNetworkWebProjects";

const personalNetwork = createPersonalNetworkEnvironmentAtoms(connectionAtomRuntime);

export function PersonalNetworkSettings(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly enrollmentAvailable: boolean;
  readonly webProjectsAvailable: boolean;
  readonly managedWebAccessAvailable: boolean;
  readonly projectFileReadAvailable: boolean;
}) {
  const canRead = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  return canRead ? <PersonalNetworkSection {...props} /> : null;
}

function PersonalNetworkSection({
  environmentId,
  environmentLabel,
  enrollmentAvailable,
  webProjectsAvailable,
  managedWebAccessAvailable,
  projectFileReadAvailable,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly enrollmentAvailable: boolean;
  readonly webProjectsAvailable: boolean;
  readonly managedWebAccessAvailable: boolean;
  readonly projectFileReadAvailable: boolean;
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
  const accessOnline = Boolean(
    status?.configured && status.enabled && status.running && status.peerIds.length > 0 && !busy,
  );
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
          {webProjectsAvailable && status.environmentId ? (
            <SettingsRow
              title={gt`Browser machine entry ID`}
              description={
                <span className="break-all font-mono select-all">{status.environmentId}</span>
              }
            />
          ) : null}
          {status.role ? (
            <SettingsRow
              title={gt`Role`}
              description={status.role === "gateway" ? gt`Gateway` : gt`Member`}
            />
          ) : null}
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
          {enrollmentAvailable ? (
            <PersonalNetworkEnrollment
              environmentId={environmentId}
              status={status}
              onChanged={query.refresh}
            />
          ) : (
            <SettingsRow
              title={gt`Machine enrollment`}
              description={gt`This host does not support enrollment from Settings. An administrator can configure it on the machine.`}
            />
          )}
          {webProjectsAvailable && status.configured ? (
            <PersonalNetworkWebProjects
              key={accessOnline ? "online" : "offline"}
              environmentId={environmentId}
              managedAvailable={managedWebAccessAvailable}
              projectFileReadAvailable={projectFileReadAvailable}
              online={accessOnline}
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
