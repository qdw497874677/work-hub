// oxlint-disable effecttsgo/node-builtin-import -- Validate the physical channel project root before launch.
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
import { makeReconcileLocalTurns, needsFreshChannelContext } from "./ChannelLocalTurns.ts";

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
  profiles: Pick<
    BotProfiles["Service"],
    "requireActive" | "withAdmission" | "readEnabled" | "openChatLocked"
  >,
  native: Effect.Success<typeof makeBotThreads>,
  inbox: Effect.Success<typeof makeChannelInbox>,
  download?: Effect.Success<ReturnType<typeof makeChannelSetup>>["download"],
) {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig;
  const files = yield* makeChannelMedia;
  const reconcileLocal = yield* makeReconcileLocalTurns(profiles, native);
  const open = Effect.fn("ChannelDispatch.open")(function* (row: Dispatch, bot: BotProfile) {
    if (!row.thread_id.startsWith("bot-im:")) {
      const [home] = yield* sql<{
        project_id: string;
      }>`SELECT h.project_id FROM bot_im_home_threads h
        JOIN bot_im_inbox i ON i.channel_id=h.channel_id AND i.thread_id=h.thread_id
        WHERE h.bot_id=${bot.id} AND h.thread_id=${row.thread_id} AND i.id=${row.id}
          AND i.route_id IS NULL AND i.assistant_id IS NULL AND i.media_json IS NULL`;
      if (!home || home.project_id !== (yield* native.homeProjectId(bot.id)))
        return yield* unavailable();
      return;
    }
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

  const firstHome = Effect.fn("ChannelDispatch.firstHome")(function* (id: string) {
    const [pending] = yield* sql<{ bot_id: BotId }>`
      SELECT c.bot_id FROM bot_im_inbox i JOIN bot_im_channels c ON c.id=i.channel_id AND c.revision=i.revision
      JOIN bot_profiles b ON b.id=c.bot_id
      WHERE i.id=${id} AND i.thread_id IS NULL AND i.state='received' AND i.stopped=0
        AND i.expires_at>${yield* Clock.currentTimeMillis} AND i.due_at<=${yield* Clock.currentTimeMillis} AND c.thread_id IS NULL AND b.home_thread_id IS NULL
        AND c.enabled=1 AND c.removed=0 AND c.owner_agent=1 AND c.human=0 AND c.tenant_id!='' AND c.verified_at>0
        AND c.sender_id=i.sender_id AND c.chat_id=i.chat_id
        AND i.route_id IS NULL AND i.assistant_id IS NULL AND i.media_json IS NULL`;
    if (pending) {
      yield* profiles
        .openChatLocked({
          botId: pending.bot_id,
          commandId: CommandId.make(`bot-im-home:${id}`),
          target: "home",
        })
        .pipe(Effect.ignore);
      // bot_im_home_changed attaches every pending first message atomically.
      yield* sql`UPDATE bot_im_inbox SET state='failed', text='' WHERE id=${id} AND state='received' AND thread_id IS NULL`;
    }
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
      if (!row.claimed && row.expires_at <= (yield* Clock.currentTimeMillis))
        yield* inbox.finish(row, "failed", null, true);
      return;
    }
    if (row.run_id !== null && found.runId !== row.run_id) {
      yield* inbox.finish(row, "failed", null);
    } else if (found.state !== "pending") {
      yield* inbox.finish(row, found.state, found.reply);
    } else {
      const revoked = !(yield* eligible(row, false));
      const [stopped] =
        yield* sql`UPDATE bot_im_inbox SET stopped=1 WHERE id=${row.id} AND state='running'
        AND (stopped=1 OR ${found.held ? 1 : 0}=1 OR ${revoked ? 1 : 0}=1
          OR (claimed=0 AND expires_at<=${yield* Clock.currentTimeMillis})) RETURNING id`;
      if (!stopped) return;
      // Recovery can hold an already-billed turn in the user queue. It must not be resumed.
      yield* native.cancel({
        threadId: row.thread_id,
        runId: found.runId,
        commandId: CommandId.make(`bot-im-${found.held ? "held" : "stop"}:${row.id}`),
      });
    }
  }, Effect.mapError(unavailable));

  const eligible = Effect.fn("ChannelDispatch.eligible")(function* (
    row: Dispatch,
    admission = true,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const [current] =
      yield* sql`SELECT 1 FROM bot_im_dispatchable d JOIN bot_im_inbox i ON i.id=d.id
      WHERE d.id=${row.id} AND d.bot_id=${row.bot_id} AND (${admission ? 1 : 0}=0 OR i.expires_at>${now})
        AND (d.grant_expires IS NULL OR d.grant_expires=0 OR d.grant_expires>${now})`;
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
        const [ownerAgent] = yield* sql`SELECT 1 FROM bot_im_channels c
          JOIN bot_im_inbox i ON i.channel_id=c.id AND i.revision=c.revision
          JOIN bot_im_dispatchable d ON d.id=i.id
          WHERE i.id=${row.id} AND c.bot_id=${row.bot_id} AND c.owner_agent=1
            AND c.verified_at>0 AND c.sender_id=i.sender_id AND c.chat_id=i.chat_id
            AND i.route_id IS NULL AND i.assistant_id IS NULL AND i.media_json IS NULL`;
        const run = yield* native
          .send({
            threadId: row.thread_id,
            messageId: row.message_id,
            commandId: CommandId.make(`bot-im-send:${row.id}`),
            text: row.text,
            attachments: attachment ? [attachment] : [],
            createdBy: "user",
            ...(ownerAgent ? { modelSelection: bot.modelSelection } : {}),
            ...(ownerAgent && (yield* needsFreshChannelContext(sql, row.thread_id))
              ? { freshContext: true }
              : {}),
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
      const localActive = yield* reconcileLocal();
      const now = yield* Clock.currentTimeMillis;
      const runs =
        yield* sql<Dispatch>`SELECT i.*,COALESCE(a.bot_id,c.bot_id) AS bot_id FROM bot_im_inbox i JOIN bot_im_channels c
      ON c.id = i.channel_id LEFT JOIN bot_im_active_assistants a ON a.id=i.assistant_id AND a.channel_id=c.id
      WHERE i.state = 'running'`;
      for (const row of runs) yield* check(row).pipe(Effect.ignore);
      yield* inbox.expire(now);
      const next = yield* profiles.withAdmission(
        sql.withTransaction(
          Effect.gen(function* () {
            const claimNow = yield* Clock.currentTimeMillis;
            const [selected] = yield* sql<
              Dispatch | { thread_id: null; id: string }
            >`SELECT i.*,COALESCE(a.bot_id,c.bot_id) AS bot_id FROM bot_im_inbox i JOIN bot_im_channels c
      ON c.id = i.channel_id LEFT JOIN bot_im_active_assistants a ON a.id=i.assistant_id AND a.channel_id=c.id
      WHERE i.state = 'received' AND i.stopped=0 AND i.expires_at>${claimNow} AND i.due_at <= ${claimNow} AND i.revision = c.revision
       AND c.enabled = 1 AND c.removed = 0 AND
         (SELECT COUNT(*) FROM bot_im_inbox p WHERE p.channel_id = i.channel_id AND p.state = 'running') < 4
       AND NOT EXISTS (SELECT 1 FROM bot_im_inbox p WHERE p.thread_id=i.thread_id AND p.state='running')
       AND NOT EXISTS (SELECT 1 FROM bot_im_inbox p WHERE p.thread_id=i.thread_id AND p.state='received'
         AND p.stopped=0 AND p.expires_at>${claimNow}
         AND (p.received_at<i.received_at OR (p.received_at=i.received_at AND p.rowid<i.rowid)))
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r
        WHERE r.thread_id=i.thread_id AND r.status IN ('preparing','queued','starting','running','waiting'))
      ORDER BY i.received_at,i.rowid LIMIT 1`;
            if (!selected || selected.thread_id === null) return selected;
            const [started] =
              yield* sql`UPDATE bot_im_inbox SET state='running' WHERE id=${selected.id} AND state='received' RETURNING id`;
            return started ? selected : undefined;
          }),
        ),
      );
      if (next) {
        if (next.thread_id === null) {
          yield* profiles.withAdmission(firstHome(next.id));
          return 0;
        }
        const result = yield* Effect.result(launch(next));
        if (result._tag === "Failure") {
          const [current] =
            yield* sql<Dispatch>`SELECT i.*,COALESCE(a.bot_id,c.bot_id) AS bot_id FROM bot_im_inbox i
            JOIN bot_im_channels c ON c.id=i.channel_id
            LEFT JOIN bot_im_active_assistants a ON a.id=i.assistant_id AND a.channel_id=c.id
            WHERE i.id=${next.id} AND i.state='running'`;
          if (current) yield* check(current).pipe(Effect.ignore);
        }
        return 0;
      }
      const [waiting] = yield* sql<{
        due: number | null;
      }>`SELECT MIN(due_at) AS due FROM bot_im_inbox WHERE state = 'received'`;
      if (waiting?.due)
        return waiting.due <= now ? 2000 : Math.max(250, Math.min(2000, waiting.due - now));
      return runs.length || localActive ? 2000 : null;
    },
    Effect.mapError((): BotError => unavailable()),
  );
  return reconcile;
});
