import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  BotError,
  BotId,
  ChatAttachmentId,
  CommandId,
  RunId,
  ThreadId,
  type BotProfile,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import profileMigration from "../persistence/Migrations/132_BotProfiles.ts";
import migration from "../persistence/Migrations/133_BotRooms.ts";
import { remoteOutboxMigration } from "../persistence/Migrations/BotRemoteOutboxSchema.ts";
import { remoteRoomMigration } from "../persistence/Migrations/BotRemoteRoomSchema.ts";
import { finishRemoteRoom, reserveRemoteRoom } from "./BotRemoteRoom.ts";
import { makeBotRooms as makeRooms } from "./BotRooms.ts";

const makeBotRooms = (deps: Omit<Parameters<typeof makeRooms>[0], "attachments">) =>
  makeRooms({
    ...deps,
    attachments: {
      reserve: ({ attachments }) =>
        attachments.length === 0
          ? Effect.succeed([])
          : Effect.fail(new BotError({ reason: "invalid", detail: "Not a pending attachment." })),
      copyForDelivery: ({ attachments }) => Effect.succeed([...attachments]),
    },
  });

it.effect("relays one remote result and invalidates stopped or replaced member generations", () =>
  Effect.gen(function* () {
    yield* profileMigration;
    yield* migration;
    yield* remoteOutboxMigration;
    yield* remoteRoomMigration;
    const sql = yield* SqlClient.SqlClient;
    const id = BotId.make("source");
    const bot = { id, handle: "source", displayName: "Source", paused: false } as BotProfile;
    yield* sql`INSERT INTO bot_profiles (id, command_id, handle, display_name, avatar, purpose, model_selection_json, runtime_mode, created_at) VALUES (${id}, 'bot', 'source', 'Source', '', '', '{}', 'default', 'now')`;
    let sends = 0;
    const rooms = yield* makeBotRooms({
      requireEnabled: Effect.void,
      getBot: () => Effect.succeed(bot),
      prepare: (_bot, _room, thread) => Effect.succeed(thread),
      send: () =>
        Effect.sync(() => {
          sends++;
          return RunId.make("unexpected");
        }),
      findRun: () => Effect.succeed(null),
      cancel: () => Effect.void,
      hasReceipt: () => Effect.succeed(false),
      admit: (effect) => effect,
    });
    const group = yield* rooms.saveGroup({
      commandId: CommandId.make("remote-group"),
      name: "Group",
      botIds: [id],
      defaultReply: { mode: "everyone" },
      maxRounds: 2,
      maxReplies: 2,
    });
    const room = yield* rooms.createRoom({
      commandId: CommandId.make("remote-room"),
      groupId: group.id,
      name: "Room",
    });
    const insert = (request: string, attempted: number) =>
      sql`INSERT INTO bot_remote_outbox (command_id, request_id, digest, peer_id, authority, source_bot_id, source_label, publication_id, target_bot_id, target_label, operation, text, acceptance, queue_if_offline, attempted, created_at, state) VALUES (${request}, ${request}, 'digest', 'peer', 'authority', ${id}, 'Source', 'publication', 'source', 'Remote', 'consult', '@source question', NULL, 1, ${attempted}, 'now', 'queued')`;
    yield* insert("success", 1);
    yield* reserveRemoteRoom(sql, "success", room.id);
    yield* reserveRemoteRoom(sql, "success", room.id);
    yield* sql`UPDATE bot_remote_outbox SET state = 'completed', reply = '@source reply' WHERE request_id = 'success'`;
    yield* finishRemoteRoom(sql, "success");
    yield* finishRemoteRoom(sql, "success");
    let detail = yield* rooms.room({ roomId: room.id });
    expect(detail.posts.map((post) => post.text)).toEqual(["@source question", "@source reply"]);
    expect(detail.posts[1]?.author).toEqual({
      kind: "remote",
      name: "Remote",
      botId: id,
      peerId: "peer",
      publicationId: "publication",
      requestId: "success",
    });
    expect(sends).toBe(0);

    yield* insert("removed", 1);
    yield* reserveRemoteRoom(sql, "removed", room.id);
    yield* rooms.saveGroup({
      commandId: CommandId.make("remote-remove"),
      groupId: group.id,
      name: "Group",
      botIds: [],
      defaultReply: { mode: "mention-only" },
      maxRounds: 2,
      maxReplies: 2,
    });
    expect(
      (yield* sql<{
        state: string;
      }>`SELECT state FROM bot_remote_outbox WHERE request_id = 'removed'`)[0]?.state,
    ).toBe("stopping");
    yield* rooms.saveGroup({
      commandId: CommandId.make("remote-readd"),
      groupId: group.id,
      name: "Group",
      botIds: [id],
      defaultReply: { mode: "everyone" },
      maxRounds: 2,
      maxReplies: 2,
    });
    yield* insert("stopped", 0);
    yield* reserveRemoteRoom(sql, "stopped", room.id);
    yield* sql`UPDATE bot_remote_outbox SET state = 'completed', reply = 'late' WHERE request_id = 'removed'`;
    yield* finishRemoteRoom(sql, "removed");
    expect((yield* rooms.room({ roomId: room.id })).posts).toHaveLength(4);
    yield* insert("ended", 1);
    yield* reserveRemoteRoom(sql, "ended", room.id);
    const endedRoot = (yield* rooms.room({ roomId: room.id })).posts.at(-1)!.rootId;
    yield* rooms.resolveRoot({ roomId: room.id, rootId: endedRoot, action: "end" });
    expect(
      (yield* sql<{
        state: string;
      }>`SELECT state FROM bot_remote_outbox WHERE request_id = 'ended'`)[0]?.state,
    ).toBe("stopping");
    yield* rooms.stop({ roomId: room.id });
    expect(
      (yield* sql<{
        state: string;
      }>`SELECT state FROM bot_remote_outbox WHERE request_id = 'stopped'`)[0]?.state,
    ).toBe("stopped");
    yield* sql`UPDATE bot_remote_outbox SET state = 'completed', reply = 'late' WHERE request_id IN ('ended', 'stopped')`;
    yield* finishRemoteRoom(sql, "ended");
    yield* finishRemoteRoom(sql, "stopped");
    detail = yield* rooms.room({ roomId: room.id });
    expect(detail.posts.map((post) => post.text)).toEqual([
      "@source question",
      "@source reply",
      "@source question",
      "@source question",
      "@source question",
    ]);
    expect(sends).toBe(0);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("persists room delivery across retries and suppresses late replies after stop", () =>
  Effect.gen(function* () {
    yield* migration;
    const id = BotId.make("helper");
    const bot = { id, handle: "helper", displayName: "Helper", paused: false } as BotProfile;
    const runs = new Map<
      string,
      { runId: RunId; state: "pending" | "completed"; reply: string | null }
    >();
    let sends = 0;
    let cancels = 0;
    let sentThread:
      | Parameters<NonNullable<Parameters<typeof makeBotRooms>[0]["send"]>>[0]["threadId"]
      | undefined;
    const make = makeBotRooms({
      requireEnabled: Effect.void,
      getBot: () => Effect.succeed(bot),
      prepare: (_bot, _room, threadId) => Effect.succeed(threadId),
      send: ({ messageId, threadId }) =>
        Effect.sync(() => {
          sentThread = threadId;
          sends++;
          const runId = RunId.make("run");
          runs.set(messageId, { runId, state: "pending", reply: null });
          return runId;
        }),
      findRun: (_thread, messageId) => Effect.succeed(runs.get(messageId) ?? null),
      cancel: () =>
        Effect.sync(() => {
          cancels++;
        }),
      hasReceipt: () => Effect.succeed(false),
      admit: (effect) => effect,
    });
    const rooms = yield* make;
    const group = yield* rooms.saveGroup({
      commandId: CommandId.make("group"),
      name: "Group",
      botIds: [id],
      defaultReply: { mode: "everyone" },
      maxRounds: 3,
      maxReplies: 10,
    });
    const room = yield* rooms.createRoom({
      commandId: CommandId.make("room"),
      groupId: group.id,
      name: "Room",
    });
    const input = {
      roomId: room.id,
      commandId: CommandId.make("post"),
      text: "Hello",
      attachments: [],
    };
    const forbidden = yield* Effect.result(
      rooms.post({
        ...input,
        attachments: [
          {
            type: "file",
            id: ChatAttachmentId.make("other-thread-00000000-0000-0000-0000-000000000000-txt"),
            name: "private.txt",
            mimeType: "text/plain",
            sizeBytes: 1,
          },
        ],
      }),
    );
    expect(forbidden._tag).toBe("Failure");
    expect((yield* rooms.room({ roomId: room.id })).posts).toHaveLength(0);
    expect(sends).toBe(0);
    const post = yield* rooms.post(input);
    const nativeThread = (yield* rooms.room({ roomId: room.id })).posts[0];
    expect(nativeThread?.author.kind).toBe("owner");
    expect((yield* rooms.post(input)).id).toBe(post.id);
    const restarted = yield* make;
    yield* restarted.reconcile();
    expect(sends).toBe(1);
    expect(yield* restarted.sourceForRun(sentThread!, RunId.make("run"))).toEqual({
      botId: id,
      roomId: room.id,
      rootId: post.id,
    });
    yield* restarted.publishResult({
      roomId: room.id,
      rootId: post.id,
      botId: id,
      threadId: sentThread!,
      commandId: CommandId.make("worker-result"),
      text: "worker result",
    });
    yield* restarted.publishResult({
      roomId: room.id,
      rootId: post.id,
      botId: id,
      threadId: sentThread!,
      commandId: CommandId.make("worker-result"),
      text: "worker result",
    });
    expect((yield* restarted.room({ roomId: room.id })).posts).toHaveLength(2);
    yield* restarted.stop({ roomId: room.id });
    expect(cancels).toBe(1);
    expect(yield* restarted.sourceForRun(sentThread!, RunId.make("run"))).toBeNull();
    expect(
      (yield* Effect.result(
        restarted.publishResult({
          roomId: room.id,
          rootId: post.id,
          botId: id,
          threadId: sentThread!,
          commandId: CommandId.make("late-result"),
          text: "late",
        }),
      ))._tag,
    ).toBe("Failure");
    for (const [message, run] of runs)
      runs.set(message, { ...run, state: "completed", reply: "late" });
    yield* restarted.reconcile();
    expect((yield* restarted.room({ roomId: room.id })).posts).toHaveLength(2);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("pages room history in both directions and focuses one root", () =>
  Effect.gen(function* () {
    yield* migration;
    const service = yield* makeBotRooms({
      requireEnabled: Effect.void,
      getBot: () => Effect.die("no members"),
      prepare: (_bot, _room, thread) => Effect.succeed(thread),
      send: () => Effect.die("no deliveries"),
      findRun: () => Effect.succeed(null),
      cancel: () => Effect.void,
      hasReceipt: () => Effect.succeed(false),
      admit: (effect) => effect,
    });
    const group = yield* service.saveGroup({
      commandId: CommandId.make("pages-group"),
      name: "Group",
      botIds: [],
      defaultReply: { mode: "mention-only" },
      maxRounds: 3,
      maxReplies: 10,
    });
    const room = yield* service.createRoom({
      commandId: CommandId.make("pages-room"),
      groupId: group.id,
      name: "Room",
    });
    const posts = yield* Effect.forEach(
      Array.from({ length: 105 }, (_, i) => i),
      (i) =>
        service.post({
          roomId: room.id,
          commandId: CommandId.make(`page-${i}`),
          text: `post ${i}`,
          attachments: [],
        }),
    );
    const latest = yield* service.room({ roomId: room.id });
    expect(latest.posts.map((post) => post.id)).toEqual(posts.slice(55).map((post) => post.id));
    expect(latest.roots).toHaveLength(50);
    const older = yield* service.room({ roomId: room.id, before: latest.nextCursor! });
    expect(older.posts.map((post) => post.id)).toEqual(posts.slice(5, 55).map((post) => post.id));
    const first = yield* service.room({ roomId: room.id, before: older.nextCursor! });
    expect(first.posts.map((post) => post.id)).toEqual(posts.slice(0, 5).map((post) => post.id));
    expect(first.nextCursor).toBeNull();
    const forward = yield* service.room({ roomId: room.id, after: posts[0]!.id });
    expect(forward.posts.map((post) => post.id)).toEqual(posts.slice(1, 51).map((post) => post.id));
    const last = yield* service.room({ roomId: room.id, after: forward.nextCursor! });
    expect(last.posts.map((post) => post.id)).toEqual(posts.slice(51, 101).map((post) => post.id));
    const focused = yield* service.room({ roomId: room.id, rootId: posts[0]!.id });
    expect(focused.posts.map((post) => post.id)).toEqual([posts[0]!.id]);
    expect(
      (yield* Effect.result(
        service.room({ roomId: room.id, rootId: posts[0]!.id, after: posts[1]!.id }),
      ))._tag,
    ).toBe("Failure");
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("queues an owner answer once for the exact live member generation", () =>
  Effect.gen(function* () {
    yield* migration;
    const id = BotId.make("answer-bot");
    const bot = { id, handle: "answer", displayName: "Answer", paused: false } as BotProfile;
    const sends: Array<{ threadId: ThreadId; messageId: string; createdBy: string; text: string }> =
      [];
    const service = yield* makeBotRooms({
      requireEnabled: Effect.void,
      getBot: () => Effect.succeed(bot),
      prepare: (_bot, _room, thread) => Effect.succeed(thread),
      send: (input) =>
        Effect.sync(() => {
          sends.push(input);
          return RunId.make(input.messageId);
        }),
      findRun: (_thread, message) =>
        Effect.succeed(
          sends.some((s) => s.messageId === message)
            ? { runId: RunId.make(message), state: "pending" as const, reply: null }
            : null,
        ),
      cancel: () => Effect.void,
      hasReceipt: () => Effect.succeed(false),
      admit: (effect) => effect,
    });
    const group = yield* service.saveGroup({
      commandId: CommandId.make("answer-group"),
      name: "Group",
      botIds: [id],
      defaultReply: { mode: "everyone" },
      maxRounds: 3,
      maxReplies: 10,
    });
    const room = yield* service.createRoom({
      commandId: CommandId.make("answer-room"),
      groupId: group.id,
      name: "Room",
    });
    const root = yield* service.post({
      roomId: room.id,
      commandId: CommandId.make("answer-root"),
      text: "question",
      attachments: [],
    });
    const origin = sends[0]!;
    const answer = {
      roomId: room.id,
      rootId: root.id,
      botId: id,
      threadId: origin.threadId,
      runId: RunId.make(origin.messageId),
      commandId: CommandId.make("answer-once"),
      text: "choose A",
    };
    yield* service.enqueueOwnerAnswerLocked(answer);
    yield* service.enqueueOwnerAnswerLocked(answer);
    expect(sends).toHaveLength(1);
    yield* service.reconcile(origin.threadId);
    expect(sends).toHaveLength(2);
    expect(sends[1]?.createdBy).toBe("system");
    expect(sends[1]?.text).toContain("System (owner answer)");
    yield* service.saveGroup({
      commandId: CommandId.make("remove-answer-bot"),
      groupId: group.id,
      name: "Group",
      botIds: [],
      defaultReply: { mode: "mention-only" },
      maxRounds: 3,
      maxReplies: 10,
    });
    yield* service.saveGroup({
      commandId: CommandId.make("restore-answer-bot"),
      groupId: group.id,
      name: "Group",
      botIds: [id],
      defaultReply: { mode: "everyone" },
      maxRounds: 3,
      maxReplies: 10,
    });
    expect(
      (yield* Effect.result(
        service.enqueueOwnerAnswerLocked({ ...answer, commandId: CommandId.make("late-answer") }),
      ))._tag,
    ).toBe("Failure");
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("reports unavailable mentions without delivering stale requests after resume", () =>
  Effect.gen(function* () {
    yield* migration;
    const alice = BotId.make("alice");
    const bob = BotId.make("bob");
    let paused = true;
    const bots = new Map([
      [alice, { id: alice, handle: "alice", displayName: "Alice", paused: false } as BotProfile],
      [bob, { id: bob, handle: "bob", displayName: "Bob", paused: false } as BotProfile],
    ]);
    const sent: string[] = [];
    const service = yield* makeBotRooms({
      requireEnabled: Effect.void,
      getBot: (id) => Effect.succeed({ ...bots.get(id)!, paused: id === bob && paused }),
      prepare: (bot, _room, thread) =>
        Effect.sync(() => {
          sent.push(bot.id);
          return thread;
        }),
      send: ({ messageId }) => Effect.succeed(RunId.make(messageId)),
      findRun: () => Effect.succeed(null),
      cancel: () => Effect.void,
      hasReceipt: () => Effect.succeed(false),
      admit: (effect) => effect,
    });
    const group = yield* service.saveGroup({
      commandId: CommandId.make("paused-group"),
      name: "Group",
      botIds: [alice, bob],
      defaultReply: { mode: "everyone" },
      maxRounds: 3,
      maxReplies: 10,
    });
    const room = yield* service.createRoom({
      commandId: CommandId.make("paused-room"),
      groupId: group.id,
      name: "Room",
    });
    const post = yield* service.post({
      roomId: room.id,
      commandId: CommandId.make("paused-post"),
      text: "@bob @alice",
      attachments: [],
    });
    expect(post.unresolvedMentions).toEqual(["@bob"]);
    expect(sent).toEqual([alice]);
    paused = false;
    yield* service.reconcile();
    expect(sent).toEqual([alice]);
    expect((yield* service.room({ roomId: room.id })).posts[0]?.unresolvedMentions).toEqual([
      "@bob",
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "recovers exact room run provenance during native send before the receipt is persisted",
  () =>
    Effect.gen(function* () {
      yield* migration;
      const id = BotId.make("helper");
      const bot = { id, handle: "helper", displayName: "Helper", paused: false } as BotProfile;
      const accepted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const lookupStarted = yield* Deferred.make<void>();
      const releaseLookup = yield* Deferred.make<void>();
      let blockLookup = false;
      let native: { thread: ThreadId; message: string; run: RunId } | undefined;
      let sends = 0;
      const make = makeBotRooms({
        requireEnabled: Effect.void,
        getBot: () => Effect.succeed(bot),
        prepare: (_bot, _room, thread) => Effect.succeed(thread),
        send: ({ threadId, messageId }) =>
          Effect.gen(function* () {
            sends++;
            native = { thread: threadId, message: messageId, run: RunId.make("accepted-run") };
            yield* Deferred.succeed(accepted, undefined);
            yield* Deferred.await(release);
            return native.run;
          }),
        findRun: (thread, message) =>
          Effect.gen(function* () {
            if (blockLookup) {
              blockLookup = false;
              yield* Deferred.succeed(lookupStarted, undefined);
              yield* Deferred.await(releaseLookup);
            }
            return native && native.thread === thread && native.message === message
              ? { runId: native.run, state: "pending", reply: null }
              : null;
          }),
        cancel: () => Effect.void,
        hasReceipt: () => Effect.succeed(false),
        admit: (effect) => effect,
      });
      const service = yield* make;
      const group = yield* service.saveGroup({
        commandId: CommandId.make("race-group"),
        name: "Group",
        botIds: [id],
        defaultReply: { mode: "everyone" },
        maxRounds: 3,
        maxReplies: 10,
      });
      const room = yield* service.createRoom({
        commandId: CommandId.make("race-room"),
        groupId: group.id,
        name: "Room",
      });
      const posting = yield* Effect.forkChild(
        service.post({
          roomId: room.id,
          commandId: CommandId.make("race-post"),
          text: "hello",
          attachments: [],
        }),
      );
      yield* Deferred.await(accepted);
      const rootId = (yield* service.room({ roomId: room.id })).posts[0]!.id;
      const restarted = yield* make;
      expect(yield* restarted.sourceForRun(native!.thread, native!.run)).toEqual({
        botId: id,
        roomId: room.id,
        rootId,
      });
      expect(yield* restarted.sourceForRun(native!.thread, RunId.make("different-run"))).toBeNull();
      expect(
        yield* restarted.sourceForRun(ThreadId.make("different-thread"), native!.run),
      ).toBeNull();
      blockLookup = true;
      const lookup = yield* Effect.forkChild(restarted.sourceForRun(native!.thread, native!.run));
      yield* Deferred.await(lookupStarted);
      yield* restarted.stop({ roomId: room.id });
      yield* Deferred.succeed(releaseLookup, undefined);
      expect(yield* Fiber.join(lookup)).toBeNull();
      expect(yield* restarted.sourceForRun(native!.thread, native!.run)).toBeNull();
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(posting);
      expect(sends).toBe(1);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "recovers an accepted send after an unknown receipt and publishes only its final reply",
  () =>
    Effect.gen(function* () {
      yield* migration;
      const id = BotId.make("helper");
      const bot = { id, handle: "helper", displayName: "Helper", paused: false } as BotProfile;
      const runs = new Map<string, { runId: RunId; state: "completed"; reply: string }>();
      let sends = 0;
      const make = makeBotRooms({
        requireEnabled: Effect.void,
        getBot: () => Effect.succeed(bot),
        prepare: (_bot, _room, threadId) => Effect.succeed(threadId),
        send: ({ messageId }) =>
          Effect.gen(function* () {
            sends++;
            runs.set(messageId, { runId: RunId.make("run"), state: "completed", reply: "Done" });
            return yield* new BotError({ reason: "unavailable", detail: "Lost acknowledgement" });
          }),
        findRun: (_thread, messageId) => Effect.succeed(runs.get(messageId) ?? null),
        cancel: () => Effect.void,
        hasReceipt: () => Effect.succeed(true),
        admit: (effect) => effect,
      });
      const service = yield* make;
      const group = yield* service.saveGroup({
        commandId: CommandId.make("group-2"),
        name: "Group",
        botIds: [id],
        defaultReply: { mode: "everyone" },
        maxRounds: 3,
        maxReplies: 10,
      });
      const room = yield* service.createRoom({
        commandId: CommandId.make("room-2"),
        groupId: group.id,
        name: "Room",
      });
      // The native receipt appears only after its first send is attempted.
      const deps = yield* makeBotRooms({
        requireEnabled: Effect.void,
        getBot: () => Effect.succeed(bot),
        prepare: (_bot, _room, threadId) => Effect.succeed(threadId),
        send: ({ messageId }) =>
          Effect.gen(function* () {
            sends++;
            runs.set(messageId, { runId: RunId.make("run"), state: "completed", reply: "Done" });
            return yield* new BotError({ reason: "unavailable", detail: "Lost acknowledgement" });
          }),
        findRun: (_thread, messageId) => Effect.succeed(runs.get(messageId) ?? null),
        cancel: () => Effect.void,
        hasReceipt: () => Effect.succeed(false),
        admit: (effect) => effect,
      });
      const input = {
        roomId: room.id,
        commandId: CommandId.make("post-2"),
        text: "Hello",
        attachments: [],
      };
      yield* deps.post(input);
      const restarted = yield* make;
      yield* restarted.reconcile();
      yield* restarted.reconcile();
      const detail = yield* restarted.room({ roomId: room.id });
      expect(sends).toBe(1);
      expect(detail.posts.map((p) => p.text)).toEqual(["Hello", "Done"]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("leaves removed member replies behind and rejoins with a fresh thread", () =>
  Effect.gen(function* () {
    yield* migration;
    const id = BotId.make("helper");
    const bot = { id, handle: "helper", displayName: "Helper", paused: false } as BotProfile;
    const sent: Array<{ thread: string; message: string }> = [];
    let completed = false;
    const service = yield* makeBotRooms({
      requireEnabled: Effect.void,
      getBot: () => Effect.succeed(bot),
      prepare: (_bot, _room, thread) => Effect.succeed(thread),
      send: ({ threadId, messageId }) =>
        Effect.sync(() => {
          sent.push({ thread: threadId, message: messageId });
          return RunId.make(messageId);
        }),
      findRun: (_thread, message) =>
        Effect.succeed(
          sent.some((s) => s.message === message)
            ? {
                runId: RunId.make(message),
                state: completed ? "completed" : "pending",
                reply: completed ? "late" : null,
              }
            : null,
        ),
      cancel: () => Effect.void,
      hasReceipt: () => Effect.succeed(false),
      admit: (effect) => effect,
    });
    const group = yield* service.saveGroup({
      commandId: CommandId.make("g"),
      name: "Group",
      botIds: [id],
      defaultReply: { mode: "everyone" },
      maxRounds: 3,
      maxReplies: 10,
    });
    const room = yield* service.createRoom({
      commandId: CommandId.make("r"),
      groupId: group.id,
      name: "Room",
    });
    yield* service.post({
      roomId: room.id,
      commandId: CommandId.make("first"),
      text: "one",
      attachments: [],
    });
    yield* service.saveGroup({
      commandId: CommandId.make("remove"),
      groupId: group.id,
      name: "Group",
      botIds: [],
      defaultReply: { mode: "everyone" },
      maxRounds: 3,
      maxReplies: 10,
    });
    yield* service.saveGroup({
      commandId: CommandId.make("rejoin"),
      groupId: group.id,
      name: "Group",
      botIds: [id],
      defaultReply: { mode: "everyone" },
      maxRounds: 3,
      maxReplies: 10,
    });
    completed = true;
    yield* service.reconcile();
    expect((yield* service.room({ roomId: room.id })).posts).toHaveLength(1);
    completed = false;
    yield* service.post({
      roomId: room.id,
      commandId: CommandId.make("second"),
      text: "two",
      attachments: [],
    });
    expect(sent).toHaveLength(2);
    expect(sent[0]!.thread).not.toBe(sent[1]!.thread);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("delivers independently addressed roots even when a later post sends first", () =>
  Effect.gen(function* () {
    yield* migration;
    const id = BotId.make("helper");
    const bot = { id, handle: "helper", displayName: "Helper", paused: false } as BotProfile;
    const firstLookup = yield* Deferred.make<void>();
    const releaseFirst = yield* Deferred.make<void>();
    const sent: Array<{ message: string; text: string }> = [];
    let lookups = 0;
    const service = yield* makeBotRooms({
      requireEnabled: Effect.void,
      getBot: () => Effect.succeed(bot),
      prepare: (_bot, _room, thread) => Effect.succeed(thread),
      send: ({ messageId, text }) =>
        Effect.sync(() => {
          sent.push({ message: messageId, text });
          return RunId.make(messageId);
        }),
      findRun: (_thread, message) =>
        Effect.gen(function* () {
          if (++lookups === 1) {
            yield* Deferred.succeed(firstLookup, undefined);
            yield* Deferred.await(releaseFirst);
          }
          return sent.some((item) => item.message === message)
            ? { runId: RunId.make(message), state: "pending" as const, reply: null }
            : null;
        }),
      cancel: () => Effect.void,
      hasReceipt: () => Effect.succeed(false),
      admit: (effect) => effect,
    });
    const group = yield* service.saveGroup({
      commandId: CommandId.make("concurrent-group"),
      name: "Group",
      botIds: [id],
      defaultReply: { mode: "everyone" },
      maxRounds: 3,
      maxReplies: 10,
    });
    const room = yield* service.createRoom({
      commandId: CommandId.make("concurrent-room"),
      groupId: group.id,
      name: "Room",
    });
    const firstText = `Request A ${"x".repeat(21_000)} end A`;
    const first = yield* Effect.forkChild(
      service.post({
        roomId: room.id,
        commandId: CommandId.make("concurrent-a"),
        text: firstText,
        attachments: [],
      }),
    );
    yield* Deferred.await(firstLookup);
    yield* service.post({
      roomId: room.id,
      commandId: CommandId.make("concurrent-b"),
      text: "Request B",
      attachments: [],
    });
    yield* Deferred.succeed(releaseFirst, undefined);
    yield* Fiber.join(first);
    expect(sent).toHaveLength(2);
    expect(sent[0]!.text).toContain("Addressed post from Owner:\nRequest B\n");
    expect(sent[1]!.text).toContain(`Addressed post from Owner:\n${firstText}\n`);
    expect(sent[1]!.text).not.toContain("Request B");
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("pauses for a missing completed reply without replaying it on restart or continue", () =>
  Effect.gen(function* () {
    yield* migration;
    const id = BotId.make("helper");
    const bot = { id, handle: "helper", displayName: "Helper", paused: false } as BotProfile;
    const replies = new Map<string, string | null>();
    let sends = 0;
    const make = makeBotRooms({
      requireEnabled: Effect.void,
      getBot: () => Effect.succeed(bot),
      prepare: (_bot, _room, thread) => Effect.succeed(thread),
      send: ({ messageId, text }) =>
        Effect.sync(() => {
          sends++;
          replies.set(
            messageId,
            text.includes("Addressed post from Owner:\nsilent request\n") ? "  NO_REPLY  " : null,
          );
          return RunId.make(messageId);
        }),
      findRun: (_thread, message) =>
        Effect.succeed(
          replies.has(message)
            ? { runId: RunId.make(message), state: "completed", reply: replies.get(message)! }
            : null,
        ),
      cancel: () => Effect.void,
      hasReceipt: () => Effect.succeed(false),
      admit: (effect) => effect,
    });
    const service = yield* make;
    const group = yield* service.saveGroup({
      commandId: CommandId.make("null-group"),
      name: "Group",
      botIds: [id],
      defaultReply: { mode: "everyone" },
      maxRounds: 3,
      maxReplies: 10,
    });
    const room = yield* service.createRoom({
      commandId: CommandId.make("null-room"),
      groupId: group.id,
      name: "Room",
    });
    const missing = yield* service.post({
      roomId: room.id,
      commandId: CommandId.make("null-post"),
      text: "missing request",
      attachments: [],
    });
    const silent = yield* service.post({
      roomId: room.id,
      commandId: CommandId.make("silent-post"),
      text: "silent request",
      attachments: [],
    });
    const toEnd = yield* service.post({
      roomId: room.id,
      commandId: CommandId.make("end-post"),
      text: "end request",
      attachments: [],
    });
    const restarted = yield* make;
    yield* restarted.reconcile();
    let detail = yield* restarted.room({ roomId: room.id });
    expect(detail.roots.find((root) => root.id === missing.id)).toMatchObject({
      status: "paused",
      reason: expect.stringContaining("Check the member thread"),
    });
    expect(detail.roots.find((root) => root.id === silent.id)).toMatchObject({
      status: "active",
      reason: null,
    });
    expect(detail.posts.map((post) => post.text)).toEqual([
      "missing request",
      "silent request",
      "end request",
    ]);
    expect(detail.roots.find((root) => root.id === toEnd.id)?.status).toBe("paused");
    yield* restarted.resolveRoot({ roomId: room.id, rootId: toEnd.id, action: "end" });
    expect(
      (yield* restarted.room({ roomId: room.id })).roots.find((root) => root.id === toEnd.id)
        ?.status,
    ).toBe("ended");
    yield* restarted.resolveRoot({ roomId: room.id, rootId: missing.id, action: "continue" });
    yield* restarted.reconcile();
    detail = yield* restarted.room({ roomId: room.id });
    expect(detail.roots.find((root) => root.id === missing.id)?.status).toBe("active");
    expect(sends).toBe(3);
    yield* restarted.resolveRoot({ roomId: room.id, rootId: missing.id, action: "end" });
    expect(
      (yield* restarted.room({ roomId: room.id })).roots.find((root) => root.id === missing.id)
        ?.status,
    ).toBe("ended");
    expect(sends).toBe(3);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
