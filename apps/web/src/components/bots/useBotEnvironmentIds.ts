import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import { environmentPresentations, environmentSummaries } from "../../state/presentation";

const botEnvironmentIdsAtom = Atom.make((get) => {
  const connected = get(environmentSummaries.connectedEnvironmentIdsAtom);
  const configs = get(environmentPresentations.serverConfigsAtom);
  return connected.filter((id) => configs.get(id)?.settings.botsEnabled === true);
});

export function useBotEnvironmentIds() {
  return useAtomValue(botEnvironmentIdsAtom);
}
