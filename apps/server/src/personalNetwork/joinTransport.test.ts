// @effect-diagnostics nodeBuiltinImport:off
import * as NodeTls from "node:tls";
import { describe, expect, it, vi } from "vite-plus/test";
import { certificatePin, generateEnrollmentIdentity } from "./enrollmentCrypto.ts";
import {
  exchangeJoin,
  listenForJoin,
  type JoinWireRequest,
  type JoinWireReply,
} from "./joinTransport.ts";

describe("join rendezvous transport", () => {
  it("authenticates both TLS peers, exchanges bounded requests, and closes", async () => {
    const [gateway, member, stranger] = await Promise.all([
      generateEnrollmentIdentity("gateway"),
      generateEnrollmentIdentity("member"),
      generateEnrollmentIdentity("stranger"),
    ]);
    const onRequest = vi.fn(
      async (_pin: string, request: JoinWireRequest): Promise<JoinWireReply> =>
        request.type === "redeem"
          ? { status: "invite" as const, bundle: "signed_bundle" }
          : { status: "pending" as const },
    );
    const listener = await listenForJoin({ host: "127.0.0.1", tls: gateway, onRequest });
    const options = {
      host: "127.0.0.1",
      port: listener.port,
      gatewayCert: gateway.cert,
      gatewayPin: certificatePin(gateway.cert),
      local: member,
    };
    try {
      await expect(
        exchangeJoin({
          ...options,
          gatewayPin: certificatePin(stranger.cert),
          request: { type: "result", token: "A".repeat(43) },
        }),
      ).rejects.toThrow();
      await expect(
        exchangeJoin({
          ...options,
          gatewayCert: stranger.cert,
          gatewayPin: certificatePin(stranger.cert),
          request: { type: "result", token: "A".repeat(43) },
        }),
      ).rejects.toThrow();
      expect(onRequest).not.toHaveBeenCalled();
      await expect(
        exchangeJoin({
          ...options,
          request: { type: "redeem", memberId: "member", token: "A".repeat(43) },
        }),
      ).resolves.toEqual({ status: "invite", bundle: "signed_bundle" });
      expect(onRequest).toHaveBeenCalledWith(certificatePin(member.cert), {
        type: "redeem",
        memberId: "member",
        token: "A".repeat(43),
      });
      await expect(
        exchangeJoin({
          ...options,
          request: { type: "submit", request: "signed_request", token: "A".repeat(43) },
        }),
      ).resolves.toEqual({ status: "pending" });
      const socket = NodeTls.connect({
        host: options.host,
        port: options.port,
        ...member,
        ca: gateway.cert,
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
        checkServerIdentity: () => undefined,
      });
      await new Promise<void>((resolve, reject) => {
        socket.on("error", reject);
        socket.once("secureConnect", () => {
          const body = Buffer.from(
            JSON.stringify({ type: "result", token: "A".repeat(43), url: "https://evil.example" }),
          );
          const header = Buffer.alloc(4);
          header.writeUInt32BE(body.length);
          socket.write(Buffer.concat([header, body]));
        });
        socket.once("close", () => resolve());
      });
      expect(onRequest).toHaveBeenCalledTimes(2);
      const oversized = NodeTls.connect({
        host: options.host,
        port: options.port,
        ...member,
        ca: gateway.cert,
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
        checkServerIdentity: () => undefined,
      });
      await new Promise<void>((resolve, reject) => {
        oversized.on("error", reject);
        oversized.once("secureConnect", () => {
          const header = Buffer.alloc(4);
          header.writeUInt32BE(32 * 1024 + 1);
          oversized.write(header.subarray(0, 2));
          oversized.write(header.subarray(2));
        });
        oversized.once("close", () => resolve());
      });
      expect(onRequest).toHaveBeenCalledTimes(2);
      const unauthenticated = NodeTls.connect({
        host: options.host,
        port: options.port,
        ca: gateway.cert,
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
        checkServerIdentity: () => undefined,
      });
      await new Promise<void>((resolve) => {
        unauthenticated.on("error", () => {});
        unauthenticated.once("close", () => resolve());
      });
      expect(onRequest).toHaveBeenCalledTimes(2);
    } finally {
      await listener.close();
    }
    await expect(
      exchangeJoin({ ...options, request: { type: "result", token: "A".repeat(43) } }),
    ).rejects.toThrow();
  });
});
