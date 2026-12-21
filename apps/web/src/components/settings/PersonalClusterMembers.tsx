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
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironments } from "../../state/environments";
import { useClusterRouteChoice, useClusterRouteChoices } from "../../connection/personalCluster";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentSessionState, usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";
import { QRCodeSvg } from "../ui/qr-code";
import { MonitorIcon, PlusIcon, ChevronRightIcon } from "lucide-react";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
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
const LOCAL_DEVICE = Symbol("local device");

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
  const [mode, setMode] = useState<"create" | "join" | "retire" | null>(null);
  const [hostInput, setHost] = useState<string | null>(null);
  const [bindHostInput, setBindHost] = useState<string | null>(null);
  const [networkSettingsOpen, setNetworkSettingsOpen] = useState(false);
  const [selectedDevice, setSelectedDevice] = useState<string | typeof LOCAL_DEVICE | null>(null);
  const environments = useEnvironments();
  const choices = useClusterRouteChoices();
  const snapshot = members.data;
  const joined =
    status.configured &&
    !(status.role === "member" && !status.enabled && status.peerIds.length === 0);
  const firstSetup = !status.configured || (!joined && !snapshot?.joining);
  const canAcceptInvitation = !joined || (status.role === "member" && status.peerIds.length === 0);
  const pendingInvitation = usePendingClusterInvitation(canAcceptInvitation);
  const [copiedInvitation, setCopiedInvitation] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<string>({
    onCopy: setCopiedInvitation,
    onError: () =>
      setError(gt`If copying is unavailable, select the invitation and copy it manually.`),
  });
  const [port, setPort] = useState("43173");
  const [repairOpen, setRepairOpen] = useState(false);
  const [repairHost, setRepairHost] = useState("");
  const [repairPort, setRepairPort] = useState("43173");
  const [capsule, setCapsule] = useState("");
  const [output, setOutput] = useState<string | null>(null);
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
  const bindHost = bindHostInput ?? (suggestedHost || host);
  const showingPendingInvitation =
    pendingInvitation !== null &&
    parseClusterInvitation(pendingInvitation.link) !== null &&
    allowed &&
    canAcceptInvitation &&
    mode === null &&
    !busy &&
    !removeId &&
    !selectedDevice &&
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
    setOutput(null);
    setHost(null);
    setBindHost(null);
    setPort("43173");
    setNetworkSettingsOpen(false);
    clearFeedback();
  }

  async function run(action: PersonalClusterJoinAction) {
    if (action.type === "inspect" && showingPendingInvitation) {
      setCapsule(invitationInput);
      setGateway(null);
      setMode("join");
      pendingInvitation?.clear();
    }
    if (action.type === "cancel" || action.type === "deny") pendingInvitation?.clear();
    if ((action.type === "approve" || action.type === "deny") && output) {
      setOutput(null);
      setMode(null);
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    if (action.type !== "cancel") setJoinFailed(false);
    const result = await join({ environmentId, input: action });
    if (AsyncResult.isFailure(result)) {
      setError(
        action.type === "create"
          ? gt`Check the address and connection. To change the address, wait for earlier invitations to expire.`
          : gt`The request failed. Please try again.`,
      );
      if (action.type === "join") {
        setJoinFailed(true);
        members.refresh();
      }
    } else if (AsyncResult.isSuccess(result)) {
      if (!result.value.ok) {
        setError(
          action.type === "create"
            ? gt`Check the address and connection. To change the address, wait for earlier invitations to expire.`
            : action.type === "join" || action.type === "inspect"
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
          if (!result.value.gateway) setError(gt`Could not inspect this invitation.`);
        }
        if (action.type === "create") {
          if (result.value.capsule) {
            setOutput(`work-hub://cluster/join#${result.value.capsule}`);
          } else setError(gt`No invitation was returned. Try again.`);
        }
        if (action.type === "join") {
          pendingInvitation?.clear();
          setCapsule("");
          setMode(null);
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

  const inspectPending = useEffectEvent((capsule: string) => {
    void run({ type: "inspect", capsule });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Inspect a desktop-delivered link without joining it.
  useEffect(() => {
    if (!showingPendingInvitation || !parsedCapsule) return;
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) inspectPending(parsedCapsule);
    });
    return () => {
      cancelled = true;
    };
  }, [showingPendingInvitation, parsedCapsule]);

  const clearInvitationForRequest = useEffectEvent(() => {
    setOutput(null);
    setMode(null);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- An incoming request consumes the displayed invitation.
  useEffect(() => {
    if (!snapshot?.pending.length || (mode !== "create" && !output)) return;
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) clearInvitationForRequest();
    });
    return () => {
      cancelled = true;
    };
  }, [snapshot?.pending.length, mode, output]);

  async function create() {
    if (!canCreate || !validHost || (firstSetup && !validListener(bindHost, port))) return;
    if (firstSetup) {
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
      setBusy(false);
      onChanged();
      identity.refresh();
    }
    if (!status.running || !status.enabled) {
      setBusy(true);
      const enabled = await setEnabled({ environmentId, input: { enabled: true } });
      if (!AsyncResult.isSuccess(enabled) || !enabled.value.enabled || !enabled.value.running) {
        setError(gt`The network could not be enabled. Check its status and try again.`);
        setBusy(false);
        onChanged();
        return;
      }
      setBusy(false);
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
    if (!AsyncResult.isSuccess(result) || !result.value.ok || result.value.message) {
      setError(gt`Could not update the listener. Check its status and try again.`);
      onChanged();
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
      setSelectedDevice(null);
      members.refresh();
      onChanged();
      identity.refresh();
    }
    setBusy(false);
  }

  const remoteMembers =
    snapshot?.members.filter(
      (member) => member.id !== (identity.data?.id ?? status.environmentId),
    ) ?? [];
  const extraRoutes = [...choices].filter(
    ([id, route]) =>
      route === "cluster" &&
      id !== environmentId &&
      !snapshot?.members.some((member) => member.id === id),
  );
  const canOfferRetire =
    snapshot?.supportsRetireGateway === true &&
    status.configured &&
    status.role === "gateway" &&
    status.peerIds.length === 0 &&
    remoteMembers.length === 0;
  const canRetire = canOfferRetire && allowed && canEnroll && !busy && !snapshot?.joining;

  async function retireGateway() {
    if (!canRetire) return;
    setBusy(true);
    clearFeedback();
    const result = await enroll({ environmentId, input: { type: "retire-gateway" } });
    members.refresh();
    onChanged();
    identity.refresh();
    if (!AsyncResult.isSuccess(result) || !result.value.ok) {
      setError(
        gt`Could not stop this network. Check your devices and requests, or wait for pending invitations to expire, then try again.`,
      );
    } else {
      closeFlow();
      setCopiedInvitation(null);
      setMode("join");
    }
    setBusy(false);
  }

  const selectedMember = remoteMembers.find((member) => member.id === selectedDevice);
  const localSelected = selectedDevice === LOCAL_DEVICE;
  const inviteVisible = activeMode === "create" && !snapshot?.pending.length;
  const selectedName = localSelected
    ? environmentLabel
    : (selectedMember?.label ??
      environments.environments.find((entry) => entry.environmentId === selectedDevice)?.label ??
      gt`Device`);
  const canCreate =
    allowed &&
    !busy &&
    !snapshot?.pending.length &&
    ((firstSetup ? false : status.enabled && status.running) || canEnable) &&
    (firstSetup ? canEnroll : status.configured && status.role === "gateway") &&
    !snapshot?.joining &&
    status.problem !== "invalid-config";
  const networkValid = validHost && (!firstSetup || validListener(bindHost, port));
  const joining = !!snapshot?.joining || joinFailed;
  const localHasDetails =
    !!identity.data?.pin ||
    (joined && snapshot?.conversationAccess !== undefined) ||
    (status.configured && showHttpConsent && snapshot?.httpAccessAllowed !== undefined);

  return (
    <div className="space-y-4 px-3 py-4 sm:px-4">
      {members.error ? (
        <p
          role="alert"
          className="text-sm text-destructive"
        >{gt`Could not load devices. Please try again.`}</p>
      ) : !snapshot ? (
        <p className="text-sm text-muted-foreground">{gt`Loading machines…`}</p>
      ) : (
        <>
          {!joined && !joining && remoteMembers.length === 0 && extraRoutes.length === 0 ? (
            <div className="flex min-h-64 flex-col items-center justify-center gap-3 py-8 text-center">
              <button
                type="button"
                onClick={() => localHasDetails && setSelectedDevice(LOCAL_DEVICE)}
                disabled={!localHasDetails}
                className="flex flex-col items-center gap-2 rounded-lg p-2 hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
              >
                <MonitorIcon className="size-12 text-muted-foreground" aria-hidden="true" />
                <span className="font-medium">{environmentLabel}</span>
                <span className="text-xs text-muted-foreground">{gt`This machine`}</span>
              </button>
              <p className="text-sm text-muted-foreground">{gt`Connect another device to work across your conversations.`}</p>
              <div className="flex flex-wrap justify-center gap-2">
                <Button
                  disabled={!canCreate}
                  onClick={() => {
                    closeFlow();
                    setMode("create");
                    if (!firstSetup && status.running && status.enabled && validHost) void create();
                  }}
                >
                  <PlusIcon />
                  {gt`Add device`}
                </Button>
                <Button
                  variant="ghost"
                  disabled={!allowed || busy}
                  onClick={() => {
                    closeFlow();
                    setMode("join");
                  }}
                >{gt`I have an invitation link`}</Button>
              </div>
            </div>
          ) : (
            <>
              {!joining && (status.role === "gateway" || !joined) ? (
                <div className="flex flex-wrap justify-end gap-2">
                  {canOfferRetire ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={!canRetire}
                      onClick={() => {
                        closeFlow();
                        setCopiedInvitation(null);
                        setMode("retire");
                      }}
                    >{gt`Join another network`}</Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canCreate}
                    onClick={() => {
                      setMode("create");
                      clearFeedback();
                      if (!firstSetup && status.running && status.enabled && validHost)
                        void create();
                    }}
                  >
                    <PlusIcon />
                    {gt`Add device`}
                  </Button>
                </div>
              ) : null}
              <div className="divide-y overflow-hidden rounded-lg border">
                <button
                  type="button"
                  onClick={() => localHasDetails && setSelectedDevice(LOCAL_DEVICE)}
                  disabled={!localHasDetails}
                  className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <MonitorIcon className="size-6 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{environmentLabel}</span>
                    <span className="block text-xs text-muted-foreground">
                      {gt`This machine`}
                      {joined ? <> · {snapshot.running ? gt`Online` : gt`Offline`}</> : null}
                    </span>
                  </span>
                  {localHasDetails ? (
                    <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
                  ) : null}
                </button>
                {remoteMembers.map((member) => (
                  <button
                    key={member.id}
                    type="button"
                    onClick={() => setSelectedDevice(member.id)}
                    className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <MonitorIcon className="size-6 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium">
                        {member.label ??
                          environments.environments.find(
                            (entry) => entry.environmentId === member.id,
                          )?.label ??
                          gt`Device`}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {member.connected ? gt`Connected` : gt`Offline`} ·{" "}
                        {member.role === "gateway" ? gt`Center device` : gt`Cluster device`}
                      </span>
                    </span>
                    <ChevronRightIcon className="size-4 text-muted-foreground" />
                  </button>
                ))}
                {extraRoutes.map(([id]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setSelectedDevice(id)}
                    className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-muted/50"
                  >
                    <MonitorIcon className="size-6 text-muted-foreground" />
                    <span className="flex-1 text-sm font-medium">
                      {environments.environments.find((entry) => entry.environmentId === id)
                        ?.label ?? id}
                    </span>
                    <ChevronRightIcon className="size-4 text-muted-foreground" />
                  </button>
                ))}
              </div>
              {canAcceptInvitation && !joining ? (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!allowed || busy}
                  onClick={() => {
                    closeFlow();
                    setMode("join");
                  }}
                >{gt`I have an invitation link`}</Button>
              ) : null}
            </>
          )}
          {snapshot.pending.length ? (
            <div className="space-y-3">
              <p className="text-sm font-medium">{gt`Join requests`}</p>
              <PersonalClusterJoinRequests
                pending={snapshot.pending}
                busy={busy || !allowed}
                onApprove={(requestDigest, expectedMemberPin) =>
                  void run({ type: "approve", requestDigest, expectedMemberPin })
                }
                onDeny={(requestDigest) => void run({ type: "deny", requestDigest })}
              />
            </div>
          ) : null}
          {snapshot.joining && !joinFailed ? (
            <div className="space-y-2 rounded-lg border p-4">
              <p className="text-sm font-medium">
                {snapshot.joining.state === "waiting"
                  ? snapshot.joining.reason === "network"
                    ? gt`Reconnecting…`
                    : gt`Waiting for approval`
                  : gt`Join request failed`}
              </p>
              {snapshot.joining.state !== "waiting" || snapshot.joining.reason !== "network" ? (
                <p className="text-sm text-muted-foreground">
                  {snapshot.joining.state === "waiting"
                    ? gt`Ask the center device owner to compare your fingerprint and approve your request.`
                    : invitationError(snapshot.joining.reason)}
                </p>
              ) : null}
              <p className="text-xs">{gt`This machine's fingerprint`}</p>
              <p className="break-all rounded-md bg-muted p-2 font-mono text-xs select-all">
                {snapshot.joining.memberPin}
              </p>
              <Button
                size="xs"
                variant="outline"
                disabled={busy || !allowed}
                onClick={() => void run({ type: "cancel" })}
              >
                {snapshot.joining.state === "waiting" ? gt`Withdraw request` : gt`Dismiss`}
              </Button>
            </div>
          ) : null}
        </>
      )}
      {error && activeMode !== "retire" && !inviteVisible && activeMode !== "join" ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {message ? (
        <p role="status" className="text-sm text-muted-foreground">
          {message}
        </p>
      ) : null}
      <Dialog
        open={activeMode === "retire"}
        onOpenChange={(open) => {
          if (!open && !busy) {
            closeFlow();
          }
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{gt`Stop this network?`}</DialogTitle>
            <DialogDescription>{gt`To join another network, stop this device’s network first. Active invitations will no longer work. Projects and conversation history will stay on this device. Sharing consent will be reset.`}</DialogDescription>
          </DialogHeader>
          {error ? (
            <DialogPanel>
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            </DialogPanel>
          ) : null}
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={closeFlow}>{gt`Cancel`}</Button>
            <Button
              variant="destructive"
              disabled={!canRetire}
              onClick={() => void retireGateway()}
            >
              {busy ? gt`Working…` : gt`Stop network and continue`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      <Dialog
        open={inviteVisible}
        onOpenChange={(open) => {
          if (!open && !busy) closeFlow();
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              {output
                ? gt`Add device`
                : firstSetup
                  ? gt`Allow other devices to connect?`
                  : gt`Add device`}
            </DialogTitle>
            <DialogDescription>
              {output
                ? gt`Scan the code on another device, or share the invitation link privately.`
                : gt`This device must stay online for other devices to connect through it.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {output ? (
              <div className="space-y-3">
                <p className="text-sm text-muted-foreground">{gt`Closing this window does not revoke the invitation. It expires in 10 minutes or after one use.`}</p>
                {/* The ASCII invitation fits QR byte mode at level L up to 2953 characters. */}
                {output.length <= 2953 ? (
                  <div>
                    <QRCodeSvg
                      value={output}
                      size={352}
                      level="L"
                      marginSize={4}
                      title={gt`Invitation QR code`}
                      className="mx-auto h-auto max-w-full"
                    />
                  </div>
                ) : (
                  <p className="text-sm">{gt`This invitation is too long for a QR code. Copy the link instead.`}</p>
                )}
                <p className="text-sm font-medium">{gt`This machine's fingerprint`}</p>
                {identity.data?.pin ? (
                  <p className="break-all rounded-md bg-muted p-2 font-mono text-xs select-all">
                    {identity.data.pin}
                  </p>
                ) : (
                  <p className="text-sm text-muted-foreground">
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
                <Input
                  aria-label={gt`Invitation`}
                  readOnly
                  value={output}
                  onFocus={(event) => event.currentTarget.select()}
                />
                <p className="text-xs text-muted-foreground">{gt`If copying is unavailable, select the invitation and copy it manually.`}</p>
              </div>
            ) : (
              <div className="space-y-3">
                {firstSetup ? (
                  <p className="text-sm">
                    {gt`Allow this device to accept cluster connections on the selected network address.`}{" "}
                    <span className="block break-all font-mono">
                      {bindHost || gt`No address selected`} : {port}
                    </span>
                    {gt`Devices on this network may reach this listener. Only approve devices you trust.`}
                  </p>
                ) : null}
                {!firstSetup && status.configured && !status.enabled ? (
                  <p className="text-sm">{gt`The existing network will be enabled before creating an invitation. Your settings will be kept.`}</p>
                ) : null}
                {!networkValid ? (
                  <p className="text-sm text-destructive">{gt`No suitable network address was found. Choose an address in advanced settings that the other device can reach.`}</p>
                ) : null}
                <details
                  open={networkSettingsOpen || !networkValid || !!error}
                  onToggle={(event) => setNetworkSettingsOpen(event.currentTarget.open)}
                >
                  <summary className="cursor-pointer text-sm text-muted-foreground">{gt`Advanced network settings`}</summary>
                  <div className="space-y-3 pt-3">
                    <label className="block space-y-1 text-sm">
                      <span>{gt`Gateway address`}</span>
                      <Input
                        value={host}
                        onChange={(event) => {
                          setNetworkSettingsOpen(true);
                          setHost(event.target.value);
                          clearFeedback();
                        }}
                        placeholder={gt`Reachable hostname or IP address`}
                      />
                    </label>
                    {firstSetup ? (
                      <PersonalClusterListener
                        host={bindHost}
                        port={port}
                        onHostChange={(value) => {
                          setNetworkSettingsOpen(true);
                          setBindHost(value);
                          clearFeedback();
                        }}
                        onPortChange={(value) => {
                          setNetworkSettingsOpen(true);
                          setPort(value);
                          clearFeedback();
                        }}
                      />
                    ) : null}
                  </div>
                </details>
              </div>
            )}
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={closeFlow}>{gt`Close`}</Button>
            {output ? (
              <>
                <Button variant="outline" onClick={() => setOutput(null)}>{gt`Back`}</Button>
                <Button
                  onClick={() => {
                    setError(null);
                    setCopiedInvitation(null);
                    copyToClipboard(output, output);
                  }}
                >
                  {isCopied && copiedInvitation === output ? gt`Copied` : gt`Copy invitation`}
                </Button>
              </>
            ) : (
              <Button disabled={!canCreate || !networkValid} onClick={() => void create()}>
                {busy
                  ? gt`Working…`
                  : firstSetup
                    ? gt`Allow connections and create invitation`
                    : gt`Create invitation`}
              </Button>
            )}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      <Dialog
        open={activeMode === "join"}
        onOpenChange={(open) => {
          if (!open && !busy) closeFlow();
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              {gateway ? gt`Check the center device` : gt`Use an invitation link`}
            </DialogTitle>
            <DialogDescription>
              {gateway
                ? gt`Compare the fingerprint with the one on the center device before sending your request.`
                : gt`Paste the invitation from the center device.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {!canAcceptInvitation ? (
              <p className="text-sm text-muted-foreground">{gt`Loading machines…`}</p>
            ) : null}
            <PersonalClusterTrustNotice />
            {!gateway || showingPendingInvitation ? (
              <>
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
                    clearFeedback();
                  }}
                />
                {invitationInput.trim() && !parsedCapsule ? (
                  <p
                    role="alert"
                    className="text-sm text-destructive"
                  >{gt`This invitation format is invalid.`}</p>
                ) : null}
              </>
            ) : (
              <>
                <p className="text-sm font-medium">{gateway.label ?? gt`Center device`}</p>
                <p className="break-all rounded-md bg-muted p-2 font-mono text-xs select-all">
                  {gateway.pin}
                </p>
                <p className="text-sm text-muted-foreground">{gt`Compare this fingerprint using a separate trusted channel. Do not connect if it differs.`}</p>
              </>
            )}
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={closeFlow}>{gt`Cancel`}</Button>
            {joinFailed ? null : gateway && !showingPendingInvitation ? (
              <Button
                disabled={!allowed || !canAcceptInvitation || busy || !parsedCapsule}
                onClick={() =>
                  parsedCapsule &&
                  void run({
                    type: "join",
                    capsule: parsedCapsule,
                    expectedGatewayPin: gateway.pin,
                    allowConversations: false,
                  })
                }
              >{gt`Fingerprints match, request connection`}</Button>
            ) : (
              <Button
                disabled={!allowed || !canAcceptInvitation || busy || !parsedCapsule}
                onClick={() =>
                  parsedCapsule && void run({ type: "inspect", capsule: parsedCapsule })
                }
              >{gt`Review invitation`}</Button>
            )}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      <Dialog
        open={selectedDevice !== null}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setSelectedDevice(null);
            setRemoveId(null);
            clearFeedback();
          }
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{selectedName}</DialogTitle>
            <DialogDescription>
              {localSelected
                ? gt`This machine`
                : selectedMember?.connected
                  ? gt`Connected`
                  : gt`Offline`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {localSelected ? (
              <div className="space-y-4">
                {joined && snapshot?.conversationAccess !== undefined ? (
                  <PersonalClusterConversationAccess
                    checked={snapshot.conversationAccess}
                    disabled={!allowed || busy}
                    onChange={(allow) => void run({ type: "conversations", allow })}
                  />
                ) : null}
                {status.configured &&
                showHttpConsent &&
                snapshot?.httpAccessAllowed !== undefined ? (
                  <PersonalClusterHttpConsent
                    allowed={snapshot.httpAccessAllowed}
                    busy={busy}
                    canChange={canConsent}
                    onChange={(allow) =>
                      void (async () => {
                        setBusy(true);
                        setError(null);
                        const result = await consent({ environmentId, input: { allow } });
                        if (!AsyncResult.isSuccess(result) || result.value.allowed !== allow)
                          setError(gt`The setting could not be saved.`);
                        else members.refresh();
                        setBusy(false);
                      })()
                    }
                  />
                ) : null}
                {identity.data?.pin ? (
                  <div>
                    <p className="text-sm">{gt`This machine's fingerprint`}</p>
                    <p className="break-all rounded-md bg-muted p-2 font-mono text-xs select-all">
                      {identity.data.pin}
                    </p>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="space-y-3">
                <p className="break-all text-xs text-muted-foreground">
                  {typeof selectedDevice === "string" ? selectedDevice : null}
                </p>
                {selectedMember?.conversationState === "denied" ||
                selectedMember?.conversationState === "unsupported" ? (
                  <p className="text-sm text-muted-foreground">
                    {selectedMember.conversationState === "denied"
                      ? gt`Conversation access not allowed`
                      : gt`Conversation access unavailable`}
                  </p>
                ) : null}
                {typeof selectedDevice === "string" && isEnvironmentId(selectedDevice) ? (
                  <ClusterRouteChoice environmentId={selectedDevice} />
                ) : null}
                {selectedMember &&
                (status.role === "gateway" || selectedMember.role === "gateway") ? (
                  <Button
                    variant="destructive"
                    size="xs"
                    disabled={!fullAccess || !canEnroll || busy}
                    onClick={() => setRemoveId(selectedMember.id)}
                  >
                    {status.role === "member" ? gt`Leave` : gt`Remove`}
                  </Button>
                ) : null}
              </div>
            )}
            {removeId ? (
              <div className="space-y-2 rounded-md border p-3">
                <p className="text-sm">
                  {status.role === "member"
                    ? gt`Leave the cluster? Existing independent connections, projects and history remain. Running tasks do not stop.`
                    : gt`Remove this device from the cluster? Existing independent connections, projects and history remain. Running tasks do not stop.`}
                </p>
                <div className="flex gap-2">
                  <Button
                    size="xs"
                    variant="destructive"
                    disabled={busy}
                    onClick={() => void remove()}
                  >
                    {status.role === "member" ? gt`Leave cluster` : gt`Remove machine`}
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
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </DialogPanel>
        </DialogPopup>
      </Dialog>
      <details>
        <summary className="cursor-pointer text-sm text-muted-foreground">{gt`Advanced`}</summary>
        {joined ? advanced : null}
        {status.configured && status.role === "gateway" ? (
          <div className="mt-3 space-y-3">
            {!repairOpen ? (
              <Button
                size="xs"
                variant="outline"
                disabled={!fullAccess || !canEnroll || busy}
                onClick={() => {
                  clearFeedback();
                  setRepairHost(snapshot?.listen?.host ?? "");
                  setRepairPort(String(snapshot?.listen?.port ?? 43173));
                  setRepairOpen(true);
                }}
              >{gt`Change gateway listener`}</Button>
            ) : (
              <div className="space-y-3 rounded-md border p-3">
                <p className="text-sm">{gt`Changing the listener clears active invitations. Existing machines may need to rejoin using a new invitation; their saved addresses will not change automatically.`}</p>
                <PersonalClusterListener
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
        <details className="mt-3">
          <summary className="cursor-pointer text-sm text-muted-foreground">{gt`Manual enrollment`}</summary>
          <PersonalClusterEnrollment
            environmentId={environmentId}
            status={status}
            onChanged={onChanged}
          />
        </details>
      </details>
    </div>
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
