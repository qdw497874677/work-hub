import { isDeliveredProviderTurn, type OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import type { ProviderSwitchHistoryItem } from "./ProjectionStore.ts";

export function recoverableHistoryItem(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
) {
  const deliveredAttemptIds = new Set(
    projection.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
  );
  const droppedImMessageIds = new Set(
    projection.runs
      .filter(
        (run) =>
          run.userMessageId.startsWith("bot-im:") &&
          (run.status === "failed" || run.status === "interrupted" || run.status === "cancelled") &&
          !deliveredAttemptIds.has(run.activeAttemptId),
      )
      .map((run) => run.userMessageId),
  );
  return (item: ProviderSwitchHistoryItem) =>
    !("type" in item) || item.type !== "user_message" || !droppedImMessageIds.has(item.messageId);
}
