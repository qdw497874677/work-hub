import { useBlocker } from "@tanstack/react-router";

import { requestConfirmDialog } from "../../confirmDialog";

export function useBotDraftGuard(dirty: boolean, prompt: string) {
  useBlocker({
    shouldBlockFn: async () =>
      dirty &&
      !(await (requestConfirmDialog(prompt, { variant: "destructive" }) ?? Promise.resolve(false))),
    enableBeforeUnload: () => dirty,
  });
}
