import { describe, expect, it } from "vite-plus/test";

import { applyEnrollment } from "./enrollment.ts";
import { certificatePin, generateEnrollmentIdentity } from "./enrollmentCrypto.ts";
import {
  createJoinInviteCoordinator,
  decodeJoinCapsule,
  encodeJoinCapsule,
} from "./joinInvites.ts";

const endpoint = { host: "gateway.example", port: 5000 };

async function setup(beforeApproval?: () => Promise<void>) {
  const [g, m, a] = await Promise.all([
    generateEnrollmentIdentity("gateway"),
    generateEnrollmentIdentity("member"),
    generateEnrollmentIdentity("attacker"),
  ]);
  const gateway = { id: "gateway", ...g };
  const member = { id: "member", ...m };
  const attacker = { id: "attacker", ...a };
  let now = 1_000_000;
  let roster = applyEnrollment(
    null,
    gateway,
    { type: "init", role: "gateway", listen: endpoint },
    now,
  ).state;
  let memberRoster = applyEnrollment(null, member, { type: "init", role: "member" }, now).state;
  const gatewayPin = certificatePin(gateway.cert);
  const memberPin = certificatePin(member.cert);
  const coordinator = createJoinInviteCoordinator({
    gatewayId: gateway.id,
    gatewayPin,
    gatewayCert: gateway.cert,
    bootstrapUrl: "https://gateway.example:5443/",
    now: () => now,
    invite: async (memberId, isActive) => {
      if (!isActive()) throw new Error("Revoked");
      const result = applyEnrollment(
        roster,
        gateway,
        { type: "invite", memberId, dialer: "member", endpoint },
        now,
      );
      roster = result.state;
      return result.bundle!;
    },
    discard: async (inviteDigest, isActive) => {
      if (!isActive()) throw new Error("Revoked");
      roster = applyEnrollment(roster, gateway, { type: "discard", inviteDigest }, now).state;
    },
    approve: async (bundle, expectedPeerPin, isActive) => {
      await beforeApproval?.();
      if (!isActive()) throw new Error("Revoked");
      const result = applyEnrollment(
        roster,
        gateway,
        { type: "approve", bundle, expectedPeerPin },
        now,
      );
      roster = result.state;
      return result.bundle!;
    },
  });
  function request(invite: string, memberTime = now) {
    const result = applyEnrollment(
      memberRoster,
      member,
      { type: "request", bundle: invite, expectedPeerPin: gatewayPin },
      memberTime,
    );
    memberRoster = result.state;
    return result.bundle!;
  }
  return {
    coordinator,
    gatewayPin,
    memberPin,
    attackerPin: certificatePin(attacker.cert),
    request,
    member,
    getRoster: () => roster,
    getMemberRoster: () => memberRoster,
    finish: (bundle: string, memberTime = now) => {
      memberRoster = applyEnrollment(
        memberRoster,
        member,
        { type: "finish", bundle },
        memberTime,
      ).state;
    },
    remove: () => {
      roster = applyEnrollment(roster, gateway, { type: "remove", peerId: member.id }, now).state;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("one-time join invitations", () => {
  it("allows a slightly slow member clock without extending the signed invitation deadline", async () => {
    const s = await setup();
    const encoded = s.coordinator.create();
    const capsule = decodeJoinCapsule(encoded, 1_000_000 - 26);
    expect(() => decodeJoinCapsule(encoded, 1_000_000 - 60_000)).toThrow();
    const invite = await s.coordinator.redeem(capsule.token, "member", s.memberPin);
    expect(() => s.request(invite, 1_000_000 - 60_000)).toThrow();
    expect(() => s.request(invite, capsule.expiresAt)).toThrow();
    await s.coordinator.submit(capsule.token, s.memberPin, s.request(invite, 1_000_000 - 26));
    const approval = await s.coordinator.approve(
      s.coordinator.pending()[0]!.requestDigest,
      s.memberPin,
    );
    s.finish(approval, 1_000_000 - 1);
    expect(s.getMemberRoster().peers[0]?.id).toBe("gateway");
  });

  it("uses signed enrollment, an independent approval pin and exact claimant-only replay", async () => {
    const s = await setup();
    const capsule = decodeJoinCapsule(s.coordinator.create(), 1_000_000);
    expect(capsule.gatewayPin).toBe(s.gatewayPin);
    expect(capsule.bootstrapUrl).toBe("https://gateway.example:5443/");
    const invite = await s.coordinator.redeem(capsule.token, "member", s.memberPin);
    expect(await s.coordinator.result(capsule.token, s.memberPin)).toBeNull();
    await expect(s.coordinator.redeem(capsule.token, "attacker", s.attackerPin)).rejects.toThrow();
    const request = s.request(invite);
    await expect(s.coordinator.submit(capsule.token, s.attackerPin, request)).rejects.toThrow();
    await s.coordinator.submit(capsule.token, s.memberPin, request);
    expect(s.coordinator.pending()).toEqual([
      {
        memberId: "member",
        memberPin: s.memberPin,
        requestDigest: expect.any(String),
        expiresAt: capsule.expiresAt,
      },
    ]);
    expect(s.getRoster().peers).toEqual([]);
    const requestDigest = s.coordinator.pending()[0]!.requestDigest;
    await expect(s.coordinator.withdraw(capsule.token, s.attackerPin)).rejects.toThrow();
    await expect(s.coordinator.approve(requestDigest, s.attackerPin)).rejects.toThrow();
    expect(s.getRoster().peers).toEqual([]);
    const approval = await s.coordinator.approve(requestDigest, s.memberPin);
    await expect(s.coordinator.withdraw(capsule.token, s.memberPin)).rejects.toThrow();
    expect(await s.coordinator.result(capsule.token, s.memberPin)).toBe(approval);
    await expect(s.coordinator.result(capsule.token, s.attackerPin)).rejects.toThrow();
    s.finish(approval);
    expect(s.getRoster().peers[0]?.id).toBe("member");
    expect(s.getMemberRoster().peers[0]?.id).toBe("gateway");
    s.remove();
    await expect(s.coordinator.result(capsule.token, s.memberPin)).rejects.toThrow();
    s.advance(600_000);
    await expect(s.coordinator.result(capsule.token, s.memberPin)).rejects.toThrow();
  });

  it("expires and denies invitations without adding peers", async () => {
    const s = await setup();
    const first = decodeJoinCapsule(s.coordinator.create(), 1_000_000);
    const invite = await s.coordinator.redeem(first.token, "member", s.memberPin);
    await s.coordinator.submit(first.token, s.memberPin, s.request(invite));
    const requestDigest = s.coordinator.pending()[0]!.requestDigest;
    await s.coordinator.deny(requestDigest);
    await expect(s.coordinator.approve(requestDigest, s.memberPin)).rejects.toThrow();
    expect(s.getRoster().peers).toEqual([]);
    const second = decodeJoinCapsule(s.coordinator.create(), 1_000_000);
    s.advance(600_000);
    await expect(s.coordinator.redeem(second.token, "member", s.memberPin)).rejects.toThrow();
    expect(s.coordinator.pending()).toEqual([]);
  });

  it("rejects plaintext and noncanonical capsule endpoints", async () => {
    const s = await setup();
    const encoded = s.coordinator.create();
    const capsule = decodeJoinCapsule(encoded, 1_000_000);
    expect(() => decodeJoinCapsule(encoded, 1_600_000)).toThrow();
    expect(() =>
      encodeJoinCapsule({ ...capsule, bootstrapUrl: "http://gateway.example/join" }),
    ).toThrow();
    expect(() =>
      encodeJoinCapsule({ ...capsule, bootstrapUrl: "https://user:pass@gateway.example/join" }),
    ).toThrow();
    expect(() =>
      encodeJoinCapsule({ ...capsule, bootstrapUrl: "https://gateway.example:5443/join" }),
    ).toThrow();
    expect(() =>
      encodeJoinCapsule({ ...capsule, bootstrapUrl: "https://gateway.example/" }),
    ).toThrow();
    expect(
      decodeJoinCapsule(
        encodeJoinCapsule({ ...capsule, bootstrapUrl: "https://gateway.example:443/" }),
        1_000_000,
      ).bootstrapUrl,
    ).toBe("https://gateway.example:443/");
    expect(() => encodeJoinCapsule({ ...capsule, gatewayPin: s.attackerPin })).toThrow();
    expect(() => decodeJoinCapsule("not-a-capsule", 1_000_000)).toThrow();
  });

  it("binds concurrent redemption to one claimant and serializes denial against approval", async () => {
    const s = await setup();
    const capsule = decodeJoinCapsule(s.coordinator.create(), 1_000_000);
    const results = await Promise.allSettled([
      s.coordinator.redeem(capsule.token, "member", s.memberPin),
      s.coordinator.redeem(capsule.token, "attacker", s.attackerPin),
    ]);
    expect(results[0]?.status).toBe("fulfilled");
    expect(results[1]?.status).toBe("rejected");
    if (results[0]?.status !== "fulfilled") throw new Error("Missing invitation");
    const request = s.request(results[0].value);
    await s.coordinator.submit(capsule.token, s.memberPin, request);
    const digest = s.coordinator.pending()[0]!.requestDigest;
    const [denial, approval] = await Promise.allSettled([
      s.coordinator.deny(digest),
      s.coordinator.approve(digest, s.memberPin),
    ]);
    expect(denial.status).toBe("fulfilled");
    expect(approval.status).toBe("rejected");
    expect(s.getRoster().peers).toEqual([]);
  });

  it("fences an approval suspended before commit when reset disables invitations", async () => {
    let resume!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const s = await setup(async () => {
      entered();
      await waiting;
    });
    const capsule = decodeJoinCapsule(s.coordinator.create(), 1_000_000);
    const invite = await s.coordinator.redeem(capsule.token, "member", s.memberPin);
    await s.coordinator.submit(capsule.token, s.memberPin, s.request(invite));
    const approval = s.coordinator.approve(s.coordinator.pending()[0]!.requestDigest, s.memberPin);
    await started;
    s.coordinator.reset();
    resume();
    await expect(approval).rejects.toThrow();
    await expect(s.coordinator.result(capsule.token, s.memberPin)).rejects.toThrow();
    expect(s.getRoster().peers).toEqual([]);
  });
});
