import { describe, expect, it } from "vite-plus/test";
import { applyEnrollment, type EnrollmentAction, type EnrollmentRoster } from "./enrollment.ts";
import { certificatePin, generateEnrollmentIdentity } from "./enrollmentCrypto.ts";
import { createJoinWorkflow } from "./joinWorkflow.ts";

describe("join workflow", () => {
  it("invalidates an in-flight create when reset while loading TLS", async () => {
    const identity = await generateEnrollmentIdentity("gateway");
    const roster = applyEnrollment(
      null,
      { id: "gateway", ...identity },
      { type: "init", role: "gateway", listen: { host: "127.0.0.1", port: 54321 } },
      1_800_000_000_000,
    ).state;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const workflow = createJoinWorkflow({
      getRoster: () => roster,
      tls: async () => {
        await blocked;
        return identity;
      },
      enroll: async () => {
        throw new Error("unexpected enrollment");
      },
      enable: async () => false,
      changed: () => {},
      allowed: () => true,
    });
    try {
      const creation = workflow.handle({ type: "create", advertisedHost: "127.0.0.1" });
      workflow.reset();
      release();
      expect((await creation).ok).toBe(false);
      expect(workflow.pending()).toEqual([]);
      expect((await workflow.handle({ type: "create", advertisedHost: "127.0.0.1" })).ok).toBe(
        true,
      );
    } finally {
      release();
      await workflow.close();
    }
  });

  it("enrolls through a pinned loopback TLS listener only after independent approval", async () => {
    const [g, m] = await Promise.all([
      generateEnrollmentIdentity("gateway"),
      generateEnrollmentIdentity("member"),
    ]);
    const gateway = { id: "gateway", ...g };
    const member = { id: "member", ...m };
    let gatewayRoster: EnrollmentRoster | null = applyEnrollment(
      null,
      gateway,
      { type: "init", role: "gateway", listen: { host: "127.0.0.1", port: 54321 } },
      1_800_000_000_000,
    ).state;
    let memberRoster: EnrollmentRoster | null = null;
    let enabled = false;
    let notify!: () => void;
    const completed = new Promise<void>((resolve) => {
      notify = resolve;
    });
    function enroll(
      local: typeof gateway,
      read: () => EnrollmentRoster | null,
      write: (next: EnrollmentRoster) => void,
    ) {
      return async (action: EnrollmentAction, guard: () => boolean) => {
        if (!guard()) throw new Error("cancelled");
        const output = applyEnrollment(read(), local, action, 1_800_000_000_000);
        if (!guard()) throw new Error("cancelled");
        write(output.state);
        return { ok: true, message: null, identity: null, bundle: output.bundle ?? null };
      };
    }
    const server = createJoinWorkflow({
      getRoster: () => gatewayRoster,
      tls: async () => g,
      enroll: enroll(
        gateway,
        () => gatewayRoster,
        (next) => {
          gatewayRoster = next;
        },
      ),
      enable: async () => true,
      allowed: () => true,
      changed: () => {},
    });
    const client = createJoinWorkflow({
      getRoster: () => memberRoster,
      tls: async () => m,
      enroll: enroll(
        member,
        () => memberRoster,
        (next) => {
          memberRoster = next;
        },
      ),
      enable: async (guard) => {
        enabled = guard();
        notify();
        return enabled;
      },
      allowed: () => true,
      changed: () => {},
    });
    try {
      const created = await server.handle({ type: "create", advertisedHost: "127.0.0.1" });
      expect(created.ok).toBe(true);
      const capsule = created.capsule!;
      const inspect = await client.handle({ type: "inspect", capsule });
      expect(inspect.gateway?.pin).toBe(certificatePin(g.cert));
      expect(
        (await client.handle({ type: "join", capsule, expectedGatewayPin: certificatePin(m.cert) }))
          .ok,
      ).toBe(false);
      expect(
        (await client.handle({ type: "join", capsule, expectedGatewayPin: certificatePin(g.cert) }))
          .ok,
      ).toBe(true);
      const withdrawn = server.pending()[0]!;
      expect((await client.handle({ type: "cancel" })).ok).toBe(true);
      expect(server.pending()).toEqual([]);
      expect(gatewayRoster?.pending).toEqual([]);
      expect((memberRoster as EnrollmentRoster | null)?.pending).toEqual([]);
      expect(
        await client.handle({ type: "join", capsule, expectedGatewayPin: certificatePin(g.cert) }),
      ).toMatchObject({
        ok: false,
        reason: "rejected",
      });
      expect(client.joining()).toMatchObject({ state: "failed", reason: "rejected" });
      expect((await client.handle({ type: "cancel" })).ok).toBe(true);
      expect(client.joining()).toBeNull();
      expect(
        (
          await server.handle({
            type: "approve",
            requestDigest: withdrawn.requestDigest,
            expectedMemberPin: certificatePin(m.cert),
          })
        ).ok,
      ).toBe(false);
      const replacement = await server.handle({ type: "create", advertisedHost: "127.0.0.1" });
      expect(
        (
          await client.handle({
            type: "join",
            capsule: replacement.capsule!,
            expectedGatewayPin: certificatePin(g.cert),
          })
        ).ok,
      ).toBe(true);
      const pending = server.pending()[0]!;
      expect(gatewayRoster?.peers).toEqual([]);
      expect(
        (
          await server.handle({
            type: "approve",
            requestDigest: pending.requestDigest,
            expectedMemberPin: certificatePin(g.cert),
          })
        ).ok,
      ).toBe(false);
      expect(
        (
          await server.handle({
            type: "approve",
            requestDigest: pending.requestDigest,
            expectedMemberPin: certificatePin(m.cert),
          })
        ).ok,
      ).toBe(true);
      await completed;
      expect(gatewayRoster?.peers[0]?.id).toBe("member");
      expect((memberRoster as EnrollmentRoster | null)?.peers[0]?.id).toBe("gateway");
    } finally {
      await Promise.all([server.close(), client.close()]);
    }
  });
});
