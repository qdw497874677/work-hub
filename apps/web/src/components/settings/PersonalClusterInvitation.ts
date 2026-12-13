import { readClusterInvitationLink } from "@t3tools/shared/remote";
import { useSyncExternalStore } from "react";

export function parseClusterInvitation(value: string): string | null {
  const input = value.trim();
  const link = readClusterInvitationLink(input);
  if (link !== null) return link;
  const capsule = input.startsWith("workhub://cluster/join#")
    ? input.slice("workhub://cluster/join#".length)
    : input;
  return capsule.length <= 16 * 1024 && /^[A-Za-z0-9_-]+$/.test(capsule) ? capsule : null;
}

// Desktop can deliver the link before Settings mounts. Never persist the invitation in navigation history.
let pending: { link: string; clear: () => void } | null = null;
const listeners = new Set<() => void>();
const subscribe = (notify: () => void) => {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
};

export function offerClusterInvitation(link: string) {
  if (readClusterInvitationLink(link) === null) return false;
  const invitation = {
    link,
    clear: () => {
      if (pending !== invitation) return;
      pending = null;
      for (const notify of listeners) notify();
    },
  };
  pending = invitation;
  for (const notify of listeners) notify();
  return true;
}

export function usePendingClusterInvitation(canAccept: boolean) {
  return useSyncExternalStore(
    (notify) => {
      const receive = () => {
        if (!canAccept) pending?.clear();
        notify();
      };
      const unsubscribe = subscribe(receive);
      if (!canAccept) pending?.clear();
      return unsubscribe;
    },
    () => (canAccept ? pending : null),
  );
}
