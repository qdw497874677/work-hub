import { AuthStandardClientScopes, EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  eligiblePersonalNetworkMembers,
  isPersonalNetworkOwner,
  isPersonalNetworkOwnerCandidate,
} from "./personalNetwork.ts";

describe("personal network owner sync", () => {
  const owner = EnvironmentId.make("owner");
  const context = {
    ownerEnvironmentId: owner,
    browserOrigin: "https://owner.example",
    target: {
      _tag: "PrimaryConnectionTarget" as const,
      environmentId: owner,
      label: "owner",
      httpBaseUrl: "https://owner.example/",
      wsBaseUrl: "wss://owner.example/",
    },
    httpAuthorization: null,
    capability: true,
    session: {
      authenticated: true,
      sessionMethod: "browser-session-cookie" as const,
      permissions: [...AuthStandardClientScopes],
    },
  };

  it("requires primary same-origin cookie and every standard scope and capability", () => {
    expect(isPersonalNetworkOwnerCandidate(context)).toBe(true);
    expect(isPersonalNetworkOwnerCandidate({ ...context, capability: false })).toBe(false);
    expect(
      isPersonalNetworkOwnerCandidate({ ...context, browserOrigin: "https://other.example" }),
    ).toBe(false);
    expect(
      isPersonalNetworkOwnerCandidate({
        ...context,
        httpAuthorization: { _tag: "Bearer", token: "secret" },
      }),
    ).toBe(false);
    expect(isPersonalNetworkOwner(context)).toBe(true);
    expect(isPersonalNetworkOwner({ ...context, browserOrigin: "https://other.example" })).toBe(
      false,
    );
    expect(isPersonalNetworkOwner({ ...context, capability: false })).toBe(false);
    expect(
      isPersonalNetworkOwner({
        ...context,
        httpAuthorization: { _tag: "Bearer", token: "secret" },
      }),
    ).toBe(false);
    expect(
      isPersonalNetworkOwner({ ...context, session: { ...context.session, permissions: [] } }),
    ).toBe(false);
    expect(
      isPersonalNetworkOwner({
        ...context,
        session: { ...context.session, sessionMethod: "bearer-access-token" },
      }),
    ).toBe(false);
  });

  it("keeps offline native members and ignores unadvertised or malformed ids", () => {
    expect(
      eligiblePersonalNetworkMembers({
        running: false,
        members: [
          { id: "peer", connected: true, nativeRoute: true },
          { id: "other", connected: true },
          { id: "", connected: true, nativeRoute: true },
        ],
      }),
    ).toEqual([{ environmentId: EnvironmentId.make("peer"), connected: false }]);
  });

  it("requires LAN consent and keeps rostered offline members without negotiating a route", () => {
    const snapshot = {
      running: true,
      members: [{ id: "peer", connected: true, nativeRoute: true as const }],
    };
    const denied = eligiblePersonalNetworkMembers(snapshot, [], "http://192.168.1.5:3000");
    expect(denied).toEqual([]);
    const allowed = eligiblePersonalNetworkMembers(
      { ...snapshot, httpAccessAllowed: true },
      [],
      "http://192.168.1.5:3000",
    );
    expect(allowed[0]?.connected).toBe(true);
    expect(
      eligiblePersonalNetworkMembers(
        { running: true, members: [{ id: "peer", connected: false }] },
        allowed,
      ),
    ).toEqual([{ environmentId: EnvironmentId.make("peer"), connected: false }]);
    expect(eligiblePersonalNetworkMembers({ running: true, members: [] }, allowed)).toEqual([]);
    const offline = { running: true, members: [{ id: "peer", connected: false }] };
    expect(eligiblePersonalNetworkMembers(offline)).toEqual([
      { environmentId: EnvironmentId.make("peer"), connected: false },
    ]);
    expect(eligiblePersonalNetworkMembers(offline, [])).toEqual([
      { environmentId: EnvironmentId.make("peer"), connected: false },
    ]);
    expect(
      eligiblePersonalNetworkMembers(
        { running: true, members: [{ id: "peer", connected: true }] },
        allowed,
      ),
    ).toEqual([{ environmentId: EnvironmentId.make("peer"), connected: false }]);
  });
});
