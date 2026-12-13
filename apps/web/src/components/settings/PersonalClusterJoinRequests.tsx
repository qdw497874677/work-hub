import { useGT } from "gt-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { PersonalClusterTrustNotice } from "./PersonalClusterTrustNotice";

type Pending = {
  memberId: string;
  memberLabel?: string;
  memberPin: string;
  requestDigest: string;
  expiresAt: number;
};

export function PersonalClusterJoinRequests({
  pending,
  busy,
  onApprove,
  onDeny,
}: {
  pending: readonly Pending[];
  busy: boolean;
  onApprove: (digest: string, pin: string) => void;
  onDeny: (digest: string) => void;
}) {
  return pending.map((request) => (
    <JoinRequest
      key={request.requestDigest}
      request={request}
      busy={busy}
      onApprove={onApprove}
      onDeny={onDeny}
    />
  ));
}

function JoinRequest({
  request,
  busy,
  onApprove,
  onDeny,
}: {
  request: Pending;
  busy: boolean;
  onApprove: (digest: string, pin: string) => void;
  onDeny: (digest: string) => void;
}) {
  const gt = useGT();
  const [confirmed, setConfirmed] = useState(false);
  return (
    <div className="space-y-3 rounded-lg border bg-muted/20 p-4">
      <PersonalClusterTrustNotice />
      <div>
        <p className="text-sm font-medium">
          {gt`Request to join`} · <span>{request.memberLabel ?? gt`Device`}</span>
        </p>
        <p className="mt-1 text-xs text-muted-foreground">{gt`Compare this fingerprint with the person at the other machine using a separate trusted channel.`}</p>
      </div>
      <p className="break-all rounded-md bg-background p-2 font-mono text-xs select-all">
        {request.memberPin}
      </p>
      <label className="flex items-start gap-2 text-sm">
        <Checkbox checked={confirmed} onCheckedChange={setConfirmed} />
        <span>{gt`I confirmed the fingerprints match`}</span>
      </label>
      <div className="flex flex-wrap gap-2">
        <Button
          size="xs"
          disabled={busy || !confirmed}
          onClick={() => onApprove(request.requestDigest, request.memberPin)}
        >{gt`Approve`}</Button>
        <Button
          size="xs"
          variant="outline"
          disabled={busy}
          onClick={() => onDeny(request.requestDigest)}
        >{gt`Decline`}</Button>
      </div>
    </div>
  );
}
