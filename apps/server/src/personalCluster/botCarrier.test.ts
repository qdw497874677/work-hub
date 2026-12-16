import { BotId, type BotRemotePacket, type BotRemoteResponse } from "@t3tools/contracts";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { describe, expect } from "vite-plus/test";
import { makeBotCarrier } from "./botCarrier.ts";

const request: BotRemotePacket = {
  type: "submit",
  requestId: "request",
  digest: "digest",
  payload: {
    sourceBotId: BotId.make("bot"),
    sourceLabel: "Bot",
    publicationId: "publication",
    operation: "consult",
    text: "hello",
    acceptance: null,
  },
};
const receipt: BotRemoteResponse = {
  type: "receipt",
  requestId: "request",
  digest: "digest",
  state: "pending",
  reply: null,
  threadId: null,
};
describe("Bot carrier", () => {
  it.effect("exchanges strict versioned packets only with current directly pinned peers", () =>
    Effect.gen(function* () {
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The carrier adapts an Effect handler to the native Promise callback.
      const run = Effect.runPromiseWith(yield* Effect.context<never>());
      let enabled = true;
      let pin = "member-pin";
      let calls = 0;
      let observed = "";
      let gatewayNode: { callApplication: (target: string, packet: string) => Promise<string> };
      let memberNode: typeof gatewayNode;
      const gateway = makeBotCarrier({
        current: () =>
          enabled
            ? {
                node: gatewayNode,
                local: { id: "gateway", pin: "gateway-pin" },
                peers: [{ id: "member", pin, connected: true }],
              }
            : null,
        run,
      });
      const member = makeBotCarrier({
        current: () =>
          enabled
            ? {
                node: memberNode,
                local: { id: "member", pin: "member-pin" },
                peers: [{ id: "gateway", pin: "gateway-pin", connected: true }],
              }
            : null,
        run,
      });
      gatewayNode = {
        callApplication: async (target, wire) => {
          calls++;
          expect(target).toBe("member");
          observed = wire;
          return await member.control("gateway", wire, new AbortController().signal, memberNode)!;
        },
      };
      memberNode = {
        callApplication: async () => {
          throw new Error("unused");
        },
      };
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* member.service.register((peer, packet) => {
            expect(peer).toEqual(member.service.peers()[0]);
            expect(packet).toEqual(request);
            return Effect.succeed(receipt);
          });
          const original = gateway.service.peers()[0]!;
          expect(yield* gateway.service.call(original, request)).toEqual(receipt);
          expect(observed.startsWith("work-hub.bot.v1:")).toBe(true);
          yield* Effect.promise(() =>
            expect(
              member.control("sibling", observed, new AbortController().signal, memberNode),
            ).rejects.toThrow(),
          );
          const extra = observed.replace('"type":"submit"', '"extra":true,"type":"submit"');
          yield* Effect.promise(() =>
            expect(
              member.control("gateway", extra, new AbortController().signal, memberNode),
            ).rejects.toThrow(),
          );
          pin = "replacement-pin";
          expect((yield* Effect.result(gateway.service.call(original, request)))._tag).toBe(
            "Failure",
          );
          enabled = false;
          expect((yield* Effect.result(gateway.service.call(original, request)))._tag).toBe(
            "Failure",
          );
          expect(calls).toBe(1);
        }),
      );
    }),
  );

  it.effect("rejects a response after node replacement and refuses oversized wire requests", () =>
    Effect.gen(function* () {
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The carrier adapts an Effect handler to the native Promise callback.
      const run = Effect.runPromiseWith(yield* Effect.context<never>());
      let finish!: (value: string) => void;
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      const pending = new Promise<string>((resolve) => {
        finish = resolve;
      });
      let node = {
        callApplication: async () => {
          started();
          return pending;
        },
      };
      const carrier = makeBotCarrier({
        current: () => ({
          node,
          local: { id: "a", pin: "a" },
          peers: [{ id: "b", pin: "b", connected: true }],
        }),
        run,
      });
      const peer = carrier.service.peers()[0]!;
      const call = yield* Effect.forkChild(Effect.result(carrier.service.call(peer, request)));
      yield* Effect.promise(() => ready);
      node = { callApplication: async () => "" };
      finish("work-hub.bot.v1:" + JSON.stringify(receipt));
      expect((yield* Fiber.join(call))._tag).toBe("Failure");
      const huge: BotRemotePacket = {
        ...request,
        payload: { ...request.payload, text: "界".repeat(2000) },
      };
      expect((yield* Effect.result(carrier.service.call(peer, huge)))._tag).toBe("Failure");
    }),
  );
});
