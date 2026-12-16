import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { subscribe } from "@t3tools/client-runtime/rpc";
import {
  createEnvironmentRpcCommand,
  followStreamInEnvironment,
  type AtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { useContext } from "react";
import { connectionAtomRuntime } from "~/connection/runtime";

const list = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:list",
  tag: WS_METHODS.botsList,
});
const archived = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:archived",
  tag: WS_METHODS.botsArchived,
});
const archive = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:archive",
  tag: WS_METHODS.botsArchive,
});
const coordination = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:coordination",
  tag: WS_METHODS.botsCoordination,
});
const coordinate = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:coordinate",
  tag: WS_METHODS.botsCoordinate,
});
const detail = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:detail",
  tag: WS_METHODS.botsDetail,
});
const create = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:create",
  tag: WS_METHODS.botsCreate,
});
const update = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:update",
  tag: WS_METHODS.botsUpdate,
});
const setPolicy = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:set-policy",
  tag: WS_METHODS.botsSetPolicy,
});
const emergencyStop = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:emergency-stop",
  tag: WS_METHODS.botsEmergencyStop,
});
const dismissInspection = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:dismiss-inspection",
  tag: WS_METHODS.botsDismissInspection,
});
const acceptWork = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:accept-work",
  tag: WS_METHODS.botsAcceptWork,
});
const remove = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:remove",
  tag: WS_METHODS.botsRemove,
});
const chat = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:chat",
  tag: WS_METHODS.botsChat,
});
const readHome = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:read-home",
  tag: WS_METHODS.botsReadHome,
});
const saveHome = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:save-home",
  tag: WS_METHODS.botsSaveHome,
});
const setGrant = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:set-grant",
  tag: WS_METHODS.botsSetGrant,
});
const rooms = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:rooms",
  tag: WS_METHODS.botsRooms,
});
const room = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:room",
  tag: WS_METHODS.botsRoom,
});
const saveGroup = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:save-group",
  tag: WS_METHODS.botsSaveGroup,
});
const createRoom = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:create-room",
  tag: WS_METHODS.botsCreateRoom,
});
const post = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:post",
  tag: WS_METHODS.botsPost,
});
const stopRoom = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:stop-room",
  tag: WS_METHODS.botsStopRoom,
});
const resolveRoot = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:resolve-root",
  tag: WS_METHODS.botsResolveRoot,
});
const listWork = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:list-work",
  tag: WS_METHODS.botsListWork,
});
const activeWorkers = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:active-workers",
  tag: WS_METHODS.botsActiveWorkers,
});
const threadBindings = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:thread-bindings",
  tag: WS_METHODS.botsThreadBindings,
});
const attentionFailures = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:attention-failures",
  tag: WS_METHODS.botsAttentionFailures,
});
const decideOffer = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:decide-offer",
  tag: WS_METHODS.botsDecideOffer,
});
const getWork = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:get-work",
  tag: WS_METHODS.botsGetWork,
});
const createWork = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:create-work",
  tag: WS_METHODS.botsCreateWork,
});
const updateWork = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:update-work",
  tag: WS_METHODS.botsUpdateWork,
});
const dispatchWork = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:dispatch-work",
  tag: WS_METHODS.botsDispatchWork,
});
const instructWork = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:instruct-work",
  tag: WS_METHODS.botsInstructWork,
});
const stopWork = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "bots:stop-work",
  tag: WS_METHODS.botsStopWork,
});

const watchAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime.atom(
    followStreamInEnvironment(environmentId, subscribe(WS_METHODS.botsWatch, {})),
  ),
);

const attentionAtom = Atom.family((environmentId: EnvironmentId | null) =>
  connectionAtomRuntime.atom((get) =>
    Effect.gen(function* () {
      if (!environmentId) return null;
      const revision = get(watchAtom(environmentId));
      if (revision._tag === "Failure") return yield* Effect.failCause(revision.cause);
      if (!AsyncResult.isSuccess(revision)) return yield* Effect.never;
      return yield* attentionFailures.run(get.registry, { environmentId, input: {} });
    }),
  ),
);

export function useBotAttention(environmentId: EnvironmentId | null) {
  const atom = attentionAtom(environmentId);
  const value = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  return {
    attention: AsyncResult.isSuccess(value) ? value.value : null,
    attentionError: value._tag === "Failure",
    refresh,
  };
}

function invoke<Input, A, E>(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId | null,
  command: AtomCommand<{ readonly environmentId: EnvironmentId; readonly input: Input }, A, E>,
) {
  return (input: Input): Promise<A> =>
    environmentId === null
      ? Promise.reject(new Error("No environment selected"))
      : Effect.runPromise(command.run(registry, { environmentId, input }));
}

export function useBotCommands(environmentId: EnvironmentId | null) {
  const registry = useContext(RegistryContext);
  const canWrite = useAtomValue(create.permissionAtom(environmentId));
  const canChat = useAtomValue(chat.permissionAtom(environmentId));
  const canArchive = useAtomValue(archive.permissionAtom(environmentId));
  const canCoordinate = useAtomValue(coordinate.permissionAtom(environmentId));
  const canDecideOffer = useAtomValue(decideOffer.permissionAtom(environmentId));
  const canChooseWorkerModel = useAtomValue(
    dispatchWork.permissionAtom(environmentId, { modelSelection: true }),
  );
  const canReadHome = useAtomValue(readHome.permissionAtom(environmentId));
  const canSaveHome = useAtomValue(saveHome.permissionAtom(environmentId));
  return {
    canWrite,
    canChat,
    canArchive,
    canCoordinate,
    canDecideOffer,
    canSetPolicy: useAtomValue(setPolicy.permissionAtom(environmentId)),
    canEmergencyStop: useAtomValue(emergencyStop.permissionAtom(environmentId)),
    canDismissInspection: useAtomValue(dismissInspection.permissionAtom(environmentId)),
    canAcceptWork: useAtomValue(acceptWork.permissionAtom(environmentId)),
    setPolicy: invoke(registry, environmentId, setPolicy),
    emergencyStop: invoke(registry, environmentId, emergencyStop),
    dismissInspection: invoke(registry, environmentId, dismissInspection),
    acceptWork: invoke(registry, environmentId, acceptWork),
    canChooseWorkerModel,
    decideOffer: invoke(registry, environmentId, decideOffer),
    canReadHome,
    canSaveHome,
    list: () => invoke(registry, environmentId, list)({}),
    archived: () => invoke(registry, environmentId, archived)({}),
    archive: invoke(registry, environmentId, archive),
    coordination: invoke(registry, environmentId, coordination),
    coordinate: invoke(registry, environmentId, coordinate),
    detail: invoke(registry, environmentId, detail),
    create: invoke(registry, environmentId, create),
    update: invoke(registry, environmentId, update),
    remove: invoke(registry, environmentId, remove),
    chat: invoke(registry, environmentId, chat),
    readHome: invoke(registry, environmentId, readHome),
    saveHome: invoke(registry, environmentId, saveHome),
    setGrant: invoke(registry, environmentId, setGrant),
    rooms: () => invoke(registry, environmentId, rooms)({}),
    room: invoke(registry, environmentId, room),
    saveGroup: invoke(registry, environmentId, saveGroup),
    createRoom: invoke(registry, environmentId, createRoom),
    post: invoke(registry, environmentId, post),
    stopRoom: invoke(registry, environmentId, stopRoom),
    resolveRoot: invoke(registry, environmentId, resolveRoot),
    listWork: invoke(registry, environmentId, listWork),
    activeWorkers: invoke(registry, environmentId, activeWorkers),
    threadBindings: invoke(registry, environmentId, threadBindings),
    getWork: invoke(registry, environmentId, getWork),
    createWork: invoke(registry, environmentId, createWork),
    updateWork: invoke(registry, environmentId, updateWork),
    dispatchWork: invoke(registry, environmentId, dispatchWork),
    instructWork: invoke(registry, environmentId, instructWork),
    stopWork: invoke(registry, environmentId, stopWork),
    watch: (onChange: () => void) =>
      environmentId === null
        ? () => {}
        : registry.subscribe(
            watchAtom(environmentId),
            (result) => {
              if (AsyncResult.isSuccess(result)) onChange();
            },
            { immediate: true },
          ),
  };
}
