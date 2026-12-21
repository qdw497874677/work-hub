import { describe, expect, it, vi } from "vite-plus/test";

import { applyEnrollment, decodeEnrollmentRoster } from "./enrollment.ts";
import * as Crypto from "./enrollmentCrypto.ts";
import {
  bundleDigest,
  certificatePin,
  generateEnrollmentIdentity,
  signBundle,
  verifyBundle,
} from "./enrollmentCrypto.ts";

const now = 1_000_000;
const gatewayEndpoint = { host: "gateway.example", port: 5000 };
const memberEndpoint = { host: "member.example", port: 5001 };

async function identities() {
  const [g, m, attacker] = await Promise.all([
    generateEnrollmentIdentity("gateway"),
    generateEnrollmentIdentity("member"),
    generateEnrollmentIdentity("attacker"),
  ]);
  return {
    gateway: { id: "gateway", ...g },
    member: { id: "member", ...m },
    attacker: { id: "attacker", ...attacker },
  };
}

describe("offline personal network enrollment", () => {
  it("only retires an empty center and keeps its identity for the next join", async () => {
    const { gateway, member } = await identities();
    const initial = applyEnrollment(
      null,
      gateway,
      { type: "init", role: "gateway", listen: gatewayEndpoint },
      now,
    ).state;
    const pending = applyEnrollment(
      { ...initial, enabled: true },
      gateway,
      { type: "invite", memberId: member.id, dialer: "member", endpoint: gatewayEndpoint },
      now,
    ).state;
    const retire = { type: "retire-gateway" } as const;
    expect(() => applyEnrollment(pending, gateway, retire, now + 1)).toThrow();
    const expired = pending.pending[0]!.expiresAt;
    const retired = applyEnrollment(pending, gateway, retire, expired);
    expect(retired.restart).toBe(true);
    expect(retired.state).toEqual({
      version: 2,
      id: gateway.id,
      cert: gateway.cert,
      role: "member",
      enabled: false,
      peers: [],
      pending: [],
      completed: [],
    });
    expect(() => applyEnrollment(retired.state, gateway, retire, expired)).toThrow();
  });

  it.each(["gateway", "member"] as const)(
    "enrolls with %s dialing and redelivers the winning artifacts",
    async (dialer) => {
      const { gateway, member } = await identities();
      let g = applyEnrollment(
        null,
        gateway,
        { type: "init", role: "gateway", listen: gatewayEndpoint },
        now,
      ).state;
      expect(g.enabled).toBe(false);
      let m = applyEnrollment(
        null,
        member,
        { type: "init", role: "member", listen: memberEndpoint },
        now,
      ).state;
      expect(m.enabled).toBe(false);
      const invited = applyEnrollment(
        g,
        gateway,
        {
          type: "invite",
          memberId: member.id,
          dialer,
          endpoint: dialer === "gateway" ? memberEndpoint : gatewayEndpoint,
        },
        now,
      );
      g = invited.state;
      const invite = invited.bundle!;
      expect(g.peers).toEqual([]);
      const requested = applyEnrollment(
        m,
        member,
        { type: "request", bundle: invite, expectedPeerPin: certificatePin(gateway.cert) },
        now + 1,
      );
      m = requested.state;
      const request = requested.bundle!;
      expect(m.peers).toEqual([]);
      expect(
        applyEnrollment(
          m,
          member,
          { type: "request", bundle: invite, expectedPeerPin: certificatePin(gateway.cert) },
          now + 2,
        ).bundle,
      ).toBe(request);
      const approved = applyEnrollment(
        g,
        gateway,
        { type: "approve", bundle: request, expectedPeerPin: certificatePin(member.cert) },
        now + 3,
      );
      g = approved.state;
      const approval = approved.bundle!;
      expect(approved.restart).toBe(true);
      const finished = applyEnrollment(m, member, { type: "finish", bundle: approval }, now + 4);
      m = finished.state;
      expect(m.enabled).toBe(false);
      expect(finished.restart).toBe(true);
      expect(g.listen).toEqual(gatewayEndpoint);
      expect(m.listen).toEqual(memberEndpoint);
      expect(g.peers[0]?.dial).toEqual(dialer === "gateway" ? memberEndpoint : undefined);
      expect(m.peers[0]?.dial).toEqual(dialer === "member" ? gatewayEndpoint : undefined);
      expect(decodeEnrollmentRoster(JSON.stringify(m))).toEqual(m);
      expect(JSON.stringify([g, m, invite, request, approval])).not.toContain("PRIVATE KEY");
      expect(
        applyEnrollment(
          g,
          gateway,
          {
            type: "invite",
            memberId: member.id,
            dialer,
            endpoint: dialer === "gateway" ? memberEndpoint : gatewayEndpoint,
          },
          now + 5,
        ).bundle,
      ).toBe(invite);
      expect(
        applyEnrollment(
          g,
          gateway,
          { type: "approve", bundle: request, expectedPeerPin: certificatePin(member.cert) },
          now + 5,
        ).bundle,
      ).toBe(approval);
      expect(
        applyEnrollment(
          m,
          member,
          { type: "request", bundle: invite, expectedPeerPin: certificatePin(gateway.cert) },
          now + 5,
        ).bundle,
      ).toBe(request);
      expect(
        applyEnrollment(m, member, { type: "finish", bundle: approval }, now + 5).restart,
      ).toBe(false);
      expect(() =>
        applyEnrollment(
          g,
          gateway,
          { type: "approve", bundle: request, expectedPeerPin: certificatePin(member.cert) },
          now + 600_000,
        ),
      ).toThrow();
      expect(() =>
        applyEnrollment(m, member, { type: "finish", bundle: approval }, now + 600_000),
      ).toThrow();
      const startCenter = { type: "init", role: "gateway", listen: gatewayEndpoint } as const;
      expect(() => applyEnrollment(m, member, startCenter, now + 5)).toThrow();
      expect(() =>
        applyEnrollment(g, gateway, { type: "retire-gateway" }, now + 600_001),
      ).toThrow();
      g = applyEnrollment(g, gateway, { type: "remove", peerId: member.id }, now + 5).state;
      m = applyEnrollment(m, member, { type: "remove", peerId: gateway.id }, now + 5).state;
      expect(applyEnrollment(m, member, startCenter, now + 6).state).toMatchObject({
        id: member.id,
        cert: member.cert,
        role: "gateway",
        listen: gatewayEndpoint,
        enabled: false,
        peers: [],
        pending: [],
        completed: [],
      });
      expect(m.enabled).toBe(false);
      expect(() =>
        applyEnrollment(
          g,
          gateway,
          { type: "approve", bundle: request, expectedPeerPin: certificatePin(member.cert) },
          now + 6,
        ),
      ).toThrow();
      expect(() =>
        applyEnrollment(m, member, { type: "finish", bundle: approval }, now + 6),
      ).toThrow();
      const freshInvite = applyEnrollment(
        g,
        gateway,
        {
          type: "invite",
          memberId: member.id,
          dialer,
          endpoint: dialer === "gateway" ? memberEndpoint : gatewayEndpoint,
        },
        now + 6,
      );
      expect(verifyBundle("invite", freshInvite.bundle!).payload).not.toEqual(
        verifyBundle("invite", invite).payload,
      );
      const retry = applyEnrollment(
        m,
        member,
        { type: "request", bundle: invite, expectedPeerPin: certificatePin(gateway.cert) },
        now + 6,
      );
      expect(retry.bundle).not.toBe(request);
      expect(() =>
        applyEnrollment(retry.state, member, { type: "finish", bundle: approval }, now + 7),
      ).toThrow();
      expect(() =>
        applyEnrollment(
          g,
          gateway,
          { type: "approve", bundle: retry.bundle!, expectedPeerPin: certificatePin(member.cert) },
          now + 7,
        ),
      ).toThrow();
    },
  );

  it("requires both independent pins, exact prior artifacts and a live deadline", async () => {
    const { gateway, member, attacker } = await identities();
    let g = applyEnrollment(
      null,
      gateway,
      { type: "init", role: "gateway", listen: gatewayEndpoint },
      now,
    ).state;
    const m = applyEnrollment(null, member, { type: "init", role: "member" }, now).state;
    const invited = applyEnrollment(
      g,
      gateway,
      { type: "invite", memberId: member.id, dialer: "member", endpoint: gatewayEndpoint },
      now,
    );
    g = invited.state;
    const invite = invited.bundle!;
    expect(() =>
      applyEnrollment(
        m,
        member,
        { type: "request", bundle: invite, expectedPeerPin: certificatePin(attacker.cert) },
        now,
      ),
    ).toThrow();
    expect(() =>
      applyEnrollment(
        m,
        member,
        { type: "request", bundle: invite, expectedPeerPin: certificatePin(gateway.cert) },
        now + 600_000,
      ),
    ).toThrow();
    const requested = applyEnrollment(
      m,
      member,
      { type: "request", bundle: invite, expectedPeerPin: certificatePin(gateway.cert) },
      now + 1,
    );
    const request = requested.bundle!;
    expect(() =>
      applyEnrollment(
        g,
        gateway,
        { type: "approve", bundle: request, expectedPeerPin: certificatePin(attacker.cert) },
        now + 2,
      ),
    ).toThrow();
    const decoded = verifyBundle("request", request);
    const competing = signBundle("request", decoded.payload as object, member.cert, member.key);
    expect(bundleDigest(competing)).not.toBe(bundleDigest(request));
    const approved = applyEnrollment(
      g,
      gateway,
      { type: "approve", bundle: request, expectedPeerPin: certificatePin(member.cert) },
      now + 2,
    );
    expect(() =>
      applyEnrollment(
        approved.state,
        gateway,
        { type: "approve", bundle: competing, expectedPeerPin: certificatePin(member.cert) },
        now + 3,
      ),
    ).toThrow();
    const alternateMember = { ...attacker, id: member.id };
    const alternate = applyEnrollment(
      null,
      alternateMember,
      { type: "init", role: "member" },
      now,
    ).state;
    const alternateRequest = applyEnrollment(
      alternate,
      alternateMember,
      { type: "request", bundle: invite, expectedPeerPin: certificatePin(gateway.cert) },
      now + 1,
    );
    expect(() =>
      applyEnrollment(
        approved.state,
        gateway,
        {
          type: "approve",
          bundle: alternateRequest.bundle!,
          expectedPeerPin: certificatePin(attacker.cert),
        },
        now + 3,
      ),
    ).toThrow();
    expect(() =>
      applyEnrollment(
        requested.state,
        member,
        { type: "finish", bundle: approved.bundle! },
        now + 600_000,
      ),
    ).toThrow();
    const forged = signBundle(
      "approval",
      verifyBundle("approval", approved.bundle!).payload as object,
      attacker.cert,
      attacker.key,
    );
    expect(() =>
      applyEnrollment(requested.state, member, { type: "finish", bundle: forged }, now + 3),
    ).toThrow();
  });

  it("rejects invalid addresses, duplicate identities, unsafe roster fields and v1", async () => {
    const { gateway } = await identities();
    const g = applyEnrollment(
      null,
      gateway,
      { type: "init", role: "gateway", listen: gatewayEndpoint },
      now,
    ).state;
    expect(() =>
      applyEnrollment(
        g,
        gateway,
        { type: "invite", memberId: gateway.id, dialer: "member", endpoint: gatewayEndpoint },
        now,
      ),
    ).toThrow();
    expect(() =>
      applyEnrollment(
        g,
        gateway,
        {
          type: "invite",
          memberId: "m",
          dialer: "member",
          endpoint: { host: "evil.example/path", port: 1 },
        },
        now,
      ),
    ).toThrow();
    expect(() =>
      applyEnrollment(
        g,
        gateway,
        { type: "invite", memberId: "m", dialer: "member", endpoint: { host: "...", port: 1 } },
        now,
      ),
    ).toThrow();
    expect(() =>
      decodeEnrollmentRoster(JSON.stringify({ ...g, privateKey: gateway.key })),
    ).toThrow();
    expect(() => decodeEnrollmentRoster(JSON.stringify({ ...g, version: 1 }))).toThrow();
  });

  it("changes the gateway listener without replacing its identity or trusting pending joins", async () => {
    const { gateway, member } = await identities();
    const roster = applyEnrollment(
      null,
      gateway,
      { type: "init", role: "gateway", listen: gatewayEndpoint },
      now,
    ).state;
    const pending = applyEnrollment(
      roster,
      gateway,
      { type: "invite", memberId: member.id, dialer: "member", endpoint: gatewayEndpoint },
      now,
    ).state;
    expect(pending.pending).toHaveLength(1);
    const listen = { host: "192.168.1.20", port: 43173 };
    const moved = applyEnrollment(pending, gateway, { type: "listen", listen }, now + 1);
    expect(moved.restart).toBe(true);
    expect(moved.state).toMatchObject({
      id: roster.id,
      cert: roster.cert,
      listen,
      peers: [],
      pending: [],
      completed: [],
    });
    expect(applyEnrollment(moved.state, gateway, { type: "listen", listen }, now + 2).restart).toBe(
      false,
    );
  });

  it("can revoke an expired peer and prunes completed records after their deadline", async () => {
    const { gateway, member } = await identities();
    let g = applyEnrollment(
      null,
      gateway,
      { type: "init", role: "gateway", listen: gatewayEndpoint },
      now,
    ).state;
    let m = applyEnrollment(null, member, { type: "init", role: "member" }, now).state;
    const invitation = applyEnrollment(
      g,
      gateway,
      { type: "invite", memberId: member.id, dialer: "member", endpoint: gatewayEndpoint },
      now,
    );
    g = invitation.state;
    const request = applyEnrollment(
      m,
      member,
      {
        type: "request",
        bundle: invitation.bundle!,
        expectedPeerPin: certificatePin(gateway.cert),
      },
      now + 1,
    );
    m = request.state;
    const approval = applyEnrollment(
      g,
      gateway,
      { type: "approve", bundle: request.bundle!, expectedPeerPin: certificatePin(member.cert) },
      now + 2,
    );
    g = approval.state;
    m = applyEnrollment(m, member, { type: "finish", bundle: approval.bundle! }, now + 3).state;
    const full = { ...g, completed: Array.from({ length: 32 }, () => g.completed[0]!) };
    const newInvite = applyEnrollment(
      full,
      gateway,
      { type: "invite", memberId: "another", dialer: "member", endpoint: gatewayEndpoint },
      now + 600_001,
    );
    expect(newInvite.state.completed).toEqual([]);
    const realPin = Crypto.certificatePin;
    const validLocal = vi.spyOn(Crypto, "certificatePin").mockImplementation((cert) => {
      if (cert === member.cert) throw new Error("expired peer");
      return realPin(cert);
    });
    try {
      expect(decodeEnrollmentRoster(JSON.stringify(g)).peers).toHaveLength(1);
      expect(
        applyEnrollment(g, gateway, { type: "remove", peerId: member.id }, now + 4).state.peers,
      ).toEqual([]);
    } finally {
      validLocal.mockRestore();
    }
  });
});
