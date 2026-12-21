import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  OrchestrationV2DomainEvent,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  TextGeneratorError,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import { dispatchable } from "../../persistence/Migrations/163_BotMessagingOwner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TextGenerators from "../../textGeneration/TextGenerators.ts";
import * as ChannelTurn from "./ChannelTurn.ts";

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);

it.effect(
  "IM reservations claim once, use only authorized IM history, and fence revoked results",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE bot_im_channels (id TEXT, bot_id TEXT, revision INTEGER, enabled INTEGER, removed INTEGER, thread_id TEXT, sender_id TEXT, chat_id TEXT, model_json TEXT)`;
      yield* sql`CREATE TABLE bot_profiles (id TEXT, deleted_at TEXT, archived_at TEXT, paused INTEGER)`;
      yield* sql`CREATE TABLE bot_im_inbox (id TEXT, channel_id TEXT, revision INTEGER, sender_id TEXT, chat_id TEXT, text TEXT, result TEXT, received_at INTEGER, expires_at INTEGER, thread_id TEXT, message_id TEXT, run_id TEXT, state TEXT, claimed INTEGER, stopped INTEGER)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, status TEXT, payload_json TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_items (thread_id TEXT, turn_item_id TEXT)`;
      yield* sql`INSERT INTO bot_profiles VALUES ('bot', NULL, NULL, 0)`;
      const model = JSON.stringify({
        kind: "openaiCompatible",
        baseUrl: "https://example.test/v1",
        instanceId: "api",
        model: "im-model",
      });
      yield* sql`INSERT INTO bot_im_channels VALUES ('channel', 'bot', 1, 1, 0, 'bot-im:test', 'sender', 'chat', ${model})`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs VALUES ('run', 'bot-im:test', 'starting', '{"activeAttemptId":"attempt"}')`;
      yield* sql`INSERT INTO bot_im_inbox VALUES
      ('old','channel',1,'sender','chat','old question','old answer',1,9999999999999,'bot-im:test','old-message',NULL,'completed',1,0),
      ('other','channel',1,'other','chat','private other','private answer',2,9999999999999,'bot-im:test','other-message',NULL,'completed',1,0),
      ('new','channel',1,'sender','chat','new question',NULL,3,9999999999999,'bot-im:test','message',NULL,'running',0,0)`;
      yield* sql`ALTER TABLE bot_im_inbox ADD COLUMN route_id TEXT`;
      yield* sql`ALTER TABLE bot_im_inbox ADD COLUMN model_revision INTEGER DEFAULT 0`;
      yield* sql`ALTER TABLE bot_im_inbox ADD COLUMN media_json TEXT`;
      yield* sql`ALTER TABLE bot_im_channels ADD COLUMN media INTEGER DEFAULT 0`;
      yield* sql`CREATE TABLE bot_im_allowed(id TEXT,channel_id TEXT,thread_id TEXT,sender_id TEXT,chat_id TEXT,expires_at INTEGER)`;
      yield* sql`ALTER TABLE bot_im_channels ADD COLUMN human INTEGER DEFAULT 0`;
      yield* sql`ALTER TABLE bot_im_channels ADD COLUMN owner_agent INTEGER DEFAULT 0`;
      yield* sql`ALTER TABLE bot_im_inbox ADD COLUMN assistant_id TEXT`;
      yield* sql`CREATE TABLE bot_im_active_assistants(id TEXT,channel_id TEXT,thread_id TEXT,bot_id TEXT,role TEXT)`;
      yield* dispatchable;
      let prompts: string[] = [];
      let writes = 0;
      let revoke = false;
      let hang = false;
      let interrupted = false;
      let settlements = 0;
      let entered = yield* Deferred.make<void>();
      const channel = yield* ChannelTurn.ChannelTurn.pipe(
        Effect.provide(
          ChannelTurn.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                ServerSettings.layerTest({ botsEnabled: true }),
                IdAllocator.layer,
                Layer.mock(TextGenerators.TextGenerators)({
                  generateDirect: (_endpoint, _model, prompt, beforeSend) =>
                    Effect.gen(function* () {
                      if (!(yield* beforeSend))
                        return yield* new TextGeneratorError({ detail: "denied" });
                      prompts.push(prompt);
                      if (revoke)
                        yield* sql`UPDATE bot_im_channels SET revision = 2 WHERE id = 'channel'`.pipe(
                          Effect.orDie,
                        );
                      if (hang) {
                        yield* Deferred.succeed(entered, undefined);
                        return yield* Effect.never.pipe(
                          Effect.onInterrupt(() =>
                            Effect.sync(() => {
                              interrupted = true;
                            }),
                          ),
                        );
                      }
                      return "answer";
                    }),
                }),
                Layer.mock(EventSink.EventSinkV2)({
                  write: ({ events, onlyIf }) =>
                    Effect.gen(function* () {
                      if (onlyIf && !(yield* onlyIf)) return [];
                      expect(
                        events
                          .filter((event) =>
                            [
                              "provider-turn.updated",
                              "message.updated",
                              "turn-item.updated",
                            ].includes(event.type),
                          )
                          .every(isDomainEvent),
                      ).toBe(true);
                      writes++;
                      return events as never;
                    }),
                  writeIfRunCurrent: ({ events }) =>
                    Effect.sync(() => {
                      expect(
                        events.find((event) => event.type === "run.updated")?.payload.status,
                      ).toBe("interrupted");
                      settlements++;
                      return { committed: true, events: [] } as never;
                    }),
                }),
              ),
            ),
          ),
        ),
      );
      const input = {
        run: {
          id: RunId.make("run"),
          threadId: ThreadId.make("bot-im:test"),
          userMessageId: MessageId.make("message"),
          providerInstanceId: ProviderInstanceId.make("infra"),
          ordinal: 1,
        },
        attempt: { id: RunAttemptId.make("attempt") },
        rootNode: { id: NodeId.make("node") },
        providerThread: { id: ProviderThreadId.make("provider-thread"), driver: "codex" },
      } as unknown as Parameters<typeof channel.start>[0];
      expect(yield* channel.start(input)).toBe("completed");
      expect(prompts).toHaveLength(1);
      expect(JSON.parse(prompts[0]!)).toEqual({
        instruction:
          "Reply directly to the user's message, using the conversation only for context.",
        history: [{ user: "old question", assistant: "old answer" }],
        user: "new question",
      });
      expect(yield* channel.start(input)).toBe("failed");
      expect(prompts).toHaveLength(1);
      yield* sql`UPDATE bot_im_inbox SET claimed = 0, run_id = NULL WHERE id = 'new'`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items VALUES ('bot-im:test', ${IdAllocator.derive.runSignalTurnItem({ runId: input.run.id, signal: "interrupt-request" })})`;
      expect(yield* channel.start(input)).toBe("failed");
      expect(prompts).toHaveLength(1);
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items`;
      yield* sql`UPDATE bot_im_inbox SET stopped = 1 WHERE id = 'new'`;
      expect(yield* channel.start(input)).toBe("failed");
      expect(prompts).toHaveLength(1);
      yield* sql`UPDATE bot_im_inbox SET stopped = 0 WHERE id = 'new'`;
      revoke = true;
      expect(yield* channel.start(input)).toBe("failed");
      expect(writes).toBe(1);
      yield* sql`UPDATE bot_im_channels SET revision = 1 WHERE id = 'channel'`;
      yield* sql`UPDATE bot_im_inbox SET claimed = 0, run_id = NULL WHERE id = 'new'`;
      revoke = false;
      hang = true;
      for (const mode of ["stopped", "pending interrupt", "fiber interrupt"] as const) {
        entered = yield* Deferred.make<void>();
        interrupted = false;
        yield* sql`UPDATE bot_im_inbox SET claimed = 0, run_id = NULL, stopped = 0 WHERE id = 'new'`;
        yield* sql`DELETE FROM orchestration_v2_projection_turn_items`;
        const running = yield* Effect.forkChild(channel.start(input));
        yield* Deferred.await(entered);
        if (mode === "fiber interrupt") {
          yield* Fiber.interrupt(running);
        } else {
          if (mode === "stopped") {
            yield* sql`UPDATE bot_im_inbox SET stopped = 1 WHERE id = 'new'`;
          } else {
            yield* sql`INSERT INTO orchestration_v2_projection_turn_items VALUES ('bot-im:test', ${IdAllocator.derive.runSignalTurnItem({ runId: input.run.id, signal: "interrupt-request" })})`;
          }
          yield* TestClock.adjust("250 millis");
          expect(yield* Fiber.join(running)).toBe("superseded");
        }
        expect(interrupted).toBe(true);
      }
      expect(settlements).toBe(3);
      expect(writes).toBe(1);
    }).pipe(Effect.provide([NodeSqliteClient.layer({ filename: ":memory:" }), NodeCrypto.layer])),
);
