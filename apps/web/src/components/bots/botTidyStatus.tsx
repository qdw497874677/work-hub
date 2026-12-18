import type { BotDetail } from "@t3tools/contracts";
import { useGT } from "gt-react";

export function useBotTidyLabels() {
  const gt = useGT();
  return {
    off: gt`Not configured`,
    manual: gt`Manual`,
    review: gt`Automatic, then review`,
    auto: gt`Fully automatic`,
    paused: gt`Schedule paused`,
    expired: gt`Permission no longer valid`,
  } satisfies Record<NonNullable<BotDetail["tidyStatus"]>, string>;
}
