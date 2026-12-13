import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  authScopeResponse,
  EnvironmentAuthorizationError,
  type AuthSessionId,
  type AuthSessionState,
  type ServerAuthDescriptor,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { MEMBER_ROUTE_SUBJECT_PREFIX } from "../auth/memberRouteSubject.ts";

export function memberRouteSessionState(
  session: AuthenticatedSession,
  descriptor: ServerAuthDescriptor,
  isRouteSession: (id: AuthSessionId) => boolean,
): Effect.Effect<AuthSessionState, EnvironmentAuthorizationError> {
  if (
    !session.subject.startsWith(MEMBER_ROUTE_SUBJECT_PREFIX) ||
    !isRouteSession(session.sessionId) ||
    !session.scopes.includes(AuthOrchestrationReadScope) ||
    !session.scopes.includes(AuthOrchestrationOperateScope) ||
    session.expiresAt === undefined
  ) {
    return Effect.fail(
      new EnvironmentAuthorizationError({
        message: "This session is not an active personal network route.",
        requiredScope: AuthOrchestrationReadScope,
      }),
    );
  }
  return Effect.succeed({
    authenticated: true,
    auth: descriptor,
    ...authScopeResponse([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
    issuedWithScopedPermissions: true,
    sessionMethod: session.method,
    sessionId: session.sessionId,
    expiresAt: DateTime.toUtc(session.expiresAt),
  });
}
