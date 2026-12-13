import {
  isPersonalClusterOwner,
  isPersonalClusterOwnerCandidate,
  syncPersonalClusterOwner,
  type EnvironmentRegistry,
  type PreparedConnection,
  EnvironmentRegistry as Registry,
  EnvironmentSupervisor,
} from "@t3tools/client-runtime/connection";
import {
  fetchEnvironmentSessionState,
  sessionDeniesScope,
} from "@t3tools/client-runtime/state/session";
import type { AuthSessionState, EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult } from "effect/reactivity";

/** Run for the lifetime of an owner session; restart when its authorization changes. */
function syncWebPersonalClusterOwner(input: {
  readonly registry: EnvironmentRegistry.EnvironmentRegistry["Service"];
  readonly ownerEnvironmentId: EnvironmentId;
  readonly prepared: PreparedConnection;
  readonly session: AuthSessionState;
  readonly browserOrigin: string;
}) {
  if (
    !isPersonalClusterOwner({
      ownerEnvironmentId: input.ownerEnvironmentId,
      browserOrigin: input.browserOrigin,
      target: input.prepared.target,
      httpAuthorization: input.prepared.httpAuthorization,
      capability: input.prepared.descriptor?.capabilities.personalNetworkNativeRoute === true,
      session: input.session,
    })
  ) {
    return input.registry.reconcilePersonalCluster(input.ownerEnvironmentId, []);
  }
  return syncPersonalClusterOwner(input.registry, input.ownerEnvironmentId, input.browserOrigin);
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* Registry.EnvironmentRegistry;
    yield* SubscriptionRef.changes(registry.entries).pipe(
      Stream.map(
        (entries) =>
          [...entries.values()].find((entry) => entry.target._tag === "PrimaryConnectionTarget")
            ?.target.environmentId ?? null,
      ),
      Stream.changesWith((a, b) => a === b),
      Stream.switchMap((ownerEnvironmentId) => {
        if (ownerEnvironmentId === null) return Stream.empty;
        return registry
          .followStream(
            ownerEnvironmentId,
            Stream.unwrap(
              EnvironmentSupervisor.EnvironmentSupervisor.pipe(
                Effect.map((supervisor) =>
                  SubscriptionRef.changes(supervisor.prepared).pipe(
                    Stream.zipLatest(SubscriptionRef.changes(supervisor.session)),
                    Stream.changesWith(
                      ([a, aSession], [b, bSession]) =>
                        Option.getOrNull(a) === Option.getOrNull(b) &&
                        Option.getOrNull(aSession) === Option.getOrNull(bSession),
                    ),
                    Stream.switchMap(([prepared, socket]) => {
                      if (Option.isNone(prepared) || Option.isNone(socket)) return Stream.empty;
                      const connection = prepared.value;
                      if (
                        !isPersonalClusterOwnerCandidate({
                          ownerEnvironmentId,
                          browserOrigin: window.location.origin,
                          target: connection.target,
                          httpAuthorization: connection.httpAuthorization,
                          capability:
                            connection.descriptor?.capabilities.personalNetworkNativeRoute === true,
                        })
                      ) {
                        return Stream.fromEffect(
                          registry.reconcilePersonalCluster(ownerEnvironmentId, []),
                        );
                      }
                      return Stream.fromEffect(
                        fetchEnvironmentSessionState({
                          prepared: connection,
                          signer: Option.none(),
                        }).pipe(Effect.exit),
                      ).pipe(
                        Stream.switchMap((exit) => {
                          const result = AsyncResult.fromExit(exit);
                          if (result._tag !== "Success") {
                            return sessionDeniesScope(result, "orchestration:read")
                              ? Stream.fromEffect(
                                  registry.reconcilePersonalCluster(ownerEnvironmentId, []),
                                )
                              : Stream.empty;
                          }
                          return Stream.fromEffect(
                            syncWebPersonalClusterOwner({
                              registry,
                              ownerEnvironmentId,
                              prepared: connection,
                              session: result.value,
                              browserOrigin: window.location.origin,
                            }),
                          );
                        }),
                      );
                    }),
                  ),
                ),
              ),
            ),
          )
          .pipe(Stream.ensuring(registry.reconcilePersonalCluster(ownerEnvironmentId, [])));
      }),
      Stream.runDrain,
      Effect.forkScoped,
    );
  }),
);
