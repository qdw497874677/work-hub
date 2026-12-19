import { expect, it } from "@effect/vitest";
import {
  BotError,
  BotId,
  BOT_REMOTE_CHUNK_BYTES,
  CommandId,
  ChatAttachmentId,
  type BotRemotePacket,
  type BotRemotePeer,
  type BotRemoteResponse,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { outboxFilesMigration } from "../persistence/Migrations/156_BotRemoteFiles.ts";
import { remoteOriginMigration } from "../persistence/Migrations/157_BotRemoteLinks.ts";
import { remoteOutboxMigration } from "../persistence/Migrations/BotRemoteOutboxSchema.ts";
import type { BotCarrier } from "../personalCluster/botCarrier.ts";
import type { BotProfiles } from "./BotProfiles.ts";
import { makeRemoteOutbox } from "./BotRemoteOutbox.ts";

const prepareOutbox = Effect.gen(function* () {
  yield* remoteOutboxMigration;
  yield* outboxFilesMigration;
  yield* remoteOriginMigration;
});

it.effect("reconciles a lost final chunk acknowledgement after staged bytes expire", () =>
  Effect.gen(function* () {
    yield* prepareOutbox;
    const sql = yield* SqlClient.SqlClient;
    const bytes = Buffer.alloc(7000, 65);
    const file = {
      name: "note.txt",
      mimeType: "text/plain",
      sizeBytes: bytes.length,
      sha256: "30d27cdcb6c3872e9a5e7f564dbd24e722c5bdd01c3bd278a1f9b3528363ff47",
    };
    const attachment = {
      type: "file" as const,
      id: ChatAttachmentId.make("upload"),
      name: file.name,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
    };
    let connected = true;
    let offset = 0;
    let launched = false;
    const packets: string[] = [];
    const carrier: BotCarrier = {
      peers: () => [{ peerId: "device", authority: "pin", connected }],
      register: () => Effect.void,
      call: (_peer, packet) => {
        packets.push(packet.type);
        if (packet.type === "directory")
          return Effect.succeed({
            type: "directory",
            entries: [{ publicationId: "pub", botId: BotId.make("target"), label: "Target" }],
            cursor: null,
          });
        if (packet.type === "chunk") {
          offset += Buffer.from(packet.data, "base64").length;
          if (offset === bytes.length) {
            launched = true;
            connected = false;
            return Effect.fail(
              new BotError({ reason: "unavailable", detail: "lost final acknowledgement" }),
            );
          }
        }
        return Effect.succeed({
          type: "receipt",
          requestId: packet.requestId,
          digest: packet.digest,
          state: launched ? "running" : "transferring",
          nextOffset: offset,
          reply: null,
          threadId: null,
        });
      },
    };
    const profiles = {
      withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
      requireActive: () => Effect.succeed({ id: BotId.make("source"), displayName: "Source" }),
    } as unknown as Pick<BotProfiles["Service"], "withAdmission" | "requireActive">;
    const deps = {
      carrier,
      profiles,
      notify: Effect.void,
      files: {
        stage: () => Effect.succeed({ file, base64: bytes.toString("base64") }),
        materialize: () => Effect.succeed(attachment),
        discard: () => Effect.void,
      },
    };
    let outbox = yield* makeRemoteOutbox(deps);
    yield* outbox.act({ type: "refresh", peerId: "device", authority: "pin" });
    yield* outbox.act({
      type: "send-file",
      commandId: CommandId.make("final-ack"),
      peerId: "device",
      authority: "pin",
      sourceBotId: BotId.make("source"),
      publicationId: "pub",
      operation: "consult",
      text: "question",
      acceptance: null,
      queueIfOffline: false,
      attachment,
    });
    yield* outbox.tick;
    yield* outbox.tick;
    expect(launched).toBe(true);
    yield* sql`UPDATE bot_remote_outbox SET file_deadline = 0`;
    outbox = yield* makeRemoteOutbox(deps);
    yield* outbox.tick;
    const [expired] = yield* sql<{
      state: string;
      file_base64: string | null;
      file_deadline: number | null;
    }>`SELECT state, file_base64, file_deadline FROM bot_remote_outbox`;
    expect(expired).toEqual({ state: "transferring", file_base64: null, file_deadline: null });
    connected = true;
    yield* outbox.tick;
    expect((yield* outbox.read).outgoing[0]?.state).toBe("running");
    expect(packets.filter((type) => type === "submit")).toHaveLength(1);
    expect(packets.filter((type) => type === "chunk")).toHaveLength(3);
    expect(packets.filter((type) => type === "stop")).toHaveLength(0);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("expires offline staged files and revokes only an explicitly replaced pin", () =>
  Effect.gen(function* () {
    yield* prepareOutbox;
    const sql = yield* SqlClient.SqlClient;
    for (const [id, attempted, deadline] of [
      ["expired", 1, 0],
      ["offline", 0, 9999999999999],
      ["replaced", 1, 9999999999999],
    ] as const) {
      yield* sql`INSERT INTO bot_remote_outbox (command_id, request_id, digest, peer_id, authority, source_bot_id, source_label, publication_id, target_bot_id, target_label, operation, text, acceptance, queue_if_offline, attempted, created_at, state, file_json, file_base64, upload_id, file_deadline) VALUES (${id}, ${id}, 'digest', ${id}, 'pin', 'source', 'Source', 'pub', 'target', 'Target', 'consult', 'question', NULL, 1, ${attempted}, '2026-01-01T00:00:00.000Z', ${attempted ? "pending" : "queued"}, '{}', 'YQ==', 'upload', ${deadline})`;
    }
    let peers: BotRemotePeer[] = [];
    const calls: string[] = [];
    const carrier: BotCarrier = {
      peers: () => peers,
      register: () => Effect.void,
      call: (_peer, packet) => {
        calls.push(packet.type);
        return Effect.fail(new BotError({ reason: "unavailable", detail: "offline" }));
      },
    };
    const profiles = {
      withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
      requireActive: () => Effect.succeed({ id: BotId.make("source"), displayName: "Source" }),
    } as unknown as Pick<BotProfiles["Service"], "withAdmission" | "requireActive">;
    let outbox = yield* makeRemoteOutbox({ carrier, profiles, notify: Effect.void });
    yield* outbox.tick;
    const get = () =>
      sql<{
        request_id: string;
        state: string;
        file_base64: string | null;
      }>`SELECT request_id, state, file_base64 FROM bot_remote_outbox ORDER BY request_id`;
    let rows = yield* get();
    expect(rows).toEqual([
      { request_id: "expired", state: "pending", file_base64: null },
      { request_id: "offline", state: "queued", file_base64: "YQ==" },
      { request_id: "replaced", state: "pending", file_base64: "YQ==" },
    ]);
    peers = [
      { peerId: "offline", authority: "pin", connected: false },
      { peerId: "replaced", authority: "new-pin", connected: false },
      { peerId: "expired", authority: "pin", connected: true },
    ];
    outbox = yield* makeRemoteOutbox({ carrier, profiles, notify: Effect.void });
    yield* outbox.tick;
    rows = yield* get();
    expect(rows[1]?.state).toBe("queued");
    expect(rows[1]?.file_base64).toBe("YQ==");
    expect(rows[2]?.state).toBe("revoked");
    expect(rows[2]?.file_base64).toBeNull();
    expect(calls).toEqual(["status"]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("rechecks late stop, pin and source before each file chunk", () =>
  Effect.gen(function* () {
    yield* prepareOutbox;
    const sql = yield* SqlClient.SqlClient;
    const bytes = Buffer.alloc(7000, 65);
    const file = {
      name: "note.txt",
      mimeType: "text/plain",
      sizeBytes: bytes.length,
      sha256: "30d27cdcb6c3872e9a5e7f564dbd24e722c5bdd01c3bd278a1f9b3528363ff47",
    };
    const attachment = {
      type: "file" as const,
      id: ChatAttachmentId.make("upload"),
      name: file.name,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
    };
    let mode: "stop" | "pin" | "pause" | "expire" = "stop";
    let pin = "pin";
    let active = true;
    let chunks = 0;
    let stop: (ref: { requestId: string; digest: string }) => Effect.Effect<void, BotError> = () =>
      Effect.void;
    const carrier: BotCarrier = {
      peers: () => [{ peerId: "device", authority: pin, connected: true }],
      register: () => Effect.void,
      call: (_peer, packet) => {
        if (packet.type === "directory")
          return Effect.succeed({
            type: "directory",
            entries: [{ publicationId: "pub", botId: BotId.make("target"), label: "Target" }],
            cursor: null,
          });
        if (packet.type === "chunk")
          return Effect.gen(function* () {
            chunks++;
            if (mode === "stop") yield* stop(packet);
            if (mode === "pin") pin = "other";
            if (mode === "pause") active = false;
            if (mode === "expire") {
              yield* sql`UPDATE bot_remote_outbox SET file_deadline = 0 WHERE request_id = ${packet.requestId}`.pipe(
                Effect.orDie,
              );
            }
            return {
              type: "receipt" as const,
              requestId: packet.requestId,
              digest: packet.digest,
              state: "transferring" as const,
              nextOffset: packet.offset + BOT_REMOTE_CHUNK_BYTES,
              reply: null,
              threadId: null,
            };
          });
        return Effect.succeed({
          type: "receipt",
          requestId: packet.requestId,
          digest: packet.digest,
          state: packet.type === "submit" ? "pending" : "transferring",
          nextOffset: 0,
          reply: null,
          threadId: null,
        });
      },
    };
    const profiles = {
      withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
      requireActive: () =>
        active
          ? Effect.succeed({ id: BotId.make("source"), displayName: "Source" })
          : Effect.fail(new BotError({ reason: "conflict", detail: "paused" })),
    } as unknown as Pick<BotProfiles["Service"], "withAdmission" | "requireActive">;
    const outbox = yield* makeRemoteOutbox({
      carrier,
      profiles,
      notify: Effect.void,
      files: {
        stage: () => Effect.succeed({ file, base64: bytes.toString("base64") }),
        materialize: () => Effect.succeed(attachment),
        discard: () => Effect.void,
      },
    });
    stop = (ref) => outbox.act({ type: "stop", ...ref });
    yield* outbox.act({ type: "refresh", peerId: "device", authority: "pin" });
    for (const scenario of ["stop", "pin", "pause", "expire"] as const) {
      mode = scenario;
      pin = "pin";
      active = true;
      yield* outbox.act({
        type: "send-file",
        commandId: CommandId.make(scenario),
        peerId: "device",
        authority: "pin",
        sourceBotId: BotId.make("source"),
        publicationId: "pub",
        operation: "consult",
        text: "question",
        acceptance: null,
        queueIfOffline: false,
        attachment,
      });
      yield* outbox.tick;
      const before = chunks;
      yield* outbox.tick;
      expect(chunks - before).toBe(1);
      yield* sql`UPDATE bot_remote_outbox SET state = 'stopped' WHERE state IN ('stopping', 'transferring')`;
    }
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("stages once and resumes approved transfers after lost chunk acknowledgements", () =>
  Effect.gen(function* () {
    yield* prepareOutbox;
    const bytes = Buffer.alloc(7000, 65);
    const file = {
      name: "note.txt",
      mimeType: "text/plain",
      sizeBytes: bytes.length,
      sha256: "30d27cdcb6c3872e9a5e7f564dbd24e722c5bdd01c3bd278a1f9b3528363ff47",
    };
    const attachment = {
      type: "file" as const,
      id: ChatAttachmentId.make("upload"),
      name: file.name,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
    };
    let stages = 0;
    let approved = false;
    let offset = 0;
    let loseAck = true;
    let connected = true;
    let sourceActive = true;
    const sent: BotRemotePacket[] = [];
    const carrier: BotCarrier = {
      peers: () => [{ peerId: "device", authority: "pin", connected }],
      register: () => Effect.void,
      call: (_peer, packet) => {
        sent.push(packet);
        if (packet.type === "directory")
          return Effect.succeed({
            type: "directory",
            entries: [{ publicationId: "pub", botId: BotId.make("target"), label: "Target" }],
            cursor: null,
          });
        if (packet.type === "chunk") {
          expect(packet.offset).toBe(offset);
          offset += Buffer.from(packet.data, "base64").length;
          if (loseAck) {
            loseAck = false;
            return Effect.fail(new BotError({ reason: "unavailable", detail: "lost ack" }));
          }
        }
        return Effect.succeed({
          type: "receipt",
          requestId: packet.requestId,
          digest: packet.digest,
          state: offset === bytes.length ? "running" : approved ? "transferring" : "pending",
          ...(approved && offset < bytes.length ? { nextOffset: offset } : {}),
          reply: null,
          threadId: null,
        });
      },
    };
    const profiles = {
      withAdmission: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
      requireActive: () =>
        sourceActive
          ? Effect.succeed({ id: BotId.make("source"), displayName: "Source" })
          : Effect.fail(new BotError({ reason: "conflict", detail: "paused" })),
    } as unknown as Pick<BotProfiles["Service"], "withAdmission" | "requireActive">;
    const files = {
      stage: () => {
        stages++;
        return Effect.succeed({ file, base64: bytes.toString("base64") });
      },
      materialize: () => Effect.succeed(attachment),
      discard: () => Effect.void,
    };
    const deps = { carrier, profiles, files, notify: Effect.void };
    let outbox = yield* makeRemoteOutbox(deps);
    yield* outbox.act({ type: "refresh", peerId: "device", authority: "pin" });
    const action = {
      type: "send-file" as const,
      commandId: CommandId.make("command"),
      peerId: "device",
      authority: "pin",
      sourceBotId: BotId.make("source"),
      publicationId: "pub",
      operation: "consult" as const,
      text: "question",
      acceptance: null,
      queueIfOffline: false,
      attachment,
    };
    expect((yield* outbox.act({ ...action, type: "send" }).pipe(Effect.result))._tag).toBe(
      "Failure",
    );
    const { attachment: _attachment, ...withoutAttachment } = action;
    expect((yield* outbox.act(withoutAttachment).pipe(Effect.result))._tag).toBe("Failure");
    yield* outbox.act(action);
    yield* outbox.act(action);
    yield* outbox.act({
      ...action,
      attachment: { ...attachment, mimeType: "application/octet-stream" },
    });
    expect(
      (yield* outbox
        .act({ ...action, attachment: { ...attachment, sizeBytes: attachment.sizeBytes + 1 } })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    expect(stages).toBe(1);
    yield* outbox.act({
      ...action,
      attachment: { ...attachment, id: ChatAttachmentId.make("refreshed") },
    });
    expect(stages).toBe(2);
    const mismatchFiles = {
      ...files,
      stage: () =>
        Effect.succeed({
          file: { ...file, sha256: "0".repeat(64) },
          base64: bytes.toString("base64"),
        }),
    };
    const mismatchBox = yield* makeRemoteOutbox({ ...deps, files: mismatchFiles });
    expect(
      (yield* mismatchBox
        .act({ ...action, attachment: { ...attachment, id: ChatAttachmentId.make("changed") } })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    yield* outbox.tick;
    yield* outbox.tick;
    expect(sent.filter((packet) => packet.type === "chunk")).toHaveLength(0);
    expect((yield* outbox.read).outgoing[0]?.file).toEqual(file);
    approved = true;
    sourceActive = false;
    yield* outbox.tick;
    expect(sent.filter((packet) => packet.type === "chunk")).toHaveLength(0);
    sourceActive = true;
    yield* outbox.tick;
    expect(offset).toBe(3072);
    connected = false;
    yield* outbox.tick;
    expect(offset).toBe(3072);
    connected = true;
    outbox = yield* makeRemoteOutbox(deps);
    yield* outbox.tick;
    expect(offset).toBe(bytes.length);
    expect(sent.filter((packet) => packet.type === "submit")).toHaveLength(1);
    expect((yield* outbox.read).outgoing[0]?.state).toBe("running");
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{
      file_base64: string | null;
    }>`SELECT file_base64 FROM bot_remote_outbox`;
    expect(row?.file_base64).toBeNull();
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("recovers revoked-running requests and keeps old active requests visible", () =>
  Effect.gen(function* () {
    yield* prepareOutbox;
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
    yield* prepareOutbox;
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
    yield* prepareOutbox;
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
      yield* prepareOutbox;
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
      yield* prepareOutbox;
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
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE bot_im_channels (bot_id TEXT, device_request TEXT, device_until INTEGER,
        enabled INTEGER, removed INTEGER, human INTEGER)`;
      yield* sql`INSERT INTO bot_im_channels VALUES ('source','offline',0,1,0,0)`;
      const confirmed = {
        ...send,
        commandId: CommandId.make("im-device:offline"),
        queueIfOffline: true,
      };
      expect((yield* Effect.result(outbox.act(confirmed)))._tag).toBe("Failure");
      expect((yield* outbox.read).outgoing).toHaveLength(1);
      yield* sql`UPDATE bot_im_channels SET device_until=9999999999999`;
      yield* outbox.act(confirmed);
      yield* sql`UPDATE bot_im_channels SET device_request=NULL`;
      yield* outbox.act(confirmed);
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
