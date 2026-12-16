import { BotError, type BotRemoteAction, type BotRemoteSnapshot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import type { BotCarrier } from "../personalCluster/botCarrier.ts";
import { PersonalCluster } from "../personalCluster/runtime.ts";
import { makeRemoteFiles } from "./BotRemoteFile.ts";
import { makeRemoteInbox } from "./BotRemoteInbox.ts";
import { makeRemoteOutbox } from "./BotRemoteOutbox.ts";

const unavailable = new BotError({
  reason: "unavailable",
  detail: "Device collaboration is not available on this host.",
});
const disconnected: BotCarrier = {
  peers: () => [],
  call: () => Effect.fail(unavailable),
  register: () => Effect.void,
};

// Separate loops keep a slow peer from blocking local approvals or incoming stop requests.
const startRecovery = Effect.fn("BotRemote.startRecovery")(function* (
  tick: Effect.Effect<boolean, BotError>,
) {
  const queue = yield* Queue.sliding<void>(1);
  yield* Effect.gen(function* () {
    const pending = yield* tick.pipe(
      Effect.catch((error) =>
        Effect.logWarning("Remote Bot reconciliation interrupted", error.reason).pipe(
          Effect.as(true),
        ),
      ),
    );
    const next = Queue.take(queue);
    if (pending) yield* next.pipe(Effect.timeoutOption("2 seconds"));
    else yield* next;
  }).pipe(Effect.forever, Effect.forkScoped);
  return Queue.offer(queue, undefined).pipe(Effect.asVoid);
});

export const makeBotRemote = Effect.fn("BotRemote.make")(function* (
  deps: Omit<Parameters<typeof makeRemoteInbox>[0], "carrier">,
) {
  const sql = yield* SqlClient.SqlClient;
  const cluster = Option.getOrUndefined(yield* Effect.serviceOption(PersonalCluster));
  const carrier = cluster?.botCarrier ?? disconnected;
  const files = yield* makeRemoteFiles;
  const inbox = yield* makeRemoteInbox({ ...deps, carrier, files });
  const outbox = yield* makeRemoteOutbox({ ...deps, carrier, files });
  const wakeInbox = yield* startRecovery(inbox.tick);
  const wakeOutbox = yield* startRecovery(outbox.tick);
  if (cluster?.botPeerChanges) {
    yield* cluster.botPeerChanges.pipe(
      Stream.runForEach(() =>
        deps.notify.pipe(Effect.andThen(wakeOutbox), Effect.andThen(wakeInbox)),
      ),
      Effect.forkScoped,
    );
  }
  yield* carrier.register((peer, packet) =>
    inbox
      .receive(peer, packet)
      .pipe(
        Effect.tap((response) =>
          packet.type === "status" ||
          packet.type === "directory" ||
          (packet.type === "chunk" &&
            response.type === "receipt" &&
            response.state === "transferring")
            ? Effect.void
            : wakeInbox,
        ),
      ),
  );
  const remote = Effect.fn("BotRemote.remote")(function* (action: BotRemoteAction) {
    yield* deps.profiles.requireEnabled;
    switch (action.type) {
      case "read":
        break;
      case "publish":
      case "unpublish":
      case "revoke":
      case "decide":
        yield* inbox.act(action);
        yield* wakeInbox;
        break;
      default:
        yield* outbox.act(action);
        yield* wakeOutbox;
    }
    return yield* deps.profiles.withAdmission(
      Effect.gen(function* () {
        yield* deps.profiles.requireEnabled;
        if (action.type === "read" && action.pendingOnly)
          return {
            peers: [],
            directory: [],
            outgoing: [],
            ...(yield* inbox.readPending),
          } satisfies BotRemoteSnapshot;
        return {
          peers: carrier.peers(),
          ...(yield* inbox.read),
          ...(yield* outbox.read),
        } satisfies BotRemoteSnapshot;
      }),
    );
  });
  const invalidateLocked = Effect.gen(function* () {
    yield* sql`UPDATE bot_remote_publications SET active = 0 WHERE active = 1`;
    yield* sql`UPDATE bot_remote_outbox SET state = CASE WHEN attempted = 0 THEN 'stopped' ELSE 'stopping' END
      WHERE state IN ('queued', 'uncertain', 'pending', 'transferring', 'running', 'revoked-running')`;
  });
  return { remote, stopRemoteLocked: outbox.stopAll, invalidateLocked, wakeOutbox };
});
