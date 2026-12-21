// oxlint-disable effecttsgo/node-builtin-import -- Enrollment pins identify the public key in the TLS certificate.
import * as NodeCrypto from "node:crypto";
import * as NodeTls from "node:tls";
import * as Schema from "effect/Schema";

import { decodeEnrollmentRoster, type EnrollmentRoster } from "./enrollment.ts";
import type { NetworkNodeOptions } from "./node.ts";
import type { NetworkTlsMaterial } from "./transport.ts";

const Id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/));
const Endpoint = Schema.Struct({
  host: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9:.%-]{1,253}$/)),
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
});
const Pin = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/));
const Role = Schema.Literals(["member", "gateway"]);
const Roster = Schema.Struct({
  version: Schema.Literal(1),
  enabled: Schema.Boolean,
  role: Role,
  listen: Schema.optionalKey(Endpoint),
  peers: Schema.Array(
    Schema.Struct({
      id: Id,
      role: Role,
      pin: Pin,
      dial: Schema.optionalKey(Endpoint),
    }),
  ).check(Schema.isMaxLength(64)),
});
const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Union([
      Roster,
      Schema.Struct({ version: Schema.Literal(1), enabled: Schema.Literal(false) }),
    ]),
  ),
);

export function parseNetworkConfig(raw: string) {
  if (Buffer.byteLength(raw) > 4 * 1024 * 1024)
    throw new Error("Personal network config too large");
  const header: unknown = JSON.parse(raw);
  if (header && typeof header === "object" && "version" in header && header.version === 2) {
    return decodeEnrollmentRoster(raw);
  }
  if (Buffer.byteLength(raw) > 64 * 1024) throw new Error("Personal network config too large");
  return decode(raw, { onExcessProperty: "error" });
}

export function networkCertificatePin(cert: string) {
  const spki = new NodeCrypto.X509Certificate(cert).publicKey.export({
    type: "spki",
    format: "der",
  });
  return NodeCrypto.createHash("sha256").update(spki).digest("base64url");
}

export function prepareNetworkNode(
  config: typeof Roster.Type | EnrollmentRoster,
  environmentId: string,
  tls: NetworkTlsMaterial,
): NetworkNodeOptions {
  // Validate local key/certificate even if this node only dials and never creates a listener.
  NodeTls.createSecureContext(tls);
  const pin = networkCertificatePin(tls.cert);
  const peers = config.peers.map(({ id, role, pin: peerPin, dial }) => {
    if (!dial && !config.listen) throw new Error("Peer requires a listener or a dial address");
    return { identity: { id, role, pin: peerPin }, ...(dial && { dial }) };
  });
  return {
    identity: { id: environmentId, role: config.role, pin },
    tls,
    ...(config.listen && { listen: config.listen }),
    peers,
  };
}
