import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { allowsRemoteClients } from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { parseNetworkConfig } from "./config.ts";
import { applyEnrollment, type EnrollmentAction, EnrollmentRoster } from "./enrollment.ts";
import {
  certificatePin,
  structuralCertificatePin,
  generateEnrollmentIdentity,
} from "./enrollmentCrypto.ts";

export class NetworkEnrollmentError extends Schema.TaggedError<NetworkEnrollmentError>()(
  "NetworkEnrollmentError",
  { message: Schema.String },
) {}

const refused = (message: string) => new NetworkEnrollmentError({ message });
const SECRET = "personal-network-enrollment-identity-v2";
const encodedIdentity = Schema.fromJsonString(
  Schema.Struct({ id: Schema.String, cert: Schema.String, key: Schema.String }),
);
const decodeIdentity = Schema.decodeUnknownOption(encodedIdentity);
const encodeIdentity = Schema.encodeEffect(encodedIdentity);
const encodeRoster = Schema.encodeEffect(Schema.fromJsonString(EnrollmentRoster));

// Keep the grant out of both strict roster formats and bind it to the actual
// device and center keys, including externally provisioned v1 certificates.
export function conversationAuthority(
  roster: Extract<ReturnType<typeof parseNetworkConfig>, { role: unknown }>,
  id: string | null,
  legacyPin: string | null,
) {
  if (!id || (roster.version === 2 && roster.id !== id)) return null;
  const pin = roster.version === 2 ? structuralCertificatePin(roster.cert) : legacyPin;
  if (!pin) return null;
  const center = roster.role === "member" ? roster.peers[0] : undefined;
  if (roster.role === "member" && !center) return null;
  return JSON.stringify([id, pin, center?.id, center?.pin]);
}

export const saveConversationAccess = Effect.fn("PersonalCluster.saveConversationAccess")(
  function* (authority: string | null) {
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    yield* writeFileStringAtomically({
      filePath: path.join(stateDir, "personal-network", "conversation-access.json"),
      contents: `${authority ?? "null"}\n`,
    });
  },
);

export const readNetworkConfig = Effect.fn("PersonalCluster.readConfig")(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(stateDir, "personal-network", "config.json");
  const raw = yield* fs
    .readFileString(file)
    .pipe(
      Effect.catch((e) =>
        e.reason._tag === "NotFound"
          ? Effect.succeed(null)
          : Effect.fail(refused("Cannot read the personal network configuration.")),
      ),
    );
  if (raw === null) return null;
  return yield* Effect.try({
    try: () => parseNetworkConfig(raw),
    catch: () =>
      refused("Invalid personal network configuration. The existing file was not replaced."),
  });
});

const enrollmentIdentity = Effect.fn("PersonalCluster.enrollmentIdentity")(function* (
  id: string,
  create: boolean,
) {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const stored = yield* store.get(SECRET);
  if (Option.isSome(stored)) {
    const identity = decodeIdentity(new TextDecoder().decode(stored.value));
    if (Option.isNone(identity) || identity.value.id !== id)
      return yield* refused(
        "The saved node identity is invalid or belongs to another environment.",
      );
    return identity.value;
  }
  if (!create)
    return yield* refused(
      "The enrolled private identity is missing. Restore it rather than replacing the node key.",
    );
  const existing = yield* store.get("personal-network-node-key");
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  if (
    Option.isSome(existing) ||
    (yield* fs.exists(path.join(stateDir, "personal-network", "node.pem"))) ||
    (yield* fs.exists(path.join(stateDir, "personal-network", "ca.pem")))
  ) {
    return yield* refused("Existing manually provisioned identity found; refusing to replace it.");
  }
  const material = yield* Effect.tryPromise({
    try: () => generateEnrollmentIdentity(id),
    catch: () =>
      refused("Could not generate a local node identity. Check that OpenSSL is available."),
  });
  const identity = { id, cert: material.cert, key: material.key };
  yield* store.create(SECRET, new TextEncoder().encode(yield* encodeIdentity(identity)));
  return identity;
});

export const tlsForEnrollment = Effect.fn("PersonalCluster.tlsForEnrollment")(function* (
  roster: EnrollmentRoster,
  id: string,
) {
  const local = yield* enrollmentIdentity(id, false);
  if (roster.id !== id || local.cert !== roster.cert)
    return yield* refused("Node identity does not match the saved enrollment.");
  yield* Effect.try({
    try: () => certificatePin(local.cert),
    catch: () => refused("An expired node identity cannot start the personal network."),
  });
  return {
    key: local.key,
    cert: local.cert,
    ca: roster.peers.length ? roster.peers.map((peer) => peer.cert).join("\n") : local.cert,
  };
});

export const publicEnrollment = (roster: EnrollmentRoster) => ({
  id: roster.id,
  pin: structuralCertificatePin(roster.cert),
  role: roster.role,
  enabled: roster.enabled,
  peerIds: roster.peers.map((p) => p.id),
});

// Caller owns the instance's offline lock or the live manager's semaphore for the entire exchange.
export const changeEnrollment = Effect.fn("PersonalCluster.changeEnrollment")(function* (
  action: EnrollmentAction,
) {
  const previous = yield* readNetworkConfig();
  if (previous && previous.version !== 2)
    return yield* refused(
      "Manually provisioned personal network configurations cannot be overwritten by enrollment.",
    );
  if (action.type !== "remove" && !allowsRemoteClients(yield* ManagedPolicy.ManagedPolicy))
    return yield* refused("Managed policy does not allow remote clients.");
  if (!previous && action.type !== "init")
    return yield* refused("Initialize this node before enrolling a peer.");
  const id = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId;
  const local = yield* enrollmentIdentity(id, action.type === "init" && previous === null);
  if (previous && (previous.id !== id || previous.cert !== local.cert))
    return yield* refused("The saved roster and the local node identity do not match.");
  const now = yield* Clock.currentTimeMillis;
  const result = yield* Effect.try({
    try: () => applyEnrollment(previous, local, action, now),
    catch: (e) =>
      refused(
        e instanceof Error && /^Enrollment: [a-z ]{1,120}$/i.test(e.message)
          ? e.message
          : "Invalid or untrusted enrollment data. Check the public bundle, fingerprint, and expiry.",
      ),
  });
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  if (action.type === "remove" && previous?.role === "member") yield* saveConversationAccess(null);
  yield* writeFileStringAtomically({
    filePath: path.join(stateDir, "personal-network", "config.json"),
    contents: `${yield* encodeRoster(result.state)}\n`,
  });
  return result;
});
