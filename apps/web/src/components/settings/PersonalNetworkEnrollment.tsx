import { useAtomValue } from "@effect/atom-react";
import { createPersonalNetworkEnvironmentAtoms } from "@t3tools/client-runtime/state/personalNetwork";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthStandardClientScopes,
  type EnvironmentId,
  type PersonalNetworkEnrollmentAction,
  type PersonalNetworkStatus,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { PersonalNetworkTrustNotice } from "./PersonalNetworkTrustNotice";
import { useRef, useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentSessionState } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { SettingsRow } from "./settingsLayout";

const network = createPersonalNetworkEnvironmentAtoms(connectionAtomRuntime);
type Step = "init" | "invite" | "request" | "approve" | "finish" | "remove";
type Role = "gateway" | "member";

export function PersonalNetworkEnrollment({
  environmentId,
  status,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: PersonalNetworkStatus;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const identity = useEnvironmentQuery(network.identity({ environmentId, input: {} }));
  const session = useEnvironmentSessionState(environmentId);
  const permissions = session.data?.permissions ?? session.data?.scopes;
  const fullAccess =
    !session.hasError &&
    session.data?.authenticated === true &&
    AuthStandardClientScopes.every((scope) => permissions?.includes(scope));
  const allowed = useAtomValue(network.enroll.permissionAtom(environmentId));
  const [step, setStep] = useState<Step | null>(null);
  const [selectedPeer, setSelectedPeer] = useState("");
  const canChange = fullAccess && allowed && status.problem !== "policy";
  const current = identity.data;
  return (
    <>
      <SettingsRow
        title={gt`Machine enrollment`}
        description={
          identity.error
            ? gt`Could not load this machine's identity.`
            : !identity.isSuccess
              ? gt`Loading machine identity…`
              : status.problem === "policy"
                ? gt`This machine's policy does not allow enrollment.`
                : !fullAccess
                  ? gt`Your account needs full native access to change machine enrollment.`
                  : !allowed
                    ? gt`Your account cannot change machine enrollment on this host.`
                    : current
                      ? gt`Manage the machines in this personal network.`
                      : status.configured
                        ? gt`This machine uses an older configuration. Enrollment in Settings is not available for it.`
                        : gt`Create an identity for this machine to begin.`
        }
        control={
          identity.isSuccess && !current && !status.configured ? (
            <Button
              size="xs"
              variant="outline"
              disabled={!canChange}
              onClick={() => setStep("init")}
            >{gt`Set up`}</Button>
          ) : undefined
        }
      />
      {identity.isSuccess && !current && status.configured ? (
        <SettingsRow
          title={gt`Machines in this network`}
          description={gt`This older configuration cannot be changed here.`}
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
      ) : null}
      {current ? (
        <>
          <SettingsRow
            title={gt`Machines in this network`}
            description={gt`Connection status is reported by this machine.`}
          >
            <div className="mt-3 divide-y rounded-md border">
              <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium">{gt`This machine`}</p>
                  <p className="break-all font-mono text-xs text-muted-foreground">{current.id}</p>
                </div>
                <span className="text-xs text-muted-foreground">
                  {status.running ? gt`Running` : gt`Offline`}
                </span>
              </div>
              {current.peerIds.map((peerId) => (
                <PeerRow
                  key={peerId}
                  peerId={peerId}
                  connected={status.running && status.connectedPeerIds.includes(peerId)}
                  isMember={current.role === "member" && current.peerIds.length === 1}
                  disabled={!canChange}
                  onRemove={() => {
                    setSelectedPeer(peerId);
                    setStep("remove");
                  }}
                />
              ))}
            </div>
          </SettingsRow>
          <SettingsRow
            title={gt`Machine ID`}
            description={<span className="break-all font-mono">{current.id}</span>}
          />
          <SettingsRow
            title={gt`Public fingerprint`}
            description={<span className="break-all font-mono select-all">{current.pin}</span>}
          />
          <SettingsRow
            title={gt`Enrollment steps`}
            description={gt`Compare fingerprints through a separate trusted channel.`}
          >
            <div className="mt-2">
              <PersonalNetworkTrustNotice />
            </div>
            <details className="mt-2 text-sm">
              <summary className="cursor-pointer text-muted-foreground">{gt`Advanced enrollment`}</summary>
              <div className="mt-3 flex flex-wrap gap-2">
                {current.role === "gateway" ? (
                  <>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canChange}
                      onClick={() => setStep("invite")}
                    >{gt`1. Create invitation`}</Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canChange}
                      onClick={() => setStep("approve")}
                    >{gt`3. Approve request`}</Button>
                  </>
                ) : (
                  <>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canChange}
                      onClick={() => setStep("request")}
                    >{gt`2. Request enrollment`}</Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canChange}
                      onClick={() => setStep("finish")}
                    >{gt`4. Finish enrollment`}</Button>
                  </>
                )}
              </div>
            </details>
          </SettingsRow>
        </>
      ) : null}
      {step ? (
        <EnrollmentDialog
          key={step}
          step={step}
          environmentId={environmentId}
          peerIds={current?.peerIds ?? []}
          selectedPeer={selectedPeer}
          isMember={current?.role === "member" && current.peerIds.length === 1}
          canChange={Boolean(canChange)}
          onClose={() => setStep(null)}
          onChanged={() => {
            identity.refresh();
            onChanged();
          }}
        />
      ) : null}
    </>
  );
}

function PeerRow({
  peerId,
  connected,
  isMember,
  disabled,
  onRemove,
}: {
  peerId: string;
  connected: boolean;
  isMember: boolean;
  disabled: boolean;
  onRemove: () => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-3">
      <div className="min-w-0">
        <span className="block font-mono text-sm">{peerId.slice(0, 12)}</span>
        <span className="text-xs text-muted-foreground">
          {connected ? gt`Connected` : gt`Offline`}
        </span>
      </div>
      <Button size="xs" variant="destructive-outline" disabled={disabled} onClick={onRemove}>
        {isMember ? gt`Leave network` : gt`Remove peer`}
      </Button>
    </div>
  );
}

function EnrollmentDialog({
  step,
  environmentId,
  peerIds,
  selectedPeer,
  isMember,
  canChange,
  onClose,
  onChanged,
}: {
  step: Step;
  environmentId: EnvironmentId;
  peerIds: readonly string[];
  selectedPeer: string;
  isMember: boolean;
  canChange: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const gt = useGT();
  const enroll = useAtomCommand(network.enroll, { reportFailure: false });
  const [role, setRole] = useState<Role>("member");
  const [dialer, setDialer] = useState<Role>("member");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("");
  const [memberId, setMemberId] = useState("");
  const [peerId, setPeerId] = useState(selectedPeer);
  const [bundle, setBundle] = useState("");
  const [pin, setPin] = useState("");
  const [output, setOutput] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const outputRef = useRef<HTMLTextAreaElement>(null);
  const title =
    step === "init"
      ? gt`Set up this machine`
      : step === "invite"
        ? gt`Create invitation`
        : step === "request"
          ? gt`Request enrollment`
          : step === "approve"
            ? gt`Approve request`
            : step === "finish"
              ? gt`Finish enrollment`
              : isMember
                ? gt`Leave network`
                : gt`Remove peer`;
  const needsEndpoint = step === "invite" || (step === "init" && (host !== "" || port !== ""));
  const validPort = /^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
  const valid =
    (!needsEndpoint || (host.trim() !== "" && validPort)) &&
    (step !== "invite" || memberId.trim() !== "") &&
    (!(step === "request" || step === "approve" || step === "finish") || bundle.trim() !== "") &&
    (!(step === "request" || step === "approve") || pin.trim() !== "") &&
    (step !== "remove" || peerIds.includes(peerId));
  async function submit() {
    if (!valid || !canChange || busy) return;
    const endpoint = { host: host.trim(), port: Number(port) };
    const action: PersonalNetworkEnrollmentAction =
      step === "init"
        ? { type: "init", role, ...(needsEndpoint ? { listen: endpoint } : {}) }
        : step === "invite"
          ? { type: "invite", memberId: memberId.trim(), dialer, endpoint }
          : step === "request"
            ? { type: "request", bundle: bundle.trim(), expectedPeerPin: pin.trim() }
            : step === "approve"
              ? { type: "approve", bundle: bundle.trim(), expectedPeerPin: pin.trim() }
              : step === "finish"
                ? { type: "finish", bundle: bundle.trim() }
                : { type: "remove", peerId };
    setBusy(true);
    setError(null);
    setMessage(null);
    const result = await enroll({ environmentId, input: action });
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(cause instanceof Error ? cause.message : gt`The enrollment request failed.`);
    } else if (AsyncResult.isSuccess(result)) {
      if (!result.value.ok) setError(result.value.message ?? gt`The enrollment request failed.`);
      else if (
        (step === "invite" || step === "request" || step === "approve") &&
        !result.value.bundle
      ) {
        setError(
          gt`This machine was updated, but no public bundle was returned. Repeat this step to retrieve it.`,
        );
        onChanged();
      } else {
        setMessage(result.value.message ?? gt`This machine was updated.`);
        if (result.value.bundle) setOutput(result.value.bundle);
        onChanged();
      }
    }
    setBusy(false);
  }
  async function copy() {
    outputRef.current?.focus();
    outputRef.current?.select();
    if (output && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(output).catch(() => undefined);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {step === "init"
              ? gt`Choose this machine's role. Add a local listener if it will accept connections.`
              : step === "invite"
                ? gt`Create a public invitation on the gateway, then send it to the member.`
                : step === "request"
                  ? gt`On the member, paste the invitation and verify the gateway fingerprint separately.`
                  : step === "approve"
                    ? gt`On the gateway, paste the request and verify the member fingerprint separately.`
                    : step === "finish"
                      ? gt`On the member, paste the gateway's approval to finish.`
                      : gt`Remove this peer from this machine only. The other machine must be updated separately.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {step === "approve" || step === "finish" ? <PersonalNetworkTrustNotice /> : null}
            {step === "init" ? (
              <RoleSelect label={gt`Machine role`} value={role} onChange={setRole} />
            ) : null}
            {step === "invite" ? (
              <>
                <Field label={gt`Member machine ID`}>
                  <Input value={memberId} onChange={(e) => setMemberId(e.target.value)} />
                </Field>
                <RoleSelect
                  label={gt`Machine that initiates the connection`}
                  value={dialer}
                  onChange={setDialer}
                />
                <p className="text-xs text-muted-foreground">{gt`Use the receiving machine's reachable address below. That machine must have a local listener.`}</p>
              </>
            ) : null}
            {step === "init" || step === "invite" ? (
              <div className="grid gap-3 sm:grid-cols-[1fr_8rem]">
                <Field
                  label={step === "init" ? gt`Local listen host (optional)` : gt`Advertised host`}
                >
                  <Input value={host} onChange={(e) => setHost(e.target.value)} />
                </Field>
                <Field label={step === "init" ? gt`Listen port` : gt`Advertised port`}>
                  <Input
                    type="number"
                    min={1}
                    max={65535}
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                  />
                </Field>
              </div>
            ) : null}
            {step === "request" || step === "approve" || step === "finish" ? (
              <>
                <Field
                  label={
                    step === "request"
                      ? gt`Public invitation`
                      : step === "approve"
                        ? gt`Public request`
                        : gt`Public approval`
                  }
                >
                  <Textarea rows={4} value={bundle} onChange={(e) => setBundle(e.target.value)} />
                </Field>
                <p className="text-xs text-muted-foreground">{gt`Paste public bundles only. Never paste a private key or secret.`}</p>
              </>
            ) : null}
            {step === "request" || step === "approve" ? (
              <Field label={step === "request" ? gt`Gateway fingerprint` : gt`Member fingerprint`}>
                <Input value={pin} onChange={(e) => setPin(e.target.value)} autoComplete="off" />
                <p className="text-xs text-muted-foreground">{gt`Obtain this fingerprint independently from the other machine, not from the bundle.`}</p>
              </Field>
            ) : null}
            {step === "remove" ? (
              <Field label={gt`Peer machine ID`}>
                <Select
                  value={peerId}
                  onValueChange={(value) => {
                    if (value) setPeerId(value);
                  }}
                >
                  <SelectTrigger aria-label={gt`Peer machine ID`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {peerIds.map((id) => (
                      <SelectItem key={id} value={id}>
                        {id}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>
            ) : null}
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
            {message ? (
              <p role="status" className="text-sm text-muted-foreground">
                {message}
              </p>
            ) : null}
            {output ? (
              <div className="space-y-1.5 text-sm font-medium">
                <span>{gt`Public bundle to send to the other machine`}</span>
                <Textarea
                  ref={outputRef}
                  rows={4}
                  readOnly
                  aria-label={gt`Public bundle to send to the other machine`}
                  value={output}
                  onFocus={(e) => e.currentTarget.select()}
                />
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => void copy()}
                >{gt`Copy or select bundle`}</Button>
                <p className="text-xs text-muted-foreground">{gt`If copying is unavailable, select the text and copy it manually. The other machine still needs to complete its step.`}</p>
              </div>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>{gt`Close`}</Button>
          <Button
            variant={step === "remove" ? "destructive" : "default"}
            disabled={!valid || !canChange || busy || message !== null}
            onClick={() => void submit()}
          >
            {busy ? gt`Working…` : step === "remove" ? gt`Confirm removal` : title}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1.5 text-sm font-medium">
      <span>{label}</span>
      {children}
    </label>
  );
}
function RoleSelect({
  label,
  value,
  onChange,
}: {
  label: string;
  value: Role;
  onChange: (value: Role) => void;
}) {
  const gt = useGT();
  return (
    <Field label={label}>
      <Select
        value={value}
        onValueChange={(next) => {
          if (next === "member" || next === "gateway") onChange(next);
        }}
      >
        <SelectTrigger aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="member">{gt`Member`}</SelectItem>
          <SelectItem value="gateway">{gt`Gateway`}</SelectItem>
        </SelectPopup>
      </Select>
    </Field>
  );
}
