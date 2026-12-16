import type { BotRoomId, BotWorkId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { serverEnvironment } from "../../state/server";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { botEnvironment } from "../../state/bots";
import { useAtomCommand } from "../../state/use-atom-command";
import { useLiveScreen } from "./useLiveScreen";
const { commands } = botEnvironment;

export function Attention({
  environmentId,
  snapshot,
  openThread,
  openWork,
  openRoom,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: import("@t3tools/contracts").BotAttentionSnapshot;
  readonly openThread: (id: ThreadId) => void;
  readonly openWork: (id: BotWorkId) => void;
  readonly openRoom: (id: BotRoomId) => void;
}) {
  const gt = useGT();
  const canDecide = useAtomValue(commands.decideOffer.permissionAtom(environmentId));
  const decide = useAtomCommand(commands.decideOffer, { reportFailure: false });
  const schedules = useAtomValue(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const lock = useRef(false);
  const live = useLiveScreen();
  async function decision(input: import("@t3tools/contracts").BotOfferDecision) {
    if (!live.current || lock.current || !canDecide) return;
    lock.current = true;
    setBusy(true);
    setError(false);
    const result = await decide({ environmentId, input });
    if (!live.current) return;
    setError(!AsyncResult.isSuccess(result));
    setBusy(false);
    lock.current = false;
  }
  return (
    <View className="gap-3">
      <Text className="text-lg font-t3-medium text-foreground">{gt`Needs you`}</Text>
      {snapshot.waitingItems.map((item) => (
        <ListActionRow
          key={item.id}
          label={item.title}
          description={item.waitingReason ?? gt`Waiting for you`}
          onPress={() => openWork(item.id)}
        />
      ))}
      {(snapshot.reviews ?? []).map((item) => (
        <ListActionRow
          key={item.workId}
          label={item.title}
          description={gt`Result to review`}
          onPress={() => openWork(item.workId)}
        />
      ))}
      {snapshot.pausedRoots.map((item) => (
        <ListActionRow
          key={item.id}
          label={item.roomName}
          description={item.reason ?? gt`Paused`}
          onPress={() => openRoom(item.roomId)}
        />
      ))}
      {(snapshot.scheduleReviews ?? []).map((review) => (
        <View key={review.receipt} className="gap-2 rounded-xl bg-grouped-card p-4">
          <Text className="font-t3-medium text-foreground">{review.title}</Text>
          <Text className="text-foreground-muted">
            {gt`Bot`}: {review.botId} · {gt`Source`}: {review.sourceThreadId}
          </Text>
          <Text className="text-foreground">
            {review.type === "missed_run"
              ? `${review.slotAt}\n${review.prompt}\n${review.action ?? ""}\n${review.resultThreadId ?? ""}`
              : review.text}
          </Text>
          <Button label={gt`Open source`} onPress={() => openThread(review.sourceThreadId)} />
          <View className="flex-row flex-wrap gap-2">
            <Button
              label={review.type === "missed_run" ? gt`Run missed` : gt`Save draft`}
              disabled={!canDecide || busy}
              onPress={() =>
                void decision({
                  receipt: review.receipt,
                  sourceThreadId: review.sourceThreadId,
                  botId: review.botId,
                  decision: review.type === "missed_run" ? "run_missed" : "save_draft",
                })
              }
            />
            <Button
              label={review.type === "missed_run" ? gt`Skip` : gt`Discard`}
              disabled={!canDecide || busy}
              onPress={() =>
                void decision({
                  receipt: review.receipt,
                  sourceThreadId: review.sourceThreadId,
                  botId: review.botId,
                  decision: review.type === "missed_run" ? "skip_missed" : "discard_draft",
                })
              }
            />
          </View>
        </View>
      ))}
      {(snapshot.offers ?? []).map((offer) => (
        <View key={offer.receipt} className="gap-2 rounded-xl bg-grouped-card p-4">
          <Text className="font-t3-medium text-foreground">
            {offer.type === "ask_bot"
              ? gt`Ask Bot`
              : offer.type === "propose_bot"
                ? gt`Propose Bot`
                : offer.type === "create_schedule"
                  ? gt`Create schedule`
                  : gt`Propose memory`}{" "}
            · @{offer.handle}
          </Text>
          <Text className="text-foreground">
            {offer.type === "propose_bot"
              ? `${offer.displayName}\n${offer.purpose}`
              : offer.type === "create_schedule"
                ? `${offer.title}\n${offer.prompt}`
                : offer.text}
          </Text>
          {offer.type === "create_schedule" ? (
            <View className="gap-1">
              <Text className="text-foreground">
                {gt`Model`}: {offer.modelSelection.instanceId} · {offer.modelSelection.model}
              </Text>
              <Text className="text-foreground">
                {gt`Permission`}: {offer.runtimeMode}
              </Text>
              <Text className="text-foreground">
                {gt`Schedule`}:{" "}
                {offer.schedule.type === "interval"
                  ? gt`Every ${{ minutes: offer.schedule.everyMs / 60000 }} minutes`
                  : offer.schedule.type === "once"
                    ? offer.schedule.runAt
                    : offer.schedule.type === "fixed_time"
                      ? `${offer.schedule.timeOfDay} · ${offer.schedule.weekdays?.join(", ") ?? gt`Every day`} · ${AsyncResult.isSuccess(schedules) ? (schedules.value.timeZone ?? gt`Time zone unavailable`) : gt`Time zone unavailable`}`
                      : gt`On webhook`}
              </Text>
              <Text className="text-foreground">
                {gt`Run in`}:{" "}
                {offer.target.type === "current_home"
                  ? gt`Bot's current Home chat`
                  : offer.target.threadId}
              </Text>
              <Text className="text-foreground">
                {gt`Send result to`}: {offer.resultTarget?.threadId ?? gt`No separate destination`}
              </Text>
              <Text className="text-foreground">
                {offer.enabled && offer.source !== "template_import"
                  ? gt`Create enabled`
                  : gt`Create paused`}
              </Text>
            </View>
          ) : null}
          <Button label={gt`Open source`} onPress={() => openThread(offer.sourceThreadId)} />
          {offer.type === "propose_bot" ||
          (offer.type === "create_schedule" && offer.schedule.type === "webhook") ? (
            <Text className="text-foreground-muted">{gt`Approve on desktop`}</Text>
          ) : (
            <Button
              label={gt`Approve`}
              disabled={!canDecide || busy}
              onPress={() =>
                void decision({
                  receipt: offer.receipt,
                  sourceThreadId: offer.sourceThreadId,
                  botId: offer.botId,
                  decision:
                    offer.type === "ask_bot"
                      ? "send"
                      : offer.type === "create_schedule"
                        ? "schedule"
                        : "remember",
                })
              }
            />
          )}
          <Button
            label={gt`Reject`}
            disabled={!canDecide || busy}
            onPress={() =>
              void decision({
                receipt: offer.receipt,
                sourceThreadId: offer.sourceThreadId,
                decision: "reject",
              })
            }
          />
        </View>
      ))}
      {snapshot.failures.map((failure) => (
        <ListActionRow
          key={
            failure.kind === "work"
              ? `work-${failure.workId}`
              : failure.kind === "schedule"
                ? `schedule-${failure.messageId}`
                : `${failure.kind}-${failure.id}`
          }
          label={
            failure.kind === "work" || failure.kind === "answer"
              ? failure.title
              : gt`Needs attention`
          }
          description={
            failure.kind === "action" || failure.kind === "answer" ? failure.detail : failure.reason
          }
          onPress={() => {
            if (failure.kind === "work" || failure.kind === "answer") openWork(failure.workId);
            else openThread(failure.sourceThreadId);
          }}
        />
      ))}
      {error ? (
        <Text className="text-danger-foreground">{gt`The action could not be completed. Try again.`}</Text>
      ) : null}
    </View>
  );
}
