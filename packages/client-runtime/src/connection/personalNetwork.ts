import {
  AuthStandardClientScopes,
  EnvironmentId,
  sessionGrantsScope,
  WS_METHODS,
  type SessionGrantInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { subscribe } from "../rpc/client.ts";
import type { ConnectionTarget, PreparedHttpAuthorization } from "./model.ts";
import type { EnvironmentRegistry } from "./registry.ts";
const isEnvironmentId = Schema.is(EnvironmentId);

export function isPersonalNetworkOwnerCandidate(input: {
  readonly ownerEnvironmentId: EnvironmentId;
  readonly browserOrigin: string;
  readonly target: ConnectionTarget;
  readonly httpAuthorization: PreparedHttpAuthorization | null;
  readonly capability: boolean;
}): boolean {
  if (
    input.target._tag !== "PrimaryConnectionTarget" ||
    input.target.environmentId !== input.ownerEnvironmentId ||
    input.httpAuthorization !== null ||
    !input.capability
  )
    return false;
  try {
    const base = new URL(input.target.httpBaseUrl);
    const socket = new URL(input.target.wsBaseUrl);
    const origin = new URL(input.browserOrigin);
    return (
      (origin.protocol === "https:" || origin.protocol === "http:") &&
      base.origin === origin.origin &&
      socket.host === origin.host &&
      socket.protocol === (origin.protocol === "https:" ? "wss:" : "ws:")
    );
  } catch {
    return false;
  }
}

export function isPersonalNetworkOwner(
  input: Parameters<typeof isPersonalNetworkOwnerCandidate>[0] & {
    readonly session: SessionGrantInput & { readonly sessionMethod?: string };
  },
): boolean {
  return (
    isPersonalNetworkOwnerCandidate(input) &&
    input.session.sessionMethod === "browser-session-cookie" &&
    AuthStandardClientScopes.every((scope) => sessionGrantsScope(input.session, scope))
  );
}

export function eligiblePersonalNetworkMembers(
  snapshot: {
    readonly running: boolean;
    readonly httpAccessAllowed?: boolean;
    readonly members: ReadonlyArray<{
      readonly id: string;
      readonly connected: boolean;
      readonly nativeRoute?: true;
    }>;
  },
  previous: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly connected: boolean;
  }> = [],
  browserOrigin = "http://localhost",
) {
  const url = new URL(browserOrigin);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const allowed =
    url.protocol !== "http:" ||
    ["localhost", "127.0.0.1", "::1"].includes(hostname) ||
    snapshot.httpAccessAllowed === true;
  if (!allowed) return [];
  return snapshot.members.flatMap((member) =>
    (member.nativeRoute === true ||
      !member.connected ||
      previous.some((entry) => entry.environmentId === member.id)) &&
    isEnvironmentId(member.id)
      ? [
          {
            environmentId: member.id,
            connected:
              allowed && snapshot.running && member.connected && member.nativeRoute === true,
          },
        ]
      : [],
  );
}

/** Scoped by the caller to the lifetime of an independently verified owner session. */
export function syncPersonalNetworkOwner(
  registry: EnvironmentRegistry["Service"],
  ownerEnvironmentId: EnvironmentId,
  browserOrigin = "http://localhost",
) {
  return Effect.suspend(() => {
    let members: ReturnType<typeof eligiblePersonalNetworkMembers> = [];
    return registry
      .followStream(ownerEnvironmentId, subscribe(WS_METHODS.personalNetworkMembers, {}))
      .pipe(
        Stream.runForEach((snapshot) => {
          members = eligiblePersonalNetworkMembers(snapshot, members, browserOrigin);
          return registry.reconcilePersonalNetwork(ownerEnvironmentId, members);
        }),
        Effect.ensuring(
          Effect.suspend(() =>
            registry.reconcilePersonalNetwork(
              ownerEnvironmentId,
              members.map((member) => ({ ...member, connected: false })),
            ),
          ),
        ),
      );
  });
}
