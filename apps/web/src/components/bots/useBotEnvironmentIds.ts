import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentPresentations, environmentSummaries } from "../../state/presentation";
import { useEnvironmentsWithScope } from "../../state/session";

const botEnvironmentIdsAtom = Atom.make((get) => {
  const connected = get(environmentSummaries.connectedEnvironmentIdsAtom);
  const configs = get(environmentPresentations.serverConfigsAtom);
  const targets = get(environmentPresentations.presentationsAtom);
  return connected.filter((id) => {
    const target = targets.get(id)?.entry.target;
    return (
      target &&
      target._tag !== "PersonalClusterConnectionTarget" &&
      configs.get(id)?.settings.botsEnabled === true
    );
  });
});

export function useBotEnvironmentIds() {
  const ids = useAtomValue(botEnvironmentIdsAtom);
  const allowed = useEnvironmentsWithScope(
    ids.map((environmentId) => ({ environmentId })),
    AuthOrchestrationReadScope,
  );
  return ids.filter((id) => allowed.has(id));
}
