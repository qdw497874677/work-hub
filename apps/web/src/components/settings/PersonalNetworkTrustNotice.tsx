import { useGT } from "gt-react";

export function PersonalNetworkTrustNotice() {
  const gt = useGT();
  return (
    <p className="text-sm">{gt`Only join machines you trust. Joining trusts member machines for supported browser conversations, including new workspaces, without per-project approval.`}</p>
  );
}
