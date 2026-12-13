// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off -- Native TLS enrollment deadlines and wall-clock expiry are owned by this workflow.
import * as NodeNet from "node:net";
import type {
  PersonalClusterEnrollmentResult,
  PersonalClusterJoinAction,
  PersonalClusterJoinResult,
  PersonalClusterMembers,
} from "@t3tools/contracts";

import {
  type EnrollmentAction,
  type EnrollmentRoster,
  isEnrollmentError,
  NetworkEnrollmentError,
} from "./enrollment.ts";
import { certificatePin } from "./enrollmentCrypto.ts";
import { createJoinInviteCoordinator, decodeJoinCapsule } from "./joinInvites.ts";
import { exchangeJoin, listenForJoin } from "./joinTransport.ts";

type Coordinator = ReturnType<typeof createJoinInviteCoordinator>;
type Listener = Awaited<ReturnType<typeof listenForJoin>>;
const TTL = 600_000;
const INTERVAL = 2_000;

function result(ok: boolean, message: string | null = null): PersonalClusterJoinResult {
  return { ok, message, capsule: null, gateway: null };
}

function failure(error: unknown) {
  return isEnrollmentError(error)
    ? { message: error.message, ...(error.reason && { reason: error.reason }) }
    : { message: "Join failed" };
}

function shareHost(host: string): string {
  if (host.length > 253 || !host || host === "0.0.0.0" || host === "::" || host.includes("%"))
    throw new Error("A shareable gateway address is required");
  const ip = NodeNet.isIP(host);
  if (ip === 6) return `[${host}]`;
  if (ip === 4) return host;
  if (
    /^[0-9.]+$/.test(host) ||
    !host.split(".").every((part) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(part))
  )
    throw new Error("A shareable gateway address is required");
  return host;
}

// All mutations must check their guard under the parent's persistence/disable lock.
export function createJoinWorkflow(options: {
  getRoster: () => EnrollmentRoster | null;
  tls: (roster: EnrollmentRoster) => Promise<{ cert: string; key: string }>;
  enroll: (
    action: EnrollmentAction,
    isActive: () => boolean,
  ) => Promise<PersonalClusterEnrollmentResult>;
  enable: (isActive: () => boolean) => Promise<boolean>;
  allowConversations?: (isActive: () => boolean) => Promise<boolean>;
  label?: () => Promise<string>;
  changed: () => void;
  allowed: () => boolean;
}) {
  let generation = 0;
  let closed = false;
  let coordinator: Coordinator | null = null;
  let listener: Listener | null = null;
  let listenerTimer: ReturnType<typeof setTimeout> | null = null;
  let background: Promise<void> | null = null;
  let abort: AbortController | null = null;
  let withdraw: (() => Promise<boolean>) | null = null;
  let joining: PersonalClusterMembers["joining"] = null;
  let opening = false;
  let starting = false;
  let advertised: string | null = null;
  const closing = new Set<Promise<void>>();
  const active = (version: number) => !closed && generation === version && options.allowed();
  const check = (version: number) => {
    if (!active(version)) throw new Error("Join cancelled");
  };
  function closeListener() {
    if (listenerTimer) clearTimeout(listenerTimer);
    listenerTimer = null;
    const current = listener;
    listener = null;
    if (current) {
      const task = current
        .close()
        .catch(() => {})
        .finally(() => closing.delete(task));
      closing.add(task);
    }
  }
  function reset() {
    generation++;
    abort?.abort();
    abort = null;
    withdraw = null;
    coordinator?.reset();
    coordinator = null;
    advertised = null;
    closeListener();
    joining = null;
    options.changed();
  }
  function enroll(action: EnrollmentAction, guard: () => boolean) {
    return options
      .enroll(action, () => guard() && options.allowed() && !closed)
      .then((output) => {
        if (!output.ok)
          throw new NetworkEnrollmentError({
            message: "Enrollment failed",
            ...(output.reason && { reason: output.reason }),
          });
        return output;
      });
  }
  // Fence finish under the membership lock, then release it before any disk or TLS work.
  function prepareCancellation() {
    const roster = options.getRoster();
    if (joining?.state === "waiting" && roster?.peers.length)
      return async () => result(false, "Membership already approved.");
    const pending = roster?.pending.find((item) => item.kind === "request");
    const notify = withdraw;
    const previous = joining;
    reset();
    const version = generation;
    return async () => {
      if (pending) {
        try {
          await enroll({ type: "discard", inviteDigest: pending.inviteDigest }, () =>
            active(version),
          );
        } catch {
          if (active(version)) {
            joining = previous && { ...previous, state: "failed" };
            withdraw = notify;
            options.changed();
          }
          return result(false, "Could not discard the pending request.");
        }
      }
      if (notify && !(await notify().catch(() => false)))
        return result(true, "Withdrawal not confirmed by the center.");
      return result(true);
    };
  }
  function wait(signal: AbortSignal) {
    return new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      // @effect-diagnostics-next-line globalTimers:off -- Single cancellable status retry for the active join.
      const timer = setTimeout(done, INTERVAL);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      }
      signal.addEventListener("abort", done, { once: true });
    });
  }
  async function create(host: string, version: number, label?: string) {
    check(version);
    const advertisedHost = shareHost(host);
    const roster = options.getRoster();
    if (!roster || roster.role !== "gateway" || !roster.listen)
      throw new Error("Gateway listener is required");
    if (opening) throw new Error("Invitation creation already in progress");
    if (coordinator && listener) {
      if (advertised !== host) throw new Error("Gateway address differs from active invitations");
      const capsule = coordinator.create(label);
      // Refresh the idle deadline for every explicit creation.
      if (listenerTimer) clearTimeout(listenerTimer);
      listenerTimer = setTimeout(() => {
        coordinator?.reset();
        coordinator = null;
        closeListener();
        options.changed();
      }, TTL);
      return { ...result(true), capsule };
    }
    opening = true;
    try {
      const local = await options.tls(roster);
      check(version);
      if (local.cert !== roster.cert) throw new Error("Gateway identity changed");
      let gateway: Coordinator | null = null;
      const opened = await listenForJoin({
        host: roster.listen.host,
        tls: local,
        onRequest: async (pin, request) => {
          if (!active(version) || !gateway) return { status: "refused" };
          try {
            if (request.type === "redeem")
              return {
                status: "invite",
                bundle: await gateway.redeem(
                  request.token,
                  request.memberId,
                  pin,
                  request.memberLabel,
                ),
              };
            if (request.type === "submit") {
              await gateway.submit(request.token, pin, request.request);
              options.changed();
              return { status: "pending" };
            }
            if (request.type === "withdraw") {
              await gateway.withdraw(request.token, pin);
              options.changed();
              return { status: "withdrawn" };
            }
            const approval = await gateway.result(request.token, pin);
            return approval ? { status: "approved", bundle: approval } : { status: "pending" };
          } catch {
            return { status: "refused" };
          }
        },
      });
      if (!active(version)) {
        await opened.close();
        throw new Error("Join cancelled");
      }
      listener = opened;
      gateway = createJoinInviteCoordinator({
        gatewayId: roster.id,
        gatewayPin: certificatePin(roster.cert),
        gatewayCert: roster.cert,
        bootstrapUrl: `https://${advertisedHost}:${opened.port}/`,
        now: () => Date.now(),
        invite: async (memberId, guard) => {
          const output = await enroll(
            {
              type: "invite",
              memberId,
              dialer: "member",
              endpoint: { host, port: roster.listen!.port },
            },
            () => active(version) && guard(),
          );
          if (!output.bundle) throw new Error("Missing invitation");
          return output.bundle;
        },
        discard: async (inviteDigest, guard) => {
          await enroll({ type: "discard", inviteDigest }, () => active(version) && guard());
        },
        approve: async (bundle, pin, guard) => {
          const output = await enroll(
            { type: "approve", bundle, expectedPeerPin: pin },
            () => active(version) && guard(),
          );
          if (!output.bundle) throw new Error("Missing approval");
          return output.bundle;
        },
      });
      coordinator = gateway;
      const capsule = gateway.create(label);
      advertised = host;
      listenerTimer = setTimeout(() => {
        gateway?.reset();
        if (coordinator === gateway) {
          coordinator = null;
          closeListener();
          options.changed();
        }
      }, TTL);
      return { ...result(true), capsule };
    } catch (error) {
      if (active(version)) {
        coordinator?.reset();
        coordinator = null;
        closeListener();
      }
      throw error;
    } finally {
      opening = false;
    }
  }
  async function startJoin(encoded: string, expectedPin: string, version: number, allow: boolean) {
    if (joining || background || starting) throw new Error("A join is already active");
    starting = true;
    let applicant: { gatewayId: string; memberPin: string } | undefined;
    try {
      const capsule = decodeJoinCapsule(encoded, Date.now());
      if (capsule.gatewayPin !== expectedPin)
        throw new NetworkEnrollmentError({
          message: "Gateway pin does not match",
          reason: "invalid",
        });
      const controller = new AbortController();
      abort = controller;
      const guard = () =>
        active(version) && !controller.signal.aborted && Date.now() < capsule.expiresAt;
      let roster = options.getRoster();
      if (!roster) {
        await enroll({ type: "init", role: "member" }, guard);
        roster = options.getRoster();
      }
      if (!guard() || !roster || roster.role !== "member" || roster.peers.length)
        throw new Error("Member is not available for enrollment");
      const local = await options.tls(roster);
      if (!guard() || local.cert !== roster.cert) throw new Error("Member identity changed");
      const url = new URL(capsule.bootstrapUrl);
      const port = Number(capsule.bootstrapUrl.match(/:(\d+)\/?$/)?.[1]);
      const connection = {
        host: url.hostname.replace(/^\[|\]$/g, ""),
        port,
        gatewayCert: capsule.gatewayCert,
        gatewayPin: capsule.gatewayPin,
        local,
        signal: controller.signal,
      };
      const identity = {
        gatewayId: capsule.gatewayId,
        memberPin: certificatePin(local.cert),
      };
      applicant = identity;
      function checkReply(accepted: boolean): asserts accepted {
        if (Date.now() >= capsule.expiresAt)
          throw new NetworkEnrollmentError({ message: "Invitation expired", reason: "expired" });
        if (!guard()) throw new Error("Join cancelled");
        if (!accepted)
          throw new NetworkEnrollmentError({ message: "Invitation rejected", reason: "rejected" });
      }
      const memberLabel = capsule.gatewayLabel ? await options.label?.() : undefined;
      if (!guard()) throw new Error("Join cancelled");
      const invitation = await exchangeJoin({
        ...connection,
        request: {
          type: "redeem",
          token: capsule.token,
          memberId: roster.id,
          ...(memberLabel && { memberLabel }),
        },
      });
      checkReply(invitation.status === "invite");
      withdraw = async () => {
        const response = await exchangeJoin({
          host: connection.host,
          port,
          gatewayCert: capsule.gatewayCert,
          gatewayPin: capsule.gatewayPin,
          local,
          request: { type: "withdraw", token: capsule.token },
        });
        return response.status === "withdrawn";
      };
      const request = await enroll(
        { type: "request", bundle: invitation.bundle, expectedPeerPin: expectedPin },
        guard,
      );
      if (!guard() || !request.bundle) throw new Error("Join cancelled");
      const submitted = await exchangeJoin({
        ...connection,
        request: { type: "submit", token: capsule.token, request: request.bundle },
      });
      checkReply(submitted.status === "pending");
      const waiting = { ...identity, state: "waiting" as const, message: null };
      joining = waiting;
      options.changed();
      const run = async () => {
        try {
          while (guard()) {
            await wait(controller.signal);
            if (!guard()) break;
            let status;
            try {
              status = await exchangeJoin({
                ...connection,
                request: { type: "result", token: capsule.token },
              });
            } catch (error) {
              if (!guard()) break;
              if (!isEnrollmentError(error) || error.reason !== "network") throw error;
              if (joining?.reason !== "network") {
                joining = { ...waiting, reason: "network" };
                options.changed();
              }
              continue;
            }
            if (!guard()) break;
            if (status.status === "refused") {
              withdraw = null;
              throw new NetworkEnrollmentError({ message: "Join rejected", reason: "rejected" });
            }
            if (status.status === "pending") {
              if (joining !== waiting) {
                joining = waiting;
                options.changed();
              }
              continue;
            }
            if (status.status !== "approved") throw new Error("Invalid gateway response");
            await enroll({ type: "finish", bundle: status.bundle }, guard);
            withdraw = null;
            if (allow && !(await options.allowConversations?.(guard)))
              throw new Error("Could not save conversation access");
            if (!guard() || !(await options.enable(guard)) || !guard())
              throw new Error("Unable to enable member");
            joining = null;
            options.changed();
            return;
          }
          if (active(version) && !controller.signal.aborted)
            throw new NetworkEnrollmentError({ message: "Invitation expired", reason: "expired" });
        } catch (error) {
          if (active(version) && !controller.signal.aborted) {
            joining = { ...identity, state: "failed", ...failure(error) };
            options.changed();
          }
        }
      };
      const task = run().finally(() => {
        if (background === task) background = null;
      });
      background = task;
    } catch (error) {
      if (active(version)) {
        abort?.abort();
        abort = null;
        if (applicant) {
          joining = { ...applicant, state: "failed", ...failure(error) };
          options.changed();
        }
      }
      throw error;
    } finally {
      starting = false;
    }
  }
  return {
    prepareCancellation,
    async handle(input: PersonalClusterJoinAction): Promise<PersonalClusterJoinResult> {
      const version = generation;
      try {
        if (!active(version)) throw new Error("Personal network is unavailable");
        if (input.type === "cancel") return await prepareCancellation()();
        if (input.type === "inspect") {
          const capsule = decodeJoinCapsule(input.capsule, Date.now());
          return {
            ...result(true),
            gateway: {
              id: capsule.gatewayId,
              ...(capsule.gatewayLabel && { label: capsule.gatewayLabel }),
              pin: capsule.gatewayPin,
              host: new URL(capsule.bootstrapUrl).hostname.replace(/^\[|\]$/g, ""),
            },
          };
        }
        if (input.type === "create")
          return await create(
            input.advertisedHost,
            version,
            input.includeLabels ? await options.label?.() : undefined,
          );
        if (input.type === "join") {
          await startJoin(
            input.capsule,
            input.expectedGatewayPin,
            version,
            input.allowConversations === true,
          );
          return result(true);
        }
        if (!coordinator || input.type === "conversations") throw new Error("No active invitation");
        if (input.type === "approve")
          await coordinator.approve(input.requestDigest, input.expectedMemberPin);
        else await coordinator.deny(input.requestDigest);
        options.changed();
        return result(true);
      } catch (error) {
        return { ...result(false), ...failure(error) };
      }
    },
    pending: () => coordinator?.pending() ?? [],
    joining: () => joining,
    reset,
    async close() {
      closed = true;
      reset();
      await Promise.all([...closing, ...(background ? [background] : [])]);
    },
  };
}
