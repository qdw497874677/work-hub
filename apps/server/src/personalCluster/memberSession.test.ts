import { describe, expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  AuthStandardClientScopes,
  sessionHasLegacyPermissions,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { memberRouteSessionState } from "./memberSession.ts";

const descriptor = {
  policy: "remote-reachable" as const,
  bootstrapMethods: [],
  sessionMethods: [],
  sessionCookieName: "t3_session",
};
const session = {
  sessionId: AuthSessionId.make("c-route-session"),
  subject: "personal-network:stream-1",
  method: "bearer-access-token" as const,
  scopes: [...AuthStandardClientScopes],
  expiresAt: DateTime.makeUnsafe("2030-01-01T00:00:00Z"),
};

describe("member route session", () => {
  it.effect("returns the actual C session with only supported coarse permissions", () =>
    Effect.gen(function* () {
      const state = yield* memberRouteSessionState(session, descriptor, () => true);
      expect(sessionHasLegacyPermissions(state)).toBe(false);
      expect(state).toMatchObject({
        authenticated: true,
        auth: descriptor,
        sessionId: session.sessionId,
        sessionMethod: session.method,
        expiresAt: session.expiresAt,
        permissions: ["orchestration:read", "orchestration:operate"],
      });
    }),
  );

  it.effect("denies non-route, unregistered and insufficient-scope sessions", () =>
    Effect.gen(function* () {
      const { expiresAt: _expiresAt, ...withoutExpiry } = session;
      for (const [candidate, registered] of [
        [session, false],
        [{ ...session, subject: "other" }, true],
        [{ ...session, scopes: [] }, true],
        [{ ...session, scopes: ["orchestration:read" as const] }, true],
        [withoutExpiry, true],
      ] as const) {
        const exit = yield* Effect.exit(
          memberRouteSessionState(candidate, descriptor, () => registered),
        );
        expect(exit._tag).toBe("Failure");
      }
    }),
  );
});
