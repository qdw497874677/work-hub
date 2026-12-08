import { useAtomValue } from "@effect/atom-react";
import { isPersonalNetworkOwner } from "@t3tools/client-runtime/connection";
import { createPersonalNetworkEnvironmentAtoms } from "@t3tools/client-runtime/state/personalNetwork";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthStandardClientScopes,
  type EnvironmentId,
  type PersonalNetworkJoinAction,
  type PersonalNetworkStatus,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironmentHttpBaseUrl } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentSessionState, usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { SettingsRow } from "./settingsLayout";
import { PersonalNetworkEnrollment } from "./PersonalNetworkEnrollment";
import { PersonalNetworkJoinRequests } from "./PersonalNetworkJoinRequests";
import { isNonLoopbackHttpPage, PersonalNetworkHttpConsent } from "./PersonalNetworkHttpConsent";
import {
  defaultListenerHost,
  PersonalNetworkListener,
  validGatewayAddress,
  validListener,
} from "./PersonalNetworkListener";
import { PersonalNetworkTrustNotice } from "./PersonalNetworkTrustNotice";

const network = createPersonalNetworkEnvironmentAtoms(connectionAtomRuntime);

export function PersonalNetworkMembers({
  environmentId,
  environmentLabel,
  status,
  onChanged,
}: {
  environmentId: EnvironmentId;
  environmentLabel: string;
  status: PersonalNetworkStatus;
  onChanged: () => void;
}) {
  const gt = useGT();
  const members = useEnvironmentQuery(network.members({ environmentId, input: {} }));
  const identity = useEnvironmentQuery(network.identity({ environmentId, input: {} }));
  const session = useEnvironmentSessionState(environmentId);
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const permissions = session.data?.permissions ?? session.data?.scopes;
  const fullAccess =
    !session.hasError &&
    session.data?.authenticated === true &&
    AuthStandardClientScopes.every((scope) => permissions?.includes(scope));
  const canJoin = useAtomValue(network.join.permissionAtom(environmentId));
  const canConsent = useAtomValue(network.consent.permissionAtom(environmentId));
  const canEnroll = useAtomValue(network.enroll.permissionAtom(environmentId));
  const canEnable = useAtomValue(
    network.setEnabled.permissionAtom(environmentId, { enabled: true }),
  );
  const join = useAtomCommand(network.join, { reportFailure: false });
  const consent = useAtomCommand(network.consent, { reportFailure: false });
  const enroll = useAtomCommand(network.enroll, { reportFailure: false });
  const setEnabled = useAtomCommand(network.setEnabled, { reportFailure: false });
  const baseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const [mode, setMode] = useState<"create" | "join" | null>(null);
  const defaultHost = (() => {
    try {
      return baseUrl ? new URL(baseUrl).hostname : "";
    } catch {
      return "";
    }
  })();
  const [hostInput, setHost] = useState<string | null>(null);
  const host = hostInput ?? defaultHost;
  const [bindHostInput, setBindHost] = useState<string | null>(null);
  const bindHost = bindHostInput ?? defaultListenerHost(baseUrl);
  const [port, setPort] = useState("43173");
  const [repairOpen, setRepairOpen] = useState(false);
  const [repairHost, setRepairHost] = useState("");
  const [repairPort, setRepairPort] = useState("43173");
  const [capsule, setCapsule] = useState("");
  const [output, setOutput] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [gateway, setGateway] = useState<{ id: string; pin: string; host: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removeId, setRemoveId] = useState<string | null>(null);
  const allowed = fullAccess && canJoin && status.problem !== "policy";
  const snapshot = members.data;
  const showHttpConsent =
    prepared !== null &&
    !session.hasError &&
    session.data !== undefined &&
    session.data !== null &&
    isNonLoopbackHttpPage(window.location.origin) &&
    isPersonalNetworkOwner({
      ownerEnvironmentId: environmentId,
      browserOrigin: window.location.origin,
      target: prepared.target,
      httpAuthorization: prepared.httpAuthorization,
      capability: prepared.descriptor?.capabilities.personalNetworkNativeRoute === true,
      session: session.data,
    });
  const joiningState = snapshot?.joining?.state ?? null;
  const previousJoiningState = useRef(joiningState);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Sync status queries after background enrollment changes.
  useEffect(() => {
    if (previousJoiningState.current && !joiningState) {
      onChanged();
      identity.refresh();
    }
    previousJoiningState.current = joiningState;
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Query callbacks are unstable; only the join transition should trigger refresh.
  }, [joiningState]);
  const advertisedHost = host.trim().replace(/^\[|\]$/g, "");
  const validHost = validGatewayAddress(advertisedHost);

  async function run(action: PersonalNetworkJoinAction) {
    setBusy(true);
    setError(null);
    setMessage(null);
    const result = await join({ environmentId, input: action });
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(cause instanceof Error ? cause.message : gt`The request failed.`);
    } else if (AsyncResult.isSuccess(result)) {
      if (!result.value.ok) setError(result.value.message ?? gt`The request failed.`);
      else {
        setMessage(result.value.message);
        if (action.type === "inspect") {
          setGateway(result.value.gateway);
          setConfirmed(false);
          if (!result.value.gateway) setError(gt`Could not inspect this invitation.`);
        }
        if (action.type === "create") {
          if (result.value.capsule) setOutput(result.value.capsule);
          else setError(gt`No invitation was returned. Try again.`);
        }
        if (action.type === "join") {
          setCapsule("");
          setConfirmed(false);
          setMode(null);
        }
        onChanged();
        identity.refresh();
      }
    }
    setBusy(false);
  }

  async function create() {
    if (!validHost || (!status.configured && !validListener(bindHost, port))) return;
    if (!status.configured) {
      setBusy(true);
      setError(null);
      const initialized = await enroll({
        environmentId,
        input: {
          type: "init",
          role: "gateway",
          listen: { host: bindHost.trim().replace(/^\[|\]$/g, ""), port: Number(port) },
        },
      });
      if (!AsyncResult.isSuccess(initialized) || !initialized.value.ok) {
        setError(
          AsyncResult.isSuccess(initialized)
            ? (initialized.value.message ?? gt`Could not set up this machine.`)
            : gt`Could not set up this machine.`,
        );
        setBusy(false);
        onChanged();
        return;
      }
      const enabled = await setEnabled({ environmentId, input: { enabled: true } });
      if (!AsyncResult.isSuccess(enabled) || !enabled.value.enabled || !enabled.value.running) {
        setError(gt`The network could not be enabled. Check its status and try again.`);
        setBusy(false);
        onChanged();
        return;
      }
      onChanged();
      identity.refresh();
    }
    await run({ type: "create", advertisedHost });
  }

  async function repairListener() {
    if (!validListener(repairHost, repairPort) || !fullAccess || !canEnroll || busy) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    const result = await enroll({
      environmentId,
      input: {
        type: "listen",
        listen: { host: repairHost.trim().replace(/^\[|\]$/g, ""), port: Number(repairPort) },
      },
    });
    if (!AsyncResult.isSuccess(result) || !result.value.ok) {
      setError(
        AsyncResult.isSuccess(result)
          ? (result.value.message ?? gt`Could not update the listener.`)
          : gt`Could not update the listener.`,
      );
    } else {
      setRepairOpen(false);
      setOutput(null);
      setMessage(
        gt`Listener updated. Existing machines may need to rejoin using a new invitation.`,
      );
      onChanged();
    }
    setBusy(false);
  }

  async function remove() {
    if (!removeId) return;
    setBusy(true);
    setError(null);
    const result = await enroll({ environmentId, input: { type: "remove", peerId: removeId } });
    if (!AsyncResult.isSuccess(result) || !result.value.ok)
      setError(
        AsyncResult.isSuccess(result)
          ? (result.value.message ?? gt`Could not remove this machine.`)
          : gt`Could not remove this machine.`,
      );
    else {
      setRemoveId(null);
      onChanged();
      identity.refresh();
    }
    setBusy(false);
  }

  return (
    <>
      {showHttpConsent && snapshot?.httpAccessAllowed !== undefined ? (
        <PersonalNetworkHttpConsent
          allowed={snapshot.httpAccessAllowed}
          busy={busy}
          canChange={canConsent}
          onChange={(allow) =>
            void (async () => {
              setBusy(true);
              setError(null);
              const result = await consent({ environmentId, input: { allow } });
              if (AsyncResult.isFailure(result)) {
                const cause = squashAtomCommandFailure(result);
                setError(cause instanceof Error ? cause.message : gt`The request failed.`);
              } else if (AsyncResult.isSuccess(result) && result.value.allowed !== allow) {
                setError(gt`The setting could not be saved.`);
              }
              setBusy(false);
            })()
          }
        />
      ) : null}
      <SettingsRow
        title={gt`Machines`}
        description={gt`Machines connected to this personal network.`}
      >
        {members.error ? (
          <p className="mt-3 text-sm text-destructive" role="alert">
            {members.error}
          </p>
        ) : !snapshot ? (
          <p className="mt-3 text-sm text-muted-foreground">{gt`Loading machines…`}</p>
        ) : (
          <div className="mt-3 divide-y rounded-lg border">
            <div className="flex items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <p className="text-sm font-medium">
                  {environmentLabel}{" "}
                  <span className="font-normal text-muted-foreground">· {gt`This machine`}</span>
                </p>
                <p className="text-xs text-muted-foreground">
                  {status.role === "gateway"
                    ? gt`Gateway`
                    : status.role === "member"
                      ? gt`Member`
                      : gt`Not set up`}
                </p>
              </div>
              <span className="shrink-0 text-xs text-muted-foreground">
                {snapshot.running ? gt`Online` : gt`Offline`}
              </span>
            </div>
            {snapshot.members
              .filter((member) => member.id !== identity.data?.id)
              .map((member) => (
                <div
                  key={member.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="min-w-0">
                    <p className="font-mono text-sm">{member.id.slice(0, 12)}</p>
                    <details className="text-xs text-muted-foreground">
                      <summary className="cursor-pointer">{gt`View machine ID`}</summary>
                      <span className="break-all select-all">{member.id}</span>
                    </details>
                    <p className="text-xs text-muted-foreground">
                      {member.connected ? gt`Connected` : gt`Offline`} ·{" "}
                      {member.role === "gateway" ? gt`Gateway` : gt`Member`}
                    </p>
                  </div>
                  {status.role === "gateway" || member.role === "gateway" ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!fullAccess || !canEnroll || busy}
                      onClick={() => setRemoveId(member.id)}
                    >
                      {status.role === "member" ? gt`Leave` : gt`Remove`}
                    </Button>
                  ) : null}
                </div>
              ))}
          </div>
        )}
        {removeId ? (
          <div className="mt-3 space-y-2 rounded-md border p-3">
            <p className="text-sm">
              {status.role === "member"
                ? gt`Leave this network? This removes the connection from this machine. Ask the gateway owner to remove this machine there too.`
                : gt`Remove this machine from the network? The other machine may also need to remove its local connection.`}
            </p>
            <div className="flex gap-2">
              <Button size="xs" variant="destructive" disabled={busy} onClick={() => void remove()}>
                {status.role === "member" ? gt`Leave network` : gt`Remove machine`}
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => setRemoveId(null)}
              >{gt`Cancel`}</Button>
            </div>
          </div>
        ) : null}
      </SettingsRow>
      {identity.data || snapshot?.joining ? (
        <SettingsRow
          title={gt`This machine's fingerprint`}
          description={
            <span className="break-all font-mono select-all">
              {snapshot?.joining?.memberPin ?? identity.data?.pin}
            </span>
          }
        />
      ) : null}
      {snapshot?.pending.length ? (
        <SettingsRow title={gt`Join requests`}>
          <div className="mt-3 space-y-3">
            <PersonalNetworkJoinRequests
              pending={snapshot.pending}
              busy={busy || !allowed}
              onApprove={(requestDigest, expectedMemberPin) =>
                void run({ type: "approve", requestDigest, expectedMemberPin })
              }
              onDeny={(requestDigest) => void run({ type: "deny", requestDigest })}
            />
          </div>
        </SettingsRow>
      ) : null}
      {snapshot?.joining ? (
        <SettingsRow
          title={
            snapshot.joining.state === "waiting"
              ? gt`Waiting for approval`
              : gt`Join request failed`
          }
          description={
            snapshot.joining.message ??
            gt`Ask the gateway owner to compare your fingerprint and approve your request.`
          }
        >
          <div className="mt-2">
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !allowed}
              onClick={() => void run({ type: "cancel" })}
            >{gt`Withdraw request`}</Button>
          </div>
        </SettingsRow>
      ) : null}
      {!snapshot?.joining &&
      (!status.configured ||
        status.role === "gateway" ||
        (status.role === "member" && status.peerIds.length === 0)) ? (
        <SettingsRow
          title={status.configured ? gt`Add a machine` : gt`Set up your personal network`}
          description={gt`Create an invitation on the gateway or join from another machine. Members can access this machine with standard network privileges.`}
        >
          <div className="mt-3 flex flex-wrap gap-2">
            {status.role !== "member" ? (
              <Button
                size="xs"
                disabled={!allowed || busy || (!status.configured && (!canEnroll || !canEnable))}
                onClick={() => {
                  setMode("create");
                  setOutput(null);
                  setError(null);
                }}
              >
                {status.configured ? gt`Create invitation` : gt`Create network`}
              </Button>
            ) : null}
            {!status.configured || status.role === "member" ? (
              <Button
                size="xs"
                variant="outline"
                disabled={!allowed || busy}
                onClick={() => {
                  setMode("join");
                  setError(null);
                }}
              >{gt`Join a network`}</Button>
            ) : null}
          </div>
        </SettingsRow>
      ) : null}
      {mode === "create" ? (
        <SettingsRow
          title={gt`Create an invitation`}
          description={gt`Use an address the other machine can reach. Share the invitation privately and compare your fingerprint separately.`}
        >
          <div className="mt-3 space-y-3">
            <label className="block space-y-1 text-sm">
              <span>{gt`Gateway address`}</span>
              <Input
                value={host}
                onChange={(event) => setHost(event.target.value)}
                placeholder={gt`Reachable hostname or IP address`}
              />
              <span className="block text-xs text-muted-foreground">{gt`Use a non-loopback address reachable by the other machine.`}</span>
            </label>
            {!status.configured ? (
              <PersonalNetworkListener
                host={bindHost}
                port={port}
                onHostChange={setBindHost}
                onPortChange={setPort}
              />
            ) : null}
            {!output ? (
              <Button
                size="xs"
                disabled={
                  !allowed ||
                  busy ||
                  !validHost ||
                  (!status.configured && !validListener(bindHost, port))
                }
                onClick={() => void create()}
              >
                {busy ? gt`Working…` : gt`Create invitation`}
              </Button>
            ) : (
              <>
                <Textarea
                  aria-label={gt`Invitation`}
                  readOnly
                  rows={4}
                  value={output}
                  onFocus={(event) => event.currentTarget.select()}
                />
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => void navigator.clipboard?.writeText(output).catch(() => undefined)}
                >{gt`Copy invitation`}</Button>
                <p className="text-xs text-muted-foreground">{gt`If copying is unavailable, select the invitation and copy it manually.`}</p>
              </>
            )}
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                setMode(null);
                setOutput(null);
              }}
              disabled={busy}
            >{gt`Close`}</Button>
          </div>
        </SettingsRow>
      ) : null}
      {mode === "join" ? (
        <SettingsRow
          title={gt`Join a network`}
          description={gt`Paste the invitation from the gateway owner.`}
        >
          <div className="mt-3 space-y-3">
            <PersonalNetworkTrustNotice />
            <Textarea
              aria-label={gt`Invitation`}
              rows={4}
              value={capsule}
              disabled={busy}
              onChange={(event) => {
                setCapsule(event.target.value);
                setGateway(null);
                setConfirmed(false);
              }}
            />
            {gateway ? (
              <>
                <p className="text-xs text-muted-foreground">{gt`Compare the gateway fingerprint with its owner using a separate trusted channel before sending your request.`}</p>
                <p className="break-all rounded-md bg-muted p-2 font-mono text-xs select-all">
                  {gateway.pin}
                </p>
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox checked={confirmed} onCheckedChange={setConfirmed} />
                  <span>{gt`I confirmed the fingerprints match`}</span>
                </label>
              </>
            ) : null}
            <div className="flex gap-2">
              {gateway ? (
                <Button
                  size="xs"
                  disabled={!allowed || busy || !confirmed}
                  onClick={() =>
                    void run({
                      type: "join",
                      capsule: capsule.trim(),
                      expectedGatewayPin: gateway.pin,
                    })
                  }
                >{gt`Request to join`}</Button>
              ) : (
                <Button
                  size="xs"
                  disabled={!allowed || busy || !capsule.trim()}
                  onClick={() => void run({ type: "inspect", capsule: capsule.trim() })}
                >{gt`Review invitation`}</Button>
              )}
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setMode(null);
                  setCapsule("");
                  setGateway(null);
                  setConfirmed(false);
                }}
              >{gt`Cancel`}</Button>
            </div>
          </div>
        </SettingsRow>
      ) : null}
      {error ? (
        <SettingsRow
          title={gt`Personal network request failed`}
          description={<span role="alert">{error}</span>}
        />
      ) : null}
      {message ? (
        <SettingsRow
          title={gt`Personal network`}
          description={<span role="status">{message}</span>}
        />
      ) : null}
      <SettingsRow title={gt`Advanced`}>
        {status.configured && status.role === "gateway" ? (
          <div className="mt-2 space-y-3">
            {!repairOpen ? (
              <Button
                size="xs"
                variant="outline"
                disabled={!fullAccess || !canEnroll || busy}
                onClick={() => setRepairOpen(true)}
              >{gt`Change gateway listener`}</Button>
            ) : (
              <div className="space-y-3 rounded-md border p-3">
                <p className="text-sm">{gt`Changing the listener clears active invitations. Existing machines may need to rejoin using a new invitation; their saved addresses will not change automatically.`}</p>
                <PersonalNetworkListener
                  host={repairHost}
                  port={repairPort}
                  onHostChange={setRepairHost}
                  onPortChange={setRepairPort}
                />
                <div className="flex gap-2">
                  <Button
                    size="xs"
                    disabled={
                      !fullAccess || !canEnroll || busy || !validListener(repairHost, repairPort)
                    }
                    onClick={() => void repairListener()}
                  >{gt`Save listener`}</Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => setRepairOpen(false)}
                  >{gt`Cancel`}</Button>
                </div>
              </div>
            )}
          </div>
        ) : null}
        <details className="mt-2">
          <summary className="cursor-pointer text-sm text-muted-foreground">{gt`Manual enrollment`}</summary>
          <PersonalNetworkEnrollment
            environmentId={environmentId}
            status={status}
            onChanged={onChanged}
          />
        </details>
      </SettingsRow>
    </>
  );
}
