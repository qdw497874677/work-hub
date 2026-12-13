import { useAtomValue } from "@effect/atom-react";
import { isPersonalClusterOwner } from "@t3tools/client-runtime/connection";
import { createPersonalClusterEnvironmentAtoms } from "@t3tools/client-runtime/state/personalCluster";
import {
  AuthStandardClientScopes,
  EnvironmentId,
  type PersonalClusterJoinAction,
  type PersonalClusterJoinResult,
  type PersonalClusterStatus,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironments } from "../../state/environments";
import { useClusterRouteChoice, useClusterRouteChoices } from "../../connection/personalCluster";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentSessionState, usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { SettingsRow } from "./settingsLayout";
import { PersonalClusterEnrollment } from "./PersonalClusterEnrollment";
import { PersonalClusterJoinRequests } from "./PersonalClusterJoinRequests";
import { isNonLoopbackHttpPage, PersonalClusterHttpConsent } from "./PersonalClusterHttpConsent";
import {
  PersonalClusterListener,
  validGatewayAddress,
  validListener,
} from "./PersonalClusterListener";
import { parseClusterInvitation, usePendingClusterInvitation } from "./PersonalClusterInvitation";
import { PersonalClusterConversationAccess } from "./PersonalClusterConversationAccess";
import { PersonalClusterTrustNotice } from "./PersonalClusterTrustNotice";

const network = createPersonalClusterEnvironmentAtoms(connectionAtomRuntime);
const isEnvironmentId = Schema.is(EnvironmentId);

export function PersonalClusterMembers({
  environmentId,
  environmentLabel,
  status,
  onChanged,
  advanced,
}: {
  environmentId: EnvironmentId;
  environmentLabel: string;
  status: PersonalClusterStatus;
  onChanged: () => void;
  advanced?: React.ReactNode;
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
  const [mode, setMode] = useState<"create" | "join" | "waiting" | null>(null);
  const [hostInput, setHost] = useState<string | null>(null);
  const [bindHostInput, setBindHost] = useState<string | null>(null);
  const [allowConversations, setAllowConversations] = useState(false);
  const [confirmedNetwork, setConfirmedNetwork] = useState(false);
  const environments = useEnvironments();
  const choices = useClusterRouteChoices();
  const snapshot = members.data;
  const joined =
    status.configured &&
    !(status.role === "member" && !status.enabled && status.peerIds.length === 0);
  const canAcceptInvitation = !joined || (status.role === "member" && status.peerIds.length === 0);
  const pendingInvitation = usePendingClusterInvitation(canAcceptInvitation);
  const [port, setPort] = useState("43173");
  const [repairOpen, setRepairOpen] = useState(false);
  const [repairHost, setRepairHost] = useState("");
  const [repairPort, setRepairPort] = useState("43173");
  const [capsule, setCapsule] = useState("");
  const [output, setOutput] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [gateway, setGateway] = useState<{
    id: string;
    pin: string;
    host: string;
    label?: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [joinFailed, setJoinFailed] = useState(false);
  const [removeId, setRemoveId] = useState<string | null>(null);
  const allowed = fullAccess && canJoin && status.problem !== "policy" && !!members.data;
  const suggestedHost = snapshot?.suggestedHost ?? "";
  const listenerHost = snapshot?.listen?.host ?? "";
  const host =
    hostInput ??
    (status.configured && validGatewayAddress(listenerHost) ? listenerHost : suggestedHost);
  const bindHost = bindHostInput ?? suggestedHost;
  const showingPendingInvitation =
    pendingInvitation !== null &&
    parseClusterInvitation(pendingInvitation.link) !== null &&
    allowed &&
    canAcceptInvitation &&
    mode === null &&
    !busy &&
    !removeId &&
    !repairOpen &&
    !snapshot?.joining;
  const activeMode = showingPendingInvitation ? "join" : mode;
  const invitationInput = showingPendingInvitation ? pendingInvitation.link : capsule;
  const parsedCapsule = parseClusterInvitation(invitationInput);

  const showHttpConsent =
    prepared !== null &&
    !session.hasError &&
    session.data !== undefined &&
    session.data !== null &&
    isNonLoopbackHttpPage(window.location.origin) &&
    isPersonalClusterOwner({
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

  function clearFeedback() {
    setError(null);
    setMessage(null);
    setJoinFailed(false);
  }

  function invitationError(reason: PersonalClusterJoinResult["reason"]) {
    switch (reason) {
      case "network":
        return gt`Could not reach the center device. Check the connection and try again.`;
      case "clock-skew":
        return gt`The devices' clocks differ too much. Check the date and time on both devices, then try again.`;
      case "expired":
        return gt`This invitation has expired. Ask the center device for a new one.`;
      case "rejected":
        return gt`The center device declined this request. Ask for a new invitation to try again.`;
      case "invalid":
        return gt`This invitation is invalid. Ask the center device for a new one.`;
      default:
        return gt`The request failed. Please check the invitation and try again.`;
    }
  }

  function closeFlow() {
    pendingInvitation?.clear();
    setMode(null);
    setCapsule("");
    setGateway(null);
    setConfirmed(false);
    setAllowConversations(false);
    setConfirmedNetwork(false);
    setOutput(null);
    setHost(null);
    setBindHost(null);
    setPort("43173");
    clearFeedback();
  }

  async function run(action: PersonalClusterJoinAction) {
    if (action.type === "inspect" && showingPendingInvitation) {
      setCapsule(invitationInput);
      setGateway(null);
      setConfirmed(false);
      setAllowConversations(false);
      setMode("join");
      pendingInvitation?.clear();
    }
    if (action.type === "cancel" || action.type === "deny") pendingInvitation?.clear();
    setBusy(true);
    setError(null);
    setMessage(null);
    if (action.type !== "cancel") setJoinFailed(false);
    const result = await join({ environmentId, input: action });
    if (AsyncResult.isFailure(result)) {
      setError(gt`The request failed. Please try again.`);
      if (action.type === "join") {
        setJoinFailed(true);
        members.refresh();
      }
    } else if (AsyncResult.isSuccess(result)) {
      if (!result.value.ok) {
        setError(
          action.type === "join" || action.type === "inspect"
            ? invitationError(result.value.reason)
            : gt`The request failed. Please try again.`,
        );
        if (action.type === "join") setJoinFailed(true);
        members.refresh();
      } else {
        setMessage(null);
        members.refresh();
        if (action.type === "inspect") {
          setGateway(result.value.gateway);
          setConfirmed(false);
          if (!result.value.gateway) setError(gt`Could not inspect this invitation.`);
        }
        if (action.type === "create") {
          if (result.value.capsule) setOutput(`work-hub://cluster/join#${result.value.capsule}`);
          else setError(gt`No invitation was returned. Try again.`);
        }
        if (action.type === "join") {
          pendingInvitation?.clear();
          setCapsule("");
          setConfirmed(false);
          setMode("waiting");
        }
        if (action.type === "cancel") {
          closeFlow();
          if (result.value.message) {
            setMessage(
              gt`Withdrawn on this device. The center did not confirm. Check the request there.`,
            );
          }
        }
        onChanged();
        identity.refresh();
      }
    }
    setBusy(false);
  }

  async function create() {
    if (!validHost || (!joined && (!confirmedNetwork || !validListener(bindHost, port)))) return;
    if (!joined) {
      setBusy(true);
      clearFeedback();
      const initialized = await enroll({
        environmentId,
        input: {
          type: "init",
          role: "gateway",
          listen: { host: bindHost.trim().replace(/^\[|\]$/g, ""), port: Number(port) },
        },
      });
      if (!AsyncResult.isSuccess(initialized) || !initialized.value.ok) {
        setError(gt`Could not set up this machine.`);
        setBusy(false);
        onChanged();
        return;
      }
      if (allowConversations) {
        const access = await join({ environmentId, input: { type: "conversations", allow: true } });
        if (!AsyncResult.isSuccess(access) || !access.value.ok) {
          setError(gt`Could not enable conversation access. You can try again in My cluster.`);
          setBusy(false);
          onChanged();
          return;
        }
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
    await run({ type: "create", advertisedHost, includeLabels: true });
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
      setError(gt`Could not update the listener.`);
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
    clearFeedback();
    const result = await enroll({ environmentId, input: { type: "remove", peerId: removeId } });
    if (!AsyncResult.isSuccess(result) || !result.value.ok)
      setError(gt`Could not remove this machine.`);
    else {
      setRemoveId(null);
      members.refresh();
      onChanged();
      identity.refresh();
    }
    setBusy(false);
  }

  return (
    <>
      {status.configured && showHttpConsent && snapshot?.httpAccessAllowed !== undefined ? (
        <PersonalClusterHttpConsent
          allowed={snapshot.httpAccessAllowed}
          busy={busy}
          canChange={canConsent}
          onChange={(allow) =>
            void (async () => {
              setBusy(true);
              setError(null);
              setMessage(null);
              const result = await consent({ environmentId, input: { allow } });
              if (AsyncResult.isFailure(result)) {
                setError(gt`The request failed. Please try again.`);
              } else if (AsyncResult.isSuccess(result) && result.value.allowed !== allow) {
                setError(gt`The setting could not be saved.`);
              }
              setBusy(false);
            })()
          }
        />
      ) : null}
      <SettingsRow title={gt`Devices`}>
        {members.error ? (
          <p className="mt-3 text-sm text-destructive" role="alert">
            {gt`Could not load devices. Please try again.`}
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
                  {joined && status.role === "gateway"
                    ? gt`Center device`
                    : joined && status.role === "member"
                      ? gt`Cluster device`
                      : null}
                </p>
              </div>
              <span className="shrink-0 text-xs text-muted-foreground">
                {joined ? (snapshot.running ? gt`Online` : gt`Offline`) : null}
              </span>
            </div>
            {[...choices]
              .filter(
                ([id, route]) =>
                  route === "cluster" &&
                  id !== environmentId &&
                  !snapshot.members.some((member) => member.id === id),
              )
              .map(([id]) => (
                <div
                  key={id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <p className="text-sm font-medium">
                    {environments.environments.find((entry) => entry.environmentId === id)?.label ??
                      id}
                  </p>
                  <ClusterRouteChoice environmentId={id} />
                </div>
              ))}
            {snapshot.members
              .filter((member) => member.id !== (identity.data?.id ?? status.environmentId))
              .map((member) => (
                <div
                  key={member.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium">
                      {member.label ??
                        environments.environments.find((entry) => entry.environmentId === member.id)
                          ?.label ??
                        gt`Device`}
                    </p>
                    <details className="text-xs text-muted-foreground">
                      <summary className="cursor-pointer">{gt`View machine ID`}</summary>
                      <span className="break-all select-all">{member.id}</span>
                    </details>
                    <p className="text-xs text-muted-foreground">
                      {member.connected ? gt`Connected` : gt`Offline`} ·{" "}
                      {member.role === "gateway" ? gt`Center device` : gt`Cluster device`}
                    </p>
                    {member.conversationState === "denied" ||
                    member.conversationState === "unsupported" ? (
                      <p className="text-xs text-muted-foreground">
                        {member.conversationState === "denied"
                          ? gt`Conversation access not allowed`
                          : gt`Conversation access unavailable`}
                      </p>
                    ) : null}
                  </div>
                  {isEnvironmentId(member.id) ? (
                    <ClusterRouteChoice environmentId={member.id} />
                  ) : null}
                  {status.role === "gateway" || member.role === "gateway" ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!fullAccess || !canEnroll || busy}
                      onClick={() => {
                        clearFeedback();
                        setRemoveId(member.id);
                      }}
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
                ? gt`Leave the cluster? Existing independent connections, projects and history remain. Running tasks do not stop.`
                : gt`Remove this device from the cluster? Existing independent connections, projects and history remain. Running tasks do not stop.`}
            </p>
            <div className="flex gap-2">
              <Button size="xs" variant="destructive" disabled={busy} onClick={() => void remove()}>
                {status.role === "member" ? gt`Leave cluster` : gt`Remove machine`}
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setRemoveId(null);
                  clearFeedback();
                }}
              >{gt`Cancel`}</Button>
            </div>
          </div>
        ) : null}
      </SettingsRow>
      {snapshot?.joining && !joinFailed ? (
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
            <PersonalClusterJoinRequests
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
      {snapshot?.joining && !joinFailed ? (
        <SettingsRow
          title={
            snapshot.joining.state === "waiting"
              ? gt`Waiting for approval`
              : gt`Join request failed`
          }
          description={
            snapshot.joining.state === "waiting"
              ? snapshot.joining.reason === "network"
                ? gt`The center device cannot be reached right now. Approval status will be checked again.`
                : gt`Ask the center device owner to compare your fingerprint and approve your request.`
              : invitationError(snapshot.joining.reason)
          }
        >
          <div className="mt-2">
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !allowed}
              onClick={() => void run({ type: "cancel" })}
            >
              {snapshot.joining.state === "waiting" ? gt`Withdraw request` : gt`Dismiss`}
            </Button>
          </div>
        </SettingsRow>
      ) : null}
      {(!activeMode || (activeMode === "waiting" && !snapshot?.joining)) &&
      !snapshot?.joining &&
      (!joined ||
        status.role === "gateway" ||
        (status.role === "member" && status.peerIds.length === 0)) ? (
        <SettingsRow
          title={gt`Add a device`}
          description={gt`Connect your trusted devices to work across their conversations.`}
        >
          <div className="mt-3 flex flex-wrap gap-2">
            {!joined || status.role !== "member" ? (
              <Button
                size="xs"
                disabled={!allowed || busy || (!joined && (!canEnroll || !canEnable))}
                onClick={() => {
                  closeFlow();
                  setMode("create");
                }}
              >
                {gt`Add device`}
              </Button>
            ) : null}
            {!joined || status.role === "member" ? (
              <Button
                size="xs"
                variant="outline"
                disabled={!allowed || busy}
                onClick={() => {
                  closeFlow();
                  setMode("join");
                }}
              >{gt`I have an invitation`}</Button>
            ) : null}
          </div>
        </SettingsRow>
      ) : null}
      {activeMode === "create" ? (
        <SettingsRow
          title={gt`Create an invitation`}
          description={gt`Create your cluster on a computer that is usually on. When it is off, other devices cannot contact each other through the cluster.`}
        >
          <div className="mt-3 space-y-3">
            <p className="text-sm text-muted-foreground">{gt`The invitation is private, expires and can only be used once. Share it privately with the other device.`}</p>
            {!joined && snapshot?.conversationAccess !== undefined ? (
              <PersonalClusterConversationAccess
                checked={allowConversations}
                onChange={(value) => {
                  setAllowConversations(value);
                  clearFeedback();
                }}
                disabled={busy}
              />
            ) : null}
            {!joined && snapshot?.conversationAccess === undefined ? (
              <p className="text-sm text-muted-foreground">{gt`Conversation access is not supported by this version.`}</p>
            ) : null}
            {!validHost || (!joined && !validListener(bindHost, port)) ? (
              <p className="text-sm text-muted-foreground">{gt`No suitable network address was found. Choose an address in advanced settings that the other device can reach.`}</p>
            ) : null}
            <details>
              <summary className="cursor-pointer text-sm text-muted-foreground">{gt`Advanced network settings`}</summary>
              <label className="block space-y-1 text-sm">
                <span>{gt`Gateway address`}</span>
                <Input
                  value={host}
                  onChange={(event) => {
                    setHost(event.target.value);
                    setConfirmedNetwork(false);
                    clearFeedback();
                  }}
                  placeholder={gt`Reachable hostname or IP address`}
                />
                <span className="block text-xs text-muted-foreground">{gt`Use a non-loopback address reachable by the other machine.`}</span>
              </label>
              {!joined ? (
                <PersonalClusterListener
                  host={bindHost}
                  port={port}
                  onHostChange={(value) => {
                    setBindHost(value);
                    setConfirmedNetwork(false);
                    clearFeedback();
                  }}
                  onPortChange={(value) => {
                    setPort(value);
                    setConfirmedNetwork(false);
                    clearFeedback();
                  }}
                />
              ) : null}
            </details>
            {!joined ? (
              <label className="flex items-start gap-2 text-sm">
                <Checkbox
                  checked={confirmedNetwork}
                  onCheckedChange={(value) => {
                    setConfirmedNetwork(value);
                    clearFeedback();
                  }}
                />
                <span>
                  {gt`Allow this device to accept cluster connections on the selected network address.`}{" "}
                  <span className="block text-xs text-muted-foreground">
                    {bindHost || gt`No address selected`}
                  </span>
                </span>
              </label>
            ) : null}
            {!output ? (
              <Button
                size="xs"
                disabled={
                  !allowed ||
                  busy ||
                  !validHost ||
                  (!joined && (!confirmedNetwork || !validListener(bindHost, port)))
                }
                onClick={() => void create()}
              >
                {busy ? gt`Working…` : gt`Create invitation`}
              </Button>
            ) : (
              <>
                <div className="space-y-1 text-sm">
                  <p>{gt`This machine's fingerprint`}</p>
                  {identity.data?.pin ? (
                    <p className="break-all rounded-md bg-muted p-2 font-mono text-xs select-all">
                      {identity.data.pin}
                    </p>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      {identity.error
                        ? gt`Could not load this machine's identity.`
                        : gt`Loading machine identity…`}
                      {identity.error ? (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={identity.refresh}
                        >{gt`Refresh`}</Button>
                      ) : null}
                    </p>
                  )}
                </div>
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
              onClick={closeFlow}
              disabled={busy}
            >{gt`Close`}</Button>
          </div>
        </SettingsRow>
      ) : null}
      {activeMode === "join" && !joinFailed ? (
        <SettingsRow
          title={gt`Join cluster`}
          description={gt`Paste the invitation from the center device.`}
        >
          <div className="mt-3 space-y-3">
            <PersonalClusterTrustNotice />
            <Textarea
              aria-label={gt`Invitation`}
              rows={4}
              value={invitationInput}
              disabled={busy}
              onChange={(event) => {
                if (showingPendingInvitation) {
                  pendingInvitation?.clear();
                  setMode("join");
                }
                setCapsule(event.target.value);
                setGateway(null);
                setConfirmed(false);
                setAllowConversations(false);
                clearFeedback();
              }}
            />
            {invitationInput.trim() && !parsedCapsule ? (
              <p role="alert" className="text-sm text-destructive">
                {gt`This invitation format is invalid.`}
              </p>
            ) : null}
            {gateway && !showingPendingInvitation ? (
              <>
                <p className="text-sm font-medium">{gateway.label ?? gt`Center device`}</p>
                <p className="text-xs text-muted-foreground">{gt`Compare the fingerprint with the one on the center device before sending your request.`}</p>
                <p className="break-all rounded-md bg-muted p-2 font-mono text-xs select-all">
                  {gateway.pin}
                </p>
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    checked={confirmed}
                    onCheckedChange={(value) => {
                      setConfirmed(value);
                      clearFeedback();
                    }}
                  />
                  <span>{gt`I confirmed the fingerprints match`}</span>
                </label>
                {snapshot?.conversationAccess !== undefined ? (
                  <PersonalClusterConversationAccess
                    checked={allowConversations}
                    onChange={(value) => {
                      setAllowConversations(value);
                      clearFeedback();
                    }}
                    disabled={busy}
                  />
                ) : (
                  <p className="text-sm text-muted-foreground">{gt`Conversation access is not supported by this version.`}</p>
                )}
              </>
            ) : null}
            <div className="flex gap-2">
              {gateway && !showingPendingInvitation ? (
                <Button
                  size="xs"
                  disabled={!allowed || busy || !confirmed}
                  onClick={() =>
                    void run({
                      type: "join",
                      capsule: parsedCapsule!,
                      expectedGatewayPin: gateway.pin,
                      ...(snapshot?.conversationAccess !== undefined ? { allowConversations } : {}),
                    })
                  }
                >{gt`Request to join`}</Button>
              ) : (
                <Button
                  size="xs"
                  disabled={!allowed || busy || !parsedCapsule}
                  onClick={() =>
                    parsedCapsule && void run({ type: "inspect", capsule: parsedCapsule })
                  }
                >{gt`Review invitation`}</Button>
              )}
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={closeFlow}
              >{gt`Cancel`}</Button>
            </div>
          </div>
        </SettingsRow>
      ) : null}
      {joinFailed && error ? (
        <SettingsRow
          title={gt`Join request failed`}
          description={<span role="alert">{error}</span>}
        >
          <div className="mt-2">
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void run({ type: "cancel" })}
            >{gt`Dismiss`}</Button>
          </div>
        </SettingsRow>
      ) : null}
      {error && !joinFailed && !showingPendingInvitation ? (
        <SettingsRow
          title={gt`Cluster request failed`}
          description={<span role="alert">{error}</span>}
        />
      ) : null}
      {message && !showingPendingInvitation ? (
        <SettingsRow title={gt`My cluster`} description={<span role="status">{message}</span>} />
      ) : null}
      {joined ? (
        <SettingsRow
          title={gt`Conversation access`}
          description={
            snapshot?.conversationAccess === undefined
              ? gt`Conversation access is not supported by this version.`
              : undefined
          }
        >
          {snapshot?.conversationAccess !== undefined ? (
            <div className="mt-3">
              <PersonalClusterConversationAccess
                checked={snapshot.conversationAccess}
                disabled={!allowed || busy}
                onChange={(allow) => void run({ type: "conversations", allow })}
              />
            </div>
          ) : null}
        </SettingsRow>
      ) : null}
      <details className="px-3 py-3 sm:px-4">
        <summary className="cursor-pointer text-sm text-muted-foreground">{gt`Advanced`}</summary>
        {joined ? advanced : null}
        {status.configured && status.role === "gateway" ? (
          <div className="mt-2 space-y-3">
            {!repairOpen ? (
              <Button
                size="xs"
                variant="outline"
                disabled={!fullAccess || !canEnroll || busy}
                onClick={() => {
                  clearFeedback();
                  setRepairHost("");
                  setRepairPort("43173");
                  setRepairOpen(true);
                }}
              >{gt`Change gateway listener`}</Button>
            ) : (
              <div className="space-y-3 rounded-md border p-3">
                <p className="text-sm">{gt`Changing the listener clears active invitations. Existing machines may need to rejoin using a new invitation; their saved addresses will not change automatically.`}</p>
                <PersonalClusterListener
                  host={repairHost}
                  port={repairPort}
                  onHostChange={(value) => {
                    setRepairHost(value);
                    clearFeedback();
                  }}
                  onPortChange={(value) => {
                    setRepairPort(value);
                    clearFeedback();
                  }}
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
                    onClick={() => {
                      setRepairOpen(false);
                      clearFeedback();
                    }}
                  >{gt`Cancel`}</Button>
                </div>
              </div>
            )}
          </div>
        ) : null}
        <details className="mt-2">
          <summary className="cursor-pointer text-sm text-muted-foreground">{gt`Manual enrollment`}</summary>
          <PersonalClusterEnrollment
            environmentId={environmentId}
            status={status}
            onChanged={onChanged}
          />
        </details>
      </details>
    </>
  );
}

function ClusterRouteChoice({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const choice = useClusterRouteChoice(environmentId);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!choice) return null;
  return (
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer">{gt`Connection details`}</summary>
      <div className="space-y-1 pt-2">
        <p>
          {choice.route === "disconnected"
            ? gt`Not connected`
            : choice.route === "cluster"
              ? gt`Using cluster connection`
              : gt`Using existing connection`}
        </p>
        <Button
          size="xs"
          variant="outline"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError(false);
            void choice
              .select(choice.route === "cluster" ? "direct" : "cluster")
              .catch(() => setError(true))
              .then(() => setBusy(false));
          }}
        >
          {choice.route === "cluster" ? gt`Use existing connection` : gt`Use cluster connection`}
        </Button>
        {error ? <p role="alert">{gt`Could not change connection. Please try again.`}</p> : null}
      </div>
    </details>
  );
}
