import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { runMigrations } from "../../persistence/Migrations.ts";
import work from "../../persistence/Migrations/134_BotWork.ts";
import messaging from "../../persistence/Migrations/161_BotMessaging.ts";
import access from "../../persistence/Migrations/162_BotMessagingAccess.ts";
import migration from "../../persistence/Migrations/BotMessagingAlerts.ts";
import { makeChannelAlerts } from "./ChannelAlerts.ts";

it.live(
  "coalesces private work transitions once and fences queued alerts on preference or identity changes",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, paused INTEGER)`;
      yield* work;
      yield* messaging;
      yield* access;
      yield* sql`ALTER TABLE bot_im_channels ADD COLUMN human INTEGER NOT NULL DEFAULT 0`;
      yield* migration;
      yield* sql`INSERT INTO bot_profiles VALUES ('bot',NULL,NULL,0)`;
      yield* sql`INSERT INTO bot_im_channels (id,bot_id,platform,app_id,tenant_id,sender_id,chat_id,verified_at) VALUES ('c','bot','feishu','app','tenant','owner','dm',1)`;
      const alerts = yield* makeChannelAlerts;
      expect(yield* alerts.snapshot("c")).toEqual({
        enabled: false,
        success: true,
        failure: true,
        decision: true,
        daily: false,
        inspection: false,
        hour: 9,
        quietStart: null,
        quietEnd: null,
      });
      const preferences = {
        enabled: true,
        success: true,
        failure: true,
        decision: true,
        daily: false,
        inspection: false,
        hour: 9,
        quietStart: null,
        quietEnd: null,
      };
      yield* alerts.edit({
        action: "alerts",
        channelId: "c",
        revision: 1,
        ownerRevision: 0,
        alerts: preferences,
      });
      yield* sql`INSERT INTO bot_work VALUES ('w','cmd','bot','p','{"status":"open","title":"private"}')`;
      yield* sql`UPDATE bot_work SET data='{"status":"done","title":"secret"}' WHERE id='w'`;
      yield* sql`INSERT INTO bot_work_workers (command_id,work_id,thread_id,message_id,state,request,result) VALUES ('worker','w','t','m','failed','{}','private failure')`;
      expect(yield* alerts.tick()).toBeNull();
      expect(yield* alerts.tick()).toBeNull();
      expect(yield* sql`SELECT text,chat_id,route_id,alert FROM bot_im_outbox`).toEqual([
        {
          text: "任务更新：已完成 1 项，失败 1 项，等待您决定 0 项。",
          chat_id: "dm",
          route_id: null,
          alert: 1,
        },
      ]);
      yield* alerts.edit({
        action: "alerts",
        channelId: "c",
        revision: 1,
        ownerRevision: 1,
        alerts: { ...preferences, enabled: false },
      });
      expect(yield* sql`SELECT state,text FROM bot_im_outbox`).toEqual([
        { state: "expired", text: "" },
      ]);
      yield* alerts.edit({
        action: "alerts",
        channelId: "c",
        revision: 1,
        ownerRevision: 2,
        alerts: preferences,
      });
      yield* sql`UPDATE bot_im_channels SET human=1 WHERE id='c'`;
      yield* sql`UPDATE bot_work SET data='{"status":"waiting-owner"}' WHERE id='w'`;
      yield* alerts.tick();
      expect(yield* sql`SELECT count(*) AS n FROM bot_im_outbox`).toEqual([{ n: 1 }]);
      yield* sql`UPDATE bot_im_channels SET human=0 WHERE id='c'`;
      yield* sql`UPDATE bot_im_alerts SET daily=1,inspection=1,hour=CAST(strftime('%H','now') AS INTEGER),slot=-1 WHERE channel_id='c'`;
      // A forced current slot is due only during the first minute of the configured hour.
      // Past slots must never be replayed after a restart.
      yield* sql`UPDATE bot_im_alerts SET hour=(CAST(strftime('%H','now') AS INTEGER)+23)%24 WHERE channel_id='c'`;
      yield* alerts.tick();
      yield* alerts.tick();
      expect(yield* sql`SELECT count(*) AS n FROM bot_im_outbox`).toEqual([{ n: 1 }]);
      yield* sql`UPDATE bot_im_alerts SET daily=0,inspection=0 WHERE channel_id='c'`;
      yield* sql`UPDATE bot_im_alerts SET quiet_start=CAST(strftime('%H','now') AS INTEGER), quiet_end=(CAST(strftime('%H','now') AS INTEGER)+1)%24 WHERE channel_id='c'`;
      yield* sql`UPDATE bot_work SET data='{"status":"done"}' WHERE id='w'`;
      yield* alerts.tick();
      expect(yield* sql`SELECT count(*) AS n FROM bot_im_outbox`).toEqual([{ n: 1 }]);
      yield* sql`UPDATE bot_im_channels SET revision=2`;
      expect((yield* alerts.snapshot("c")).enabled).toBe(false);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "rejects invalid quiet hours and never repeats a consumed UTC daily slot after an edit",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 169 });
      yield* sql`INSERT INTO bot_profiles (id,command_id,handle,display_name,avatar,purpose,model_selection_json,runtime_mode,created_at)
        VALUES ('bot','create','bot','Bot','','','{}','full-access','2026')`;
      yield* sql`INSERT INTO bot_im_channels (id,bot_id,platform,app_id,tenant_id,sender_id,chat_id,verified_at) VALUES ('c','bot','feishu','app','tenant','owner','dm',1)`;
      yield* sql`INSERT INTO bot_work (id,command_id,bot_id,project_id,data) VALUES ('w','cmd','bot','p','{"status":"waiting-owner","title":"private"}')`;
      yield* sql`INSERT INTO bot_work_workers (command_id,work_id,thread_id,message_id,state,request)
        VALUES ('first','w','t','m','completed','{}')`;
      yield* sql`INSERT INTO bot_worker_instructions (command_id,work_id,thread_id,message_id,text,state)
        VALUES ('earlier','w','t','m2','private','failed'),('latest','w','t','m3','private','pending')`;
      yield* TestClock.setTime(Date.parse("2026-01-02T09:00:00Z"));
      const alerts = yield* makeChannelAlerts;
      const preferences = {
        enabled: true,
        success: true,
        failure: true,
        decision: true,
        daily: true,
        inspection: true,
        hour: 10,
        quietStart: null,
        quietEnd: null,
      };
      const input = {
        action: "alerts",
        channelId: "c",
        revision: 1,
        ownerRevision: 0,
        alerts: preferences,
      } as const;
      yield* alerts.edit(input);
      yield* runMigrations();
      expect(yield* sql`SELECT failure_pending FROM bot_im_alerts`).toEqual([
        { failure_pending: 0 },
      ]);
      yield* sql`UPDATE bot_worker_instructions SET state='failed' WHERE command_id='latest'`;
      yield* sql`UPDATE bot_worker_instructions SET state='failed' WHERE command_id='latest'`;
      expect(yield* sql`SELECT failure_pending FROM bot_im_alerts`).toEqual([
        { failure_pending: 1 },
      ]);
      for (const [quietStart, quietEnd] of [
        [1, null],
        [null, 2],
        [3, 3],
      ] as const) {
        const error = yield* Effect.flip(
          alerts.edit({ ...input, alerts: { ...preferences, quietStart, quietEnd } }),
        );
        expect(error.reason).toBe("conflict");
      }
      expect(yield* alerts.snapshot("c")).toEqual(preferences);
      yield* TestClock.setTime(Date.parse("2026-01-02T10:00:00Z"));
      yield* alerts.tick();
      expect(yield* sql`SELECT text FROM bot_im_outbox`).toEqual([
        {
          text: "每日总结：进行中 0 项，等待您决定 1 项，已完成 0 项。\n巡检：等待您决定 1 项，执行失败 1 项。",
        },
      ]);
      yield* alerts.edit({ ...input, alerts: { ...preferences, hour: 11 } });
      yield* sql`INSERT INTO bot_worker_instructions (command_id,work_id,thread_id,message_id,text,state)
        VALUES ('fixed','w','t','m4','private','completed')`;
      yield* TestClock.setTime(Date.parse("2026-01-02T11:00:00Z"));
      yield* alerts.tick();
      expect(yield* sql`SELECT count(*) AS n FROM bot_im_outbox`).toEqual([{ n: 1 }]);
      yield* TestClock.setTime(Date.parse("2026-01-03T11:00:00Z"));
      yield* alerts.tick();
      expect(yield* sql`SELECT count(*) AS n FROM bot_im_outbox`).toEqual([{ n: 2 }]);
      expect(yield* sql`SELECT text FROM bot_im_outbox ORDER BY rowid DESC LIMIT 1`).toEqual([
        {
          text: "每日总结：进行中 0 项，等待您决定 1 项，已完成 0 项。\n巡检：等待您决定 1 项，执行失败 0 项。",
        },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
