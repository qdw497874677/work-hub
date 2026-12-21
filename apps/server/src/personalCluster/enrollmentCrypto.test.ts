// oxlint-disable effecttsgo/node-builtin-import -- The certificate fixture inspects real Node X.509 certificates.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  bundleDigest,
  certificatePin,
  generateEnrollmentIdentity,
  signBundle,
  structuralCertificatePin,
  verifyBundle,
} from "./enrollmentCrypto.ts";
import { dialNetworkPeer, startNetworkListener, type NetworkLink } from "./transport.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("enrollment cryptography", () => {
  it("signs bounded canonical bundles and rejects modifications and mismatched keys", async () => {
    const [a, b] = await Promise.all([
      generateEnrollmentIdentity("a"),
      generateEnrollmentIdentity("b"),
    ]);
    expect(a.key).toContain("BEGIN PRIVATE KEY");
    expect(new NodeCrypto.X509Certificate(a.cert).subject).not.toBe(
      new NodeCrypto.X509Certificate(b.cert).subject,
    );
    const token = signBundle("invite", { z: [true, 1], a: "hello" }, a.cert, a.key);
    const pin = certificatePin(a.cert);
    expect(structuralCertificatePin(a.cert)).toBe(pin);
    {
      using _clock = vi
        .spyOn(Date, "now")
        .mockReturnValue(Date.parse(new NodeCrypto.X509Certificate(a.cert).validTo) + 1);
      expect(structuralCertificatePin(a.cert)).toBe(pin);
      expect(() => certificatePin(a.cert)).toThrow();
      expect(() => verifyBundle("invite", token)).toThrow();
    }
    expect(token).not.toContain(a.key);
    expect(verifyBundle("invite", token)).toEqual({
      payload: { a: "hello", z: [true, 1] },
      cert: a.cert,
      pin: certificatePin(a.cert),
      digest: bundleDigest(token),
    });
    expect(() => verifyBundle("request", token)).toThrow();
    expect(() => signBundle("invite", {}, a.cert, b.key)).toThrow();
    expect(() => signBundle("invite", { data: "x".repeat(24 * 1024) }, a.cert, a.key)).toThrow();
    const fields = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    const signature = Buffer.from(fields.sig, "base64url");
    const order = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");
    const s = BigInt(`0x${signature.subarray(32).toString("hex")}`);
    Buffer.from((order - s).toString(16).padStart(64, "0"), "hex").copy(signature, 32);
    const malleated = { ...fields, sig: signature.toString("base64url") };
    expect(() =>
      verifyBundle("invite", Buffer.from(JSON.stringify(malleated)).toString("base64url")),
    ).toThrow();
    for (const modified of [
      { ...fields, payload: { a: "evil" } },
      { ...fields, cert: b.cert },
      { ...fields, extra: 1 },
      { ...fields, sig: `${fields.sig}=` },
    ]) {
      expect(() =>
        verifyBundle("invite", Buffer.from(JSON.stringify(modified)).toString("base64url")),
      ).toThrow();
    }
    expect(() => verifyBundle("invite", `${token}=`)).toThrow();
    expect(() => verifyBundle("invite", "A".repeat(24 * 1024 + 1))).toThrow();
  });

  it("uses generated self-signed leaves as TLS trust anchors and denies a wrong pin", async () => {
    const [gatewayKey, memberKey] = await Promise.all([
      generateEnrollmentIdentity("gateway"),
      generateEnrollmentIdentity("member"),
    ]);
    const gateway = {
      identity: { id: "gateway", role: "gateway" as const, pin: certificatePin(gatewayKey.cert) },
      tls: { ...gatewayKey, ca: memberKey.cert },
    };
    const member = {
      identity: { id: "member", role: "member" as const, pin: certificatePin(memberKey.cert) },
      tls: { ...memberKey, ca: gatewayKey.cert },
    };
    const incoming = deferred<NetworkLink>();
    const listener = await startNetworkListener({
      ...gateway,
      peers: [member.identity],
      host: "127.0.0.1",
      port: 0,
      onLink: incoming.resolve,
    });
    try {
      await expect(
        dialNetworkPeer({
          ...member,
          peer: { ...gateway.identity, pin: member.identity.pin },
          host: "127.0.0.1",
          port: listener.port,
          signal: new AbortController().signal,
          onLink: () => {
            throw new Error("unexpected link");
          },
        }),
      ).rejects.toThrow();
      const outgoing = deferred<NetworkLink>();
      await dialNetworkPeer({
        ...member,
        peer: gateway.identity,
        host: "127.0.0.1",
        port: listener.port,
        signal: new AbortController().signal,
        onLink: outgoing.resolve,
      });
      const [server, client] = await Promise.all([incoming.promise, outgoing.promise]);
      const message = deferred<unknown>();
      server.onMessage(message.resolve);
      client.send({ hello: true });
      expect(await message.promise).toEqual({ hello: true });
    } finally {
      await listener.close();
    }
  });
});
