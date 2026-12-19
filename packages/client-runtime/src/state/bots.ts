import {
  type CommandId,
  type EnvironmentId,
  type ScheduledTask,
  WS_METHODS,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { subscribe } from "../rpc/index.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  followStreamInEnvironment,
} from "./runtime.ts";

export function createBotEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcCommand(runtime, {
    label: "bots:list",
    tag: WS_METHODS.botsList,
  });
  const archived = createEnvironmentRpcCommand(runtime, {
    label: "bots:archived",
    tag: WS_METHODS.botsArchived,
  });
  const archive = createEnvironmentRpcCommand(runtime, {
    label: "bots:archive",
    tag: WS_METHODS.botsArchive,
  });
  const coordination = createEnvironmentRpcCommand(runtime, {
    label: "bots:coordination",
    tag: WS_METHODS.botsCoordination,
  });
  const coordinate = createEnvironmentRpcCommand(runtime, {
    label: "bots:coordinate",
    tag: WS_METHODS.botsCoordinate,
  });
  const detail = createEnvironmentRpcCommand(runtime, {
    label: "bots:detail",
    tag: WS_METHODS.botsDetail,
  });
  const create = createEnvironmentRpcCommand(runtime, {
    label: "bots:create",
    tag: WS_METHODS.botsCreate,
  });
  const update = createEnvironmentRpcCommand(runtime, {
    label: "bots:update",
    tag: WS_METHODS.botsUpdate,
  });
  const setPolicy = createEnvironmentRpcCommand(runtime, {
    label: "bots:set-policy",
    tag: WS_METHODS.botsSetPolicy,
  });
  const emergencyStop = createEnvironmentRpcCommand(runtime, {
    label: "bots:emergency-stop",
    tag: WS_METHODS.botsEmergencyStop,
  });
  const remote = createEnvironmentRpcCommand(runtime, {
    label: "bots:remote",
    tag: WS_METHODS.botsRemote,
  });
  const tidy = createEnvironmentRpcCommand(runtime, {
    label: "bots:tidy",
    tag: WS_METHODS.botsTidy,
  });
  const messaging = createEnvironmentRpcCommand(runtime, {
    label: "bots:messaging",
    tag: WS_METHODS.botsMessaging,
  });
  const dismissInspection = createEnvironmentRpcCommand(runtime, {
    label: "bots:dismiss-inspection",
    tag: WS_METHODS.botsDismissInspection,
  });
  const acceptWork = createEnvironmentRpcCommand(runtime, {
    label: "bots:accept-work",
    tag: WS_METHODS.botsAcceptWork,
  });
  const remove = createEnvironmentRpcCommand(runtime, {
    label: "bots:remove",
    tag: WS_METHODS.botsRemove,
  });
  const chat = createEnvironmentRpcCommand(runtime, {
    label: "bots:chat",
    tag: WS_METHODS.botsChat,
  });
  const readHome = createEnvironmentRpcCommand(runtime, {
    label: "bots:read-home",
    tag: WS_METHODS.botsReadHome,
  });
  const saveHome = createEnvironmentRpcCommand(runtime, {
    label: "bots:save-home",
    tag: WS_METHODS.botsSaveHome,
  });
  const setGrant = createEnvironmentRpcCommand(runtime, {
    label: "bots:set-grant",
    tag: WS_METHODS.botsSetGrant,
  });
  const rooms = createEnvironmentRpcCommand(runtime, {
    label: "bots:rooms",
    tag: WS_METHODS.botsRooms,
  });
  const room = createEnvironmentRpcCommand(runtime, {
    label: "bots:room",
    tag: WS_METHODS.botsRoom,
  });
  const saveGroup = createEnvironmentRpcCommand(runtime, {
    label: "bots:save-group",
    tag: WS_METHODS.botsSaveGroup,
  });
  const createRoom = createEnvironmentRpcCommand(runtime, {
    label: "bots:create-room",
    tag: WS_METHODS.botsCreateRoom,
  });
  const post = createEnvironmentRpcCommand(runtime, {
    label: "bots:post",
    tag: WS_METHODS.botsPost,
  });
  const stopRoom = createEnvironmentRpcCommand(runtime, {
    label: "bots:stop-room",
    tag: WS_METHODS.botsStopRoom,
  });
  const resolveRoot = createEnvironmentRpcCommand(runtime, {
    label: "bots:resolve-root",
    tag: WS_METHODS.botsResolveRoot,
  });
  const listWork = createEnvironmentRpcCommand(runtime, {
    label: "bots:list-work",
    tag: WS_METHODS.botsListWork,
  });
  const activeWorkers = createEnvironmentRpcCommand(runtime, {
    label: "bots:active-workers",
    tag: WS_METHODS.botsActiveWorkers,
  });
  const threadBindings = createEnvironmentRpcCommand(runtime, {
    label: "bots:thread-bindings",
    tag: WS_METHODS.botsThreadBindings,
  });
  const attentionFailures = createEnvironmentRpcCommand(runtime, {
    label: "bots:attention-failures",
    tag: WS_METHODS.botsAttentionFailures,
  });
  const decideOffer = createEnvironmentRpcCommand(runtime, {
    label: "bots:decide-offer",
    tag: WS_METHODS.botsDecideOffer,
  });
  const getWork = createEnvironmentRpcCommand(runtime, {
    label: "bots:get-work",
    tag: WS_METHODS.botsGetWork,
  });
  const createWork = createEnvironmentRpcCommand(runtime, {
    label: "bots:create-work",
    tag: WS_METHODS.botsCreateWork,
  });
  const updateWork = createEnvironmentRpcCommand(runtime, {
    label: "bots:update-work",
    tag: WS_METHODS.botsUpdateWork,
  });
  const dispatchWork = createEnvironmentRpcCommand(runtime, {
    label: "bots:dispatch-work",
    tag: WS_METHODS.botsDispatchWork,
  });
  const instructWork = createEnvironmentRpcCommand(runtime, {
    label: "bots:instruct-work",
    tag: WS_METHODS.botsInstructWork,
  });
  const stopWork = createEnvironmentRpcCommand(runtime, {
    label: "bots:stop-work",
    tag: WS_METHODS.botsStopWork,
  });

  const watchAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(followStreamInEnvironment(environmentId, subscribe(WS_METHODS.botsWatch, {}))),
  );
  const refreshTrigger = ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
    watchAtom(environmentId);
  return {
    commands: {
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
    },
    queries: {
      list: createEnvironmentRpcQueryAtomFamily(runtime, {
        label: "bots:query:list",
        tag: WS_METHODS.botsList,
        refreshTrigger,
      }),
      detail: createEnvironmentRpcQueryAtomFamily(runtime, {
        label: "bots:query:detail",
        tag: WS_METHODS.botsDetail,
        refreshTrigger,
      }),
      rooms: createEnvironmentRpcQueryAtomFamily(runtime, {
        label: "bots:query:rooms",
        tag: WS_METHODS.botsRooms,
        refreshTrigger,
      }),
      room: createEnvironmentRpcQueryAtomFamily(runtime, {
        label: "bots:query:room",
        tag: WS_METHODS.botsRoom,
        refreshTrigger,
      }),
      listWork: createEnvironmentRpcQueryAtomFamily(runtime, {
        label: "bots:query:listWork",
        tag: WS_METHODS.botsListWork,
        refreshTrigger,
      }),
      getWork: createEnvironmentRpcQueryAtomFamily(runtime, {
        label: "bots:query:getWork",
        tag: WS_METHODS.botsGetWork,
        refreshTrigger,
      }),
      activeWorkers: createEnvironmentRpcQueryAtomFamily(runtime, {
        label: "bots:query:activeWorkers",
        tag: WS_METHODS.botsActiveWorkers,
        refreshTrigger,
      }),
      threadBindings: createEnvironmentRpcQueryAtomFamily(runtime, {
        label: "bots:query:threadBindings",
        tag: WS_METHODS.botsThreadBindings,
        refreshTrigger,
      }),
      attentionFailures: createEnvironmentRpcQueryAtomFamily(runtime, {
        label: "bots:query:attentionFailures",
        tag: WS_METHODS.botsAttentionFailures,
        refreshTrigger,
      }),
    },
    watchAtom,
  };
}

export function createBotCommandIdCache(mint: () => CommandId) {
  const entries = new Map<string, Map<string | undefined, CommandId>>();
  return {
    forInput(action: string, input: unknown): CommandId {
      const intent =
        input !== null && typeof input === "object" && !Array.isArray(input)
          ? Object.fromEntries(Object.entries(input).filter(([name]) => name !== "commandId"))
          : input;
      const key = JSON.stringify(intent, (_name, value: unknown) => {
        if (value !== null && typeof value === "object" && !Array.isArray(value)) {
          return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
        }
        return value;
      });
      const actionEntries = entries.get(action) ?? new Map<string | undefined, CommandId>();
      const previous = actionEntries.get(key);
      if (previous !== undefined) return previous;
      const id = mint();
      actionEntries.set(key, id);
      entries.set(action, actionEntries);
      return id;
    },
    clear(action: string, acknowledgedId: string): void {
      const pending = entries.get(action);
      if (!pending) return;
      for (const [intent, id] of pending) {
        if (id !== acknowledgedId) continue;
        pending.delete(intent);
        if (!pending.size) entries.delete(action);
        return;
      }
    },
  };
}

export function requiresBotScheduleEditor(task: ScheduledTask | null | undefined): boolean {
  return (
    task != null &&
    (task.schedule.type === "work_accepted" ||
      task.botSchedule?.action != null ||
      task.botSchedule?.missedRunPolicy != null)
  );
}

export function canRunScheduleManually(task: ScheduledTask): boolean {
  return (
    task.schedule.type !== "webhook" &&
    task.schedule.type !== "work_accepted" &&
    task.botSchedule?.action !== "auto_save_memory"
  );
}

export function canToggleScheduleOutsideEditor(task: ScheduledTask): boolean {
  return task.enabled || task.botSchedule?.action !== "auto_save_memory";
}
