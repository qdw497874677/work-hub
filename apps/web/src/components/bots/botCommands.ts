import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { createBotEnvironmentAtoms } from "@t3tools/client-runtime/state/bots";
import { type AtomCommand } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { useContext } from "react";
import { connectionAtomRuntime } from "~/connection/runtime";

const { commands, watchAtom } = createBotEnvironmentAtoms(connectionAtomRuntime);
const {
  list,
  archived,
  archive,
  coordination,
  coordinate,
  detail,
  create,
  update,
  setPolicy,
  emergencyStop,
  remote,
  tidy,
  messaging,
  dismissInspection,
  acceptWork,
  remove,
  chat,
  readHome,
  saveHome,
  setGrant,
  rooms,
  room,
  saveGroup,
  createRoom,
  post,
  stopRoom,
  resolveRoot,
  listWork,
  activeWorkers,
  threadBindings,
  attentionFailures,
  decideOffer,
  getWork,
  createWork,
  updateWork,
  dispatchWork,
  instructWork,
  stopWork,
} = commands;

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
    canRemote: useAtomValue(remote.permissionAtom(environmentId)),
    canTidy: useAtomValue(tidy.permissionAtom(environmentId)),
    canMessaging: useAtomValue(messaging.permissionAtom(environmentId)),
    canDismissInspection: useAtomValue(dismissInspection.permissionAtom(environmentId)),
    canAcceptWork: useAtomValue(acceptWork.permissionAtom(environmentId)),
    setPolicy: invoke(registry, environmentId, setPolicy),
    emergencyStop: invoke(registry, environmentId, emergencyStop),
    remote: invoke(registry, environmentId, remote),
    tidy: invoke(registry, environmentId, tidy),
    messaging: invoke(registry, environmentId, messaging),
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
