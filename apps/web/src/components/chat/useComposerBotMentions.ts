import type { BotProfile, EnvironmentId } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { useBotCommands } from "../bots/botCommands";

export function useComposerBotMentions(environmentId: EnvironmentId | null) {
  const commands = useBotCommands(environmentId);
  const [result, setResult] = useState<{
    environmentId: EnvironmentId;
    bots: readonly BotProfile[];
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- load the current directory only while the mention menu is open
  useEffect(() => {
    if (environmentId === null) return;
    let active = true;
    void commands.list().then(
      (bots) => {
        if (active) setResult({ environmentId, bots });
      },
      () => {
        if (active) setResult({ environmentId, bots: [] });
      },
    );
    return () => {
      active = false;
    };
  }, [commands, environmentId]);

  return result?.environmentId === environmentId ? result.bots : [];
}
