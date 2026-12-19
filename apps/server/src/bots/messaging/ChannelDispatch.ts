// @effect-diagnostics nodeBuiltinImport:off -- Validate the physical channel project root before launch.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { BotId, CommandId, type BotError, type BotProfile } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { ServerConfig } from "../../config.ts";
import type { BotProfiles } from "../BotProfiles.ts";
import type { makeBotThreads } from "../BotThreads.ts";
import { type Reservation, type makeChannelInbox, unavailable } from "./ChannelInbox.ts";
import type { makeChannelSetup } from "./ChannelSetup.ts";
import { makeChannelMedia } from "./ChannelMedia.ts";

type Dispatch = Reservation & { bot_id: BotId };
const decodeMedia = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      kind: Schema.Literals(["file", "image"]),
      name: Schema.String,
      key: Schema.String,
    }),
  ),
);

async function privateRoot(stateDir: string, thread: string) {
  if (!/^bot-im:[a-f0-9-]{36}$/u.test(thread)) throw new Error("Invalid channel thread");
  const state = await NodeFSP.realpath(stateDir);
  let root = state;
  for (const part of ["bot-channels", thread.slice(7)]) {
    root = NodePath.join(root, part);
    await NodeFSP.mkdir(root, { recursive: true, mode: 0o700 });
    if ((await NodeFSP.realpath(root)) !== root) throw new Error("Unexpected channel directory");
  }
  return root;
}

export const makeChannelDispatch = Effect.fn("ChannelDispatch.make")(function* (
  profiles: Pick<BotProfiles["Service"], "requireActive" | "withAdmission">,
  native: Effect.Success<typeof makeBotThreads>,
  inbox: Effect.Success<typeof makeChannelInbox>,
  download?: Effect.Success<ReturnType<typeof makeChannelSetup>>["download"],
) {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig;
  const files = yield* makeChannelMedia;
  const open = Effect.fn("ChannelDispatch.open")(function* (row: Dispatch, bot: BotProfile) {
    const cwd = yield* Effect.tryPromise({
      try: () => privateRoot(config.stateDir, row.thread_id),
      catch: unavailable,
    });
    const channel = {
      ...bot,
      id: BotId.make(row.thread_id),
      runtimeMode: "approval-required" as const,
      displayName: `${bot.displayName} · IM`,
    };
    const projectId = yield* native.ensureHomeProject(channel, cwd);
    yield* native.openChat({
      bot: channel,
      projectId,
      threadId: row.thread_id,
      commandId: CommandId.make(`bot-im-open:${row.thread_id}`),
      title: channel.displayName,
    });
  });

  // Once reserved, recovery is read-only: even a lost native dispatch receipt cannot bill twice.
  const check = Effect.fn("ChannelDispatch.check")(function* (row: Dispatch) {
    if (!row.run_id) {
      const [receipt] = yield* sql<{
        status: string;
      }>`SELECT status FROM orchestration_command_receipts
        WHERE command_id = ${`bot-im-send:${row.id}`} AND aggregate_id = ${row.thread_id}
          AND aggregate_kind = 'thread' AND command_type = 'message.dispatch'`;
      if (receipt?.status !== "accepted") return yield* inbox.finish(row, "failed", null);
    }
    const found = yield* native.findRun(row.thread_id, row.message_id);
    if (!found) {
      if (row.expires_at <= (yield* Clock.currentTimeMillis))
        yield* inbox.finish(row, "failed", null);
      return;
    }
    if (row.run_id !== null && found.runId !== row.run_id) {
      yield* inbox.finish(row, "failed", null);
    } else if (found.state !== "pending") {
      yield* inbox.finish(row, found.state, found.reply);
    } else if (row.stopped || found.held || row.expires_at <= (yield* Clock.currentTimeMillis)) {
      // Recovery can hold an already-billed turn in the user queue. It must not be resumed.
      if (!row.stopped)
        yield* sql`UPDATE bot_im_inbox SET stopped = 1 WHERE id = ${row.id} AND state = 'running'`;
      yield* native.cancel({
        threadId: row.thread_id,
        runId: found.runId,
        commandId: CommandId.make(`bot-im-${found.held ? "held" : "stop"}:${row.id}`),
      });
    }
  }, Effect.mapError(unavailable));

  const eligible = Effect.fn("ChannelDispatch.eligible")(function* (row: Dispatch) {
    const now = yield* Clock.currentTimeMillis;
    const [current] =
      yield* sql`SELECT 1 FROM bot_im_inbox i JOIN bot_im_channels c ON c.id = i.channel_id
      WHERE i.id = ${row.id} AND c.enabled = 1 AND c.removed = 0 AND c.revision = i.revision
      AND ((i.route_id IS NULL AND c.thread_id=i.thread_id AND c.sender_id=i.sender_id AND c.chat_id=i.chat_id
        AND (i.media_json IS NULL OR c.media=1)) OR (i.media_json IS NULL AND EXISTS(
        SELECT 1 FROM bot_im_allowed r WHERE r.id=i.route_id AND r.channel_id=c.id AND r.thread_id=i.thread_id
          AND r.sender_id=i.sender_id AND r.chat_id=i.chat_id AND (r.expires_at=0 OR r.expires_at>${now}))))
      AND i.stopped = 0 AND i.state = 'running' AND i.expires_at > ${now}`;
    return !!current;
  });
  const launch = Effect.fn("ChannelDispatch.launch")(function* (row: Dispatch) {
    if (!(yield* eligible(row))) return yield* inbox.finish(row, "failed", null);
    const media = row.media_json ? yield* decodeMedia(row.media_json) : null;
    const bytes =
      media && download
        ? yield* download(row.channel_id, row.revision, row.chat_id, row.event_id, media)
        : null;
    if (media && !bytes) return yield* inbox.finish(row, "failed", null);
    yield* profiles.withAdmission(
      Effect.gen(function* () {
        const bot = yield* profiles.requireActive(row.bot_id);
        if (!(yield* eligible(row))) return yield* inbox.finish(row, "failed", null);
        yield* open(row, bot);
        const attachment =
          media && bytes ? yield* files.publish(row.thread_id, row.id, media, bytes) : null;
        if (!(yield* eligible(row))) {
          if (attachment) yield* files.discard(attachment);
          return yield* inbox.finish(row, "failed", null);
        }
        const run = yield* native
          .send({
            threadId: row.thread_id,
            messageId: row.message_id,
            commandId: CommandId.make(`bot-im-send:${row.id}`),
            text: row.text,
            attachments: attachment ? [attachment] : [],
            createdBy: "user",
          })
          .pipe(
            Effect.tapError(() =>
              Effect.gen(function* () {
                if (!attachment) return;
                const [receipt] =
                  yield* sql`SELECT 1 FROM orchestration_command_receipts WHERE command_id=${`bot-im-send:${row.id}`} AND status='rejected'`;
                if (receipt) yield* files.discard(attachment);
              }),
            ),
          );
        yield* sql`UPDATE bot_im_inbox SET run_id = ${run} WHERE id = ${row.id} AND run_id IS NULL`;
      }),
    );
  });

  const reconcile = Effect.fn("ChannelDispatch.reconcile")(
    function* () {
      const now = yield* Clock.currentTimeMillis;
      const runs =
        yield* sql<Dispatch>`SELECT i.*,c.bot_id FROM bot_im_inbox i JOIN bot_im_channels c
      ON c.id = i.channel_id WHERE i.state = 'running'`;
      for (const row of runs) yield* check(row).pipe(Effect.ignore);
      yield* sql`UPDATE bot_im_inbox SET state = 'expired', text = '' WHERE state = 'received' AND expires_at <= ${now}`;
      const [next] =
        yield* sql<Dispatch>`SELECT i.*,c.bot_id FROM bot_im_inbox i JOIN bot_im_channels c
      ON c.id = i.channel_id WHERE i.state = 'received' AND i.due_at <= ${now} AND i.revision = c.revision
      AND c.enabled = 1 AND c.removed = 0 AND NOT EXISTS
        (SELECT 1 FROM bot_im_inbox p WHERE p.channel_id = i.channel_id AND p.state = 'running')
      ORDER BY i.received_at,i.rowid LIMIT 1`;
      if (next) {
        const started = yield* sql`UPDATE bot_im_inbox SET state = 'running'
        WHERE id = ${next.id} AND state = 'received' AND stopped = 0 RETURNING id`;
        if (started.length) {
          const result = yield* Effect.result(launch(next));
          if (result._tag === "Failure") yield* check(next).pipe(Effect.ignore);
        }
        return 0;
      }
      const [waiting] = yield* sql<{
        due: number | null;
      }>`SELECT MIN(due_at) AS due FROM bot_im_inbox WHERE state = 'received'`;
      if (waiting?.due) return Math.max(250, Math.min(2000, waiting.due - now));
      return runs.length ? 2000 : null;
    },
    Effect.mapError((): BotError => unavailable()),
  );
  return reconcile;
});
