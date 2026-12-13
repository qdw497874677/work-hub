import { useGT } from "gt-react";

export function PersonalClusterTrustNotice() {
  const gt = useGT();
  return (
    <p className="text-sm">{gt`Only join devices you trust. Joining grants existing device access, including supported browser conversations and new workspaces without per-project approval. Cluster conversation access is a separate choice.`}</p>
  );
}
