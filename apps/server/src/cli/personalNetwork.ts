import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";

import {
  readEnrollmentIdentity as readLocalEnrollmentIdentity,
  runEnrollmentAction as runLocalEnrollmentAction,
} from "../personalNetwork/localEnrollment.ts";
import { authLocationFlags, type CliAuthLocationFlags, resolveCliAuthConfig } from "./config.ts";

class NetworkCliUsageError extends Schema.TaggedError<NetworkCliUsageError>()(
  "NetworkCliUsageError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

const maxBundleBytes = 64 * 1024;
const usageError = (detail: string) => new NetworkCliUsageError({ detail });
const inputFlag = Flag.String("from").pipe(
  Flag.withDescription("Local public bundle file to read."),
);
const outputFlag = Flag.String("out").pipe(
  Flag.withDescription(
    "New local file for the public transfer bundle; never overwrites. On failure, inspect and remove the reserved file before retrying.",
  ),
);
const pinFlag = Flag.String("expected-pin").pipe(
  Flag.withDescription("Peer SPKI fingerprint, verified independently of the bundle."),
);
const hostFlag = Flag.String("host").pipe(
  Flag.withDescription("Advertised listener host the dialer connects to."),
);
const portFlag = Flag.Int("port").pipe(
  Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))),
  Flag.withDescription("Advertised listener port the dialer connects to."),
);

const getConfig = Effect.fn("network.getConfig")(function* (flags: CliAuthLocationFlags) {
  return yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel).pipe(
    Effect.provideService(References.MinimumLogLevel, "None"),
  );
});

const runEnrollmentAction = (...args: Parameters<typeof runLocalEnrollmentAction>) =>
  runLocalEnrollmentAction(...args).pipe(Effect.provideService(References.MinimumLogLevel, "None"));
const readEnrollmentIdentity = (...args: Parameters<typeof readLocalEnrollmentIdentity>) =>
  readLocalEnrollmentIdentity(...args).pipe(
    Effect.provideService(References.MinimumLogLevel, "None"),
  );

/** Read a bounded regular file; never treat its contents as a path or a CLI argument. */
export const readBundle = Effect.fn("network.readBundle")(function* (filename: string) {
  const fs = yield* FileSystem.FileSystem;
  const before = yield* fs.stat(filename);
  if (before.type !== "File" || Number(before.size) > maxBundleBytes) {
    return yield* usageError("Bundle must be a regular file no larger than 64 KiB.");
  }
  const file = yield* fs.open(filename, { flag: "r" });
  const info = yield* file.stat;
  if (info.type !== "File" || Number(info.size) > maxBundleBytes) {
    return yield* usageError("Bundle must be a regular file no larger than 64 KiB.");
  }
  const buffer = new Uint8Array(maxBundleBytes + 1);
  let size = 0;
  while (size < buffer.length) {
    const count = yield* file.read(buffer.subarray(size));
    if (count === 0) break;
    size += count;
  }
  if (size > maxBundleBytes) return yield* usageError("Bundle must be no larger than 64 KiB.");
  return yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)),
    catch: () => usageError("Bundle must be UTF-8 text."),
  });
}, Effect.scoped);

const summary = (identity: {
  id: string;
  pin: string;
  role: string;
  enabled: boolean;
  peerIds: readonly string[];
}) =>
  `ID: ${identity.id}\nRole: ${identity.role}\nSPKI fingerprint: ${identity.pin}\nEnabled: ${identity.enabled ? "yes" : "no"}\nPeers: ${identity.peerIds.join(", ") || "none"}`;

// Reserve the destination before changing enrollment state. An unsuccessful operation leaves
// the reserved empty file in place so it cannot accidentally overwrite someone else's file.
const withBundleOutput = Effect.fn("network.withBundleOutput")(function* <E, R>(
  filename: string,
  run: () => Effect.Effect<{ bundle?: string }, E, R>,
) {
  const file = yield* (yield* FileSystem.FileSystem).open(filename, { flag: "wx", mode: 0o600 });
  const result = yield* run();
  if (result.bundle === undefined) return yield* usageError("Enrollment did not produce a bundle.");
  yield* file.writeAll(new TextEncoder().encode(result.bundle));
  yield* Console.log(`Public bundle written to ${filename}.`);
}, Effect.scoped);

const initCommand = Command.make("init", {
  ...authLocationFlags,
  role: Flag.Literals("role", ["gateway", "member"]),
  listenHost: Flag.String("listen-host").pipe(
    Flag.withDescription("Local listener host."),
    Flag.optional,
  ),
  listenPort: Flag.Int("listen-port").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))),
    Flag.withDescription("Local listener port."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Initialize this machine's identity and optional listener (offline only).",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (Option.isSome(flags.listenHost) !== Option.isSome(flags.listenPort)) {
        return yield* usageError("Supply both --listen-host and --listen-port, or neither.");
      }
      const listen =
        Option.isSome(flags.listenHost) && Option.isSome(flags.listenPort)
          ? { host: flags.listenHost.value, port: flags.listenPort.value }
          : undefined;
      const config = yield* getConfig(flags);
      const identity = yield* runEnrollmentAction(config, {
        type: "init",
        role: flags.role,
        ...(listen && { listen }),
      });
      yield* Console.log(summary(identity));
    }),
  ),
);

const fingerprintCommand = Command.make("fingerprint", { ...authLocationFlags }).pipe(
  Command.withDescription("Show this machine's public identity and SPKI fingerprint."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      yield* Console.log(summary(yield* readEnrollmentIdentity(yield* getConfig(flags))));
    }),
  ),
);

const inviteCommand = Command.make("invite", {
  ...authLocationFlags,
  memberId: Flag.String("member-id").pipe(Flag.withDescription("Expected member environment ID.")),
  dialer: Flag.Literals("dialer", ["gateway", "member"]),
  host: hostFlag,
  port: portFlag,
  out: outputFlag,
}).pipe(
  Command.withDescription(
    "Create an invitation for a member; transfer the public file separately.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const config = yield* getConfig(flags);
      yield* withBundleOutput(flags.out, () =>
        runEnrollmentAction(config, {
          type: "invite",
          memberId: flags.memberId,
          dialer: flags.dialer,
          endpoint: { host: flags.host, port: flags.port },
        }),
      );
    }),
  ),
);

const exchangeCommand = (type: "request" | "approve") =>
  Command.make(type, {
    ...authLocationFlags,
    from: inputFlag,
    expectedPin: pinFlag,
    out: outputFlag,
  }).pipe(
    Command.withDescription(
      type === "request"
        ? "Accept an invitation after independently verifying the gateway fingerprint."
        : "Approve a request after independently verifying the member fingerprint.",
    ),
    Command.withHandler((flags) =>
      Effect.gen(function* () {
        const bundle = yield* readBundle(flags.from);
        const config = yield* getConfig(flags);
        yield* withBundleOutput(flags.out, () =>
          runEnrollmentAction(config, {
            type,
            bundle,
            expectedPeerPin: flags.expectedPin,
          }),
        );
      }),
    ),
  );

const finishCommand = Command.make("finish", { ...authLocationFlags, from: inputFlag }).pipe(
  Command.withDescription("Complete enrollment using the public approval bundle."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const bundle = yield* readBundle(flags.from);
      const config = yield* getConfig(flags);
      yield* Console.log(summary(yield* runEnrollmentAction(config, { type: "finish", bundle })));
    }),
  ),
);

const removeCommand = Command.make("remove", {
  ...authLocationFlags,
  peerId: Argument.String("peer-id").pipe(
    Argument.withDescription("Peer environment ID to remove."),
  ),
}).pipe(
  Command.withDescription("Remove a peer from this machine's personal network."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const config = yield* getConfig(flags);
      yield* Console.log(
        summary(yield* runEnrollmentAction(config, { type: "remove", peerId: flags.peerId })),
      );
    }),
  ),
);

export const personalNetworkCommand = Command.make("network").pipe(
  Command.withDescription(
    "Manage personal network enrollment offline. Stop the local server first; compare fingerprints independently.",
  ),
  Command.withSubcommands([
    initCommand,
    fingerprintCommand,
    inviteCommand,
    exchangeCommand("request"),
    exchangeCommand("approve"),
    finishCommand,
    removeCommand,
  ]),
);
