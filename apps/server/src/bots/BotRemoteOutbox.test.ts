import { expect, it } from "@effect/vitest";
import {
  BotError,
  BotId,
  CommandId,
  type BotRemotePacket,
  type BotRemoteResponse,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { remoteOutboxMigration } from "../persistence/Migrations/BotRemoteOutboxSchema.ts";
import type { BotCarrier } from "../personalCluster/botCarrier.ts";
import type { BotProfiles } from "./BotProfiles.ts";
import { makeRemoteOutbox } from "./BotRemoteOutbox.ts";

it.effect("recovers revoked-running requests and keeps old active requests visible", () =>
  Effect.gen(function* () {
    yield* remoteOutboxMigration;
    const sql = yield* SqlClient.SqlClient;
    for (let i = 0; i < 503; i++) {
      const id = `request-${i}`;
      yield* sql`INSERT INTO bot_remote_outbox (command_id, request_id, digest, peer_id, authority, source_bot_id,
        source_label, publication_id, target_bot_id, target_label, operation, text, acceptance, queue_if_offline,
        attempted, created_at, state) VALUES (${id}, ${id}, 'digest', 'device', 'pin', 'source', 'Source', 'pub',
        'target', 'Target', 'consult', 'question', NULL, 0, 1, ${i < 2 ? "2025-01-01T00:00:00.000Z" : "2026-01-01T00:00:00.000Z"}, ${i < 2 ? "revoked-running" : "stopped"})`;
    }
    let remoteState: "revoked-running" | "stopped" = "revoked-running";
    const packets: string[] = [];
    const carrier: BotCarrier = {
      peers: () => [{ peerId: "device", authority: "pin", connected: true }],
      register: () => Effect.void,
      call: (_peer, packet) => {
        packets.push(packet.type);
        if (packet.type === "directory")
          return Effect.fail(new BotError({ reason: "invalid", detail: "unexpected" }));
        return Effect.succeed({
          type: "receipt",
          requestId: packet.requestId,
          digest: packet.digest,
          state: remoteState,
          reply: "not authorized",
          threadId: null,
        });
      },
    };
    const profiles = {
      withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
      requireActive: () => Effect.succeed({ id: BotId.make("source"), displayName: "Source" }),
    } as unknown as Pick<BotProfiles["Service"], "withAdmission" | "requireActive">;
    const outbox = yield* makeRemoteOutbox({ carrier, profiles, notify: Effect.void });
    const active = (yield* outbox.read).outgoing.filter((row) => row.state === "revoked-running");
    expect(active).toHaveLength(2);
    expect((yield* outbox.read).outgoing).toHaveLength(502);
    expect(active[0]?.canRetry).toBe(false);
    const first = { requestId: "request-0", digest: "digest" };
    expect((yield* outbox.act({ type: "retry", ...first }).pipe(Effect.result))._tag).toBe(
      "Failure",
    );
    expect((yield* outbox.act({ type: "accept", ...first }).pipe(Effect.result))._tag).toBe(
      "Failure",
    );
    yield* outbox.tick;
    expect(packets).toEqual(["status", "status"]);
    expect(
      (yield* outbox.read).outgoing.find((row) => row.requestId === first.requestId)?.reply,
    ).toBeNull();
    yield* outbox.act({ type: "stop", ...first });
    yield* outbox.stopAll(BotId.make("source"));
    yield* outbox.tick;
    expect(packets).toEqual(["status", "status", "stop", "stop"]);
    expect((yield* outbox.read).outgoing.filter((row) => row.state === "stopping")).toHaveLength(2);
    remoteState = "stopped";
    yield* outbox.tick;
    expect((yield* outbox.read).outgoing.filter((row) => row.state === "stopping")).toHaveLength(0);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("advances fairly past stalled requests to stop intents with bounded work", () =>
  Effect.gen(function* () {
    yield* remoteOutboxMigration;
    const sql = yield* SqlClient.SqlClient;
    for (let i = 0; i < 105; i++) {
      const id = `request-${i}`;
      yield* sql`INSERT INTO bot_remote_outbox (command_id, request_id, digest, peer_id, authority, source_bot_id,
        source_label, publication_id, target_bot_id, target_label, operation, text, acceptance, queue_if_offline,
        attempted, created_at, state) VALUES (${id}, ${id}, 'digest', 'device', 'pin', 'source', 'Source', 'pub',
        'target', 'Target', 'consult', 'question', NULL, 0, 1, '2026-01-01T00:00:00.000Z', ${i === 104 ? "stopping" : "uncertain"})`;
    }
    const packets: string[] = [];
    const carrier: BotCarrier = {
      peers: () => [{ peerId: "device", authority: "pin", connected: true }],
      register: () => Effect.void,
      call: (_peer, packet) => {
        packets.push(packet.type);
        return Effect.fail(new BotError({ reason: "unavailable", detail: "offline" }));
      },
    };
    const profiles = {
      withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
      requireActive: () => Effect.succeed({ id: BotId.make("source"), displayName: "Source" }),
    } as unknown as Pick<BotProfiles["Service"], "withAdmission" | "requireActive">;
    const outbox = yield* makeRemoteOutbox({ carrier, profiles, notify: Effect.void });
    for (let i = 0; i < 14; i++) {
      const before = packets.length;
      yield* outbox.tick;
      expect(packets.length - before).toBeLessThanOrEqual(8);
    }
    expect(packets.filter((type) => type === "stop")).toHaveLength(1);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("only explicit retry after missing status resends the original identifier", () =>
  Effect.gen(function* () {
    yield* remoteOutboxMigration;
    const sourceBotId = BotId.make("source");
    const peer = { peerId: "device", authority: "pin", connected: true };
    const ids: string[] = [];
    let notifications = 0;
    const carrier: BotCarrier = {
      peers: () => [peer],
      register: () => Effect.void,
      call: (_peer, packet) => {
        if (packet.type === "directory")
          return Effect.succeed({
            type: "directory",
            entries: [{ publicationId: "pub", botId: BotId.make("target"), label: "Target" }],
            cursor: null,
          });
        if (packet.type === "submit") {
          ids.push(packet.requestId);
          return Effect.fail(new BotError({ reason: "unavailable", detail: "lost" }));
        }
        return Effect.succeed({
          type: "receipt",
          requestId: packet.requestId,
          digest: packet.digest,
          state: "missing",
          reply: null,
          threadId: null,
        });
      },
    };
    const profiles = {
      withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
      requireActive: () => Effect.succeed({ id: sourceBotId, displayName: "Source" }),
    } as unknown as Pick<BotProfiles["Service"], "withAdmission" | "requireActive">;
    const outbox = yield* makeRemoteOutbox({
      carrier,
      profiles,
      notify: Effect.sync(() => {
        notifications++;
      }),
    });
    yield* outbox.act({ type: "refresh", peerId: peer.peerId, authority: peer.authority });
    yield* outbox.act({
      type: "send",
      peerId: peer.peerId,
      authority: peer.authority,
      commandId: CommandId.make("command"),
      sourceBotId,
      publicationId: "pub",
      operation: "consult",
      text: "question",
      acceptance: null,
      queueIfOffline: false,
    });
    yield* outbox.tick;
    expect((yield* outbox.read).outgoing[0]?.canRetry).toBe(false);
    yield* outbox.tick;
    expect(ids).toHaveLength(1);
    const row = (yield* outbox.read).outgoing[0];
    if (!row) return;
    expect(row.canRetry).toBe(true);
    const count = notifications;
    yield* outbox.tick;
    expect(notifications).toBe(count);
    yield* outbox.act({ type: "retry", requestId: row.requestId, digest: row.digest });
    expect((yield* outbox.read).outgoing[0]?.canRetry).toBe(false);
    yield* outbox.tick;
    expect(ids).toEqual([row.requestId, row.requestId]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "persists uncertain delivery across restart, reconciles without resubmission, and requires acceptance",
  () =>
    Effect.gen(function* () {
      yield* remoteOutboxMigration;
      const sourceBotId = BotId.make("source");
      const peer = { peerId: "device", authority: "pin", connected: true };
      let peers = [peer];
      let submits = 0;
      let status = 0;
      let stored: Extract<BotRemotePacket, { type: "submit" }> | undefined;
      const carrier: BotCarrier = {
        peers: () => peers,
        register: () => Effect.void,
        call: (_peer, packet) => {
          if (packet.type === "directory")
            return Effect.succeed({
              type: "directory",
              entries: [{ publicationId: "pub", botId: BotId.make("target"), label: "Target" }],
              cursor: null,
            });
          if (packet.type === "submit") {
            submits++;
            stored = packet;
            return Effect.fail(
              new BotError({ reason: "unavailable", detail: "lost acknowledgement" }),
            );
          }
          status++;
          return Effect.succeed({
            type: "receipt",
            requestId: packet.requestId,
            digest: packet.digest,
            state: "completed",
            reply: "answer",
            threadId: null,
          } satisfies BotRemoteResponse);
        },
      };
      const profiles = {
        withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
        requireActive: () => Effect.succeed({ id: sourceBotId, displayName: "Source" }),
      } as unknown as Pick<BotProfiles["Service"], "withAdmission" | "requireActive">;
      const deps = { carrier, profiles, notify: Effect.void };
      let outbox = yield* makeRemoteOutbox(deps);
      yield* outbox.act({ type: "refresh", peerId: peer.peerId, authority: peer.authority });
      const send = {
        type: "send",
        peerId: peer.peerId,
        authority: peer.authority,
        commandId: CommandId.make("command"),
        sourceBotId,
        publicationId: "pub",
        operation: "delegate",
        text: "work",
        acceptance: "done",
        queueIfOffline: false,
      } as const;
      for (const acceptance of [null, "   "]) {
        expect((yield* outbox.act({ ...send, acceptance }).pipe(Effect.result))._tag).toBe(
          "Failure",
        );
      }
      yield* outbox.act(send);
      yield* outbox.act(send);
      expect((yield* outbox.act({ ...send, text: "different" }).pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      yield* outbox.tick;
      expect(submits).toBe(1);
      expect((yield* outbox.read).outgoing[0]?.state).toBe("uncertain");
      expect(stored).toBeDefined();
      const uncertain = (yield* outbox.read).outgoing[0];
      if (!uncertain) return;
      expect(
        (yield* outbox
          .act({ type: "retry", requestId: uncertain.requestId, digest: uncertain.digest })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      outbox = yield* makeRemoteOutbox(deps);
      yield* outbox.tick;
      expect(submits).toBe(1);
      expect(status).toBe(1);
      const [result] = (yield* outbox.read).outgoing;
      expect(result?.state).toBe("completed");
      expect(result?.reply).toBe("answer");
      if (!result) return;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE bot_remote_outbox SET reply = NULL WHERE request_id = ${result.requestId}`;
      expect(
        (yield* outbox
          .act({ type: "accept", requestId: result.requestId, digest: result.digest })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      yield* sql`UPDATE bot_remote_outbox SET reply = 'answer' WHERE request_id = ${result.requestId}`;
      yield* outbox.act({ type: "accept", requestId: result.requestId, digest: result.digest });
      yield* outbox.act({ type: "accept", requestId: result.requestId, digest: result.digest });
      expect((yield* outbox.read).outgoing[0]?.state).toBe("accepted");
      yield* sql`UPDATE bot_remote_outbox SET reply = NULL WHERE request_id = ${result.requestId}`;
      expect(
        (yield* outbox
          .act({ type: "accept", requestId: result.requestId, digest: result.digest })
          .pipe(Effect.result))._tag,
      ).toBe("Failure");
      peers = [{ ...peer, authority: "replacement" }];
      expect((yield* outbox.read).directory).toHaveLength(0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "requires offline opt-in and emergency stop persists local cancellation or remote stop intent",
  () =>
    Effect.gen(function* () {
      yield* remoteOutboxMigration;
      const sourceBotId = BotId.make("source");
      let peer = { peerId: "device", authority: "pin", connected: true };
      let submits = 0;
      let stops = 0;
      const carrier: BotCarrier = {
        peers: () => [peer],
        register: () => Effect.void,
        call: (_peer, packet) => {
          if (packet.type === "directory")
            return Effect.succeed({
              type: "directory",
              entries: [{ publicationId: "pub", botId: BotId.make("target"), label: "Target" }],
              cursor: null,
            });
          if (packet.type === "submit") {
            submits++;
            return Effect.fail(new BotError({ reason: "unavailable", detail: "lost" }));
          }
          stops++;
          return Effect.succeed({
            type: "receipt",
            requestId: packet.requestId,
            digest: packet.digest,
            state: "stopped",
            reply: null,
            threadId: null,
          });
        },
      };
      const profiles = {
        withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
        requireActive: () => Effect.succeed({ id: sourceBotId, displayName: "Source" }),
      } as unknown as Pick<BotProfiles["Service"], "withAdmission" | "requireActive">;
      const outbox = yield* makeRemoteOutbox({ carrier, profiles, notify: Effect.void });
      yield* outbox.act({ type: "refresh", peerId: peer.peerId, authority: peer.authority });
      const send = {
        type: "send",
        peerId: peer.peerId,
        authority: peer.authority,
        commandId: CommandId.make("first"),
        sourceBotId,
        publicationId: "pub",
        operation: "consult",
        text: "question",
        acceptance: null,
        queueIfOffline: false,
      } as const;
      yield* outbox.act(send);
      yield* outbox.tick;
      peer = { ...peer, connected: false };
      expect(
        (yield* outbox.act({ ...send, commandId: CommandId.make("no-opt-in") }).pipe(Effect.result))
          ._tag,
      ).toBe("Failure");
      yield* outbox.act({ ...send, commandId: CommandId.make("offline"), queueIfOffline: true });
      yield* outbox.stopAll(sourceBotId);
      const states = (yield* outbox.read).outgoing.map((row) => row.state).sort();
      expect(states).toEqual(["stopped", "stopping"]);
      peer = { ...peer, connected: true };
      yield* outbox.tick;
      expect(submits).toBe(1);
      expect(stops).toBe(1);
      expect((yield* outbox.read).outgoing.map((row) => row.state)).toEqual(["stopped", "stopped"]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
