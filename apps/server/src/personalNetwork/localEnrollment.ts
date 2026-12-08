import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import type { EnrollmentAction } from "./enrollment.ts";
import {
  changeEnrollment,
  NetworkEnrollmentError,
  publicEnrollment,
  readNetworkConfig,
} from "./enrollmentStore.ts";

export const runEnrollmentAction = Effect.fn("PersonalNetwork.runEnrollmentAction")(function* (
  config: ServerConfig.ServerConfig["Service"],
  action: EnrollmentAction,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      yield* ServerOwnership.acquireServerOwnership(config.serverRuntimeStatePath);
      const { state, bundle } = yield* changeEnrollment(action).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerSecretStore.layer,
            ServerEnvironment.layerIdentity,
            ManagedPolicy.layer,
          ),
        ),
      );
      return { ...publicEnrollment(state), ...(bundle !== undefined ? { bundle } : {}) };
    }),
  ).pipe(Effect.provide(Layer.merge(ProcessRunner.layer, ServerConfig.layer(config))));
});

export const readEnrollmentIdentity = Effect.fn("PersonalNetwork.readEnrollmentIdentity")(
  function* (config: ServerConfig.ServerConfig["Service"]) {
    const state = yield* readNetworkConfig().pipe(Effect.provide(ServerConfig.layer(config)));
    if (!state || state.version !== 2)
      return yield* new NetworkEnrollmentError({
        message: "No managed personal network identity is configured.",
      });
    return publicEnrollment(state);
  },
);
