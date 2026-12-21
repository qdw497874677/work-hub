import {
  AuthOrchestrationOperateScope,
  type BotProfile,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  FULL_ACCESS_OVERRIDE_QUESTION,
  PUSH_HOOKS_APPROVAL_QUESTION,
  fullAccessOverrideExplanation,
} from "@t3tools/client-runtime/state/thread-requests";
import { useRef, useState } from "react";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useQuietThreadProjection } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { ComposerPendingApprovalActions } from "../chat/ComposerPendingApprovalActions";
import { ComposerPendingUserInputPanel } from "../chat/ComposerPendingUserInputPanel";
import { PushHooksApprovalDetails } from "../chat/PushHooksApprovalDetails";
import {
  usePendingThreadRequests,
  usePendingUserInputDraft,
} from "../chat/usePendingThreadRequests";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

export function BotRequestCard({
  threadRef,
  bots,
  title,
}: {
  threadRef: ScopedThreadRef;
  bots: readonly BotProfile[];
  title: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const promptRef = useRef("");
  const composerRef = useRef(null);
  const [error, setError] = useState<string | null>(null);
  const requests = usePendingThreadRequests({
    environmentId: threadRef.environmentId,
    activeThreadId: threadRef.threadId,
    serverProjection: projection,
    supportsQuestionAttachments: false,
    composerDraftTarget: threadRef,
    setComposerDraftPrompt: (target, prompt) =>
      useComposerDraftStore.getState().setPrompt(target, prompt),
    promptRef,
    composerRef,
    setThreadError: (_threadId, message) => setError(message),
  });
  const draft = usePendingUserInputDraft({
    environmentId: threadRef.environmentId,
    activeThreadId: threadRef.threadId,
    activePendingUserInput: requests.activePendingUserInput,
    supportsQuestionAttachments: false,
  });
  const question = draft.activePendingProgress?.activeQuestion;
  return (
    <article className="space-y-3 rounded-lg border border-border p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="font-medium">{title}</p>
          {bots.length ? (
            <p className="text-sm text-muted-foreground">
              {bots.map((bot) => bot.displayName).join(", ")}
            </p>
          ) : null}
          <p className="text-sm text-muted-foreground">
            <T>Conversation request</T>
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void navigate({ to: "/$environmentId/$threadId", params: threadRef })}
        >
          <T>Open conversation</T>
        </Button>
      </div>
      {!projection ? (
        <p className="text-sm text-muted-foreground">
          <T>Loading…</T>
        </p>
      ) : null}
      {requests.pendingApprovals.map((approval) => (
        <div key={approval.requestId} className="space-y-2 text-sm">
          <p className="font-medium break-words">
            {approval.pushHooks
              ? m(PUSH_HOOKS_APPROVAL_QUESTION)
              : approval.detail || gt`Waiting for approval`}
          </p>
          {approval.pushHooks ? <PushHooksApprovalDetails pushHooks={approval.pushHooks} /> : null}
          {approval.fullAccessOverride ? (
            <p className="text-muted-foreground">
              {m(FULL_ACCESS_OVERRIDE_QUESTION)}{" "}
              {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
            </p>
          ) : null}
          {approval.reason ? (
            <p className="whitespace-pre-wrap text-muted-foreground">{approval.reason}</p>
          ) : null}
          {approval.appName ? <p className="text-muted-foreground">{approval.appName}</p> : null}
          {approval.responseCapability === "live" ? (
            <div className="flex flex-wrap gap-2">
              <ComposerPendingApprovalActions
                environmentId={threadRef.environmentId}
                requestId={approval.requestId}
                options={approval.options}
                canRespond
                disabled={!canOperate}
                isResponding={requests.respondingRequestIds.includes(approval.requestId)}
                onRespondToApproval={requests.onRespondToApproval}
              />
            </div>
          ) : (
            <p className="text-warning">
              <T>Provider process is gone. Interrupt or restart the run to respond.</T>
            </p>
          )}
        </div>
      ))}
      {requests.activePendingUserInput ? (
        <BackgroundThreadContext.Provider value>
          <div className="space-y-3">
            <ComposerPendingUserInputPanel
              pendingUserInputs={requests.pendingUserInputs}
              cwd={undefined}
              threadRef={threadRef}
              disabled={
                !canOperate ||
                requests.activePendingUserInput.responseCapability === "not_resumable"
              }
              respondingRequestIds={
                requests.activePendingIsResponding
                  ? [requests.activePendingUserInput.requestId]
                  : []
              }
              answers={draft.activePendingDraftAnswers}
              questionIndex={draft.activePendingQuestionIndex}
              onToggleOption={requests.onSelectActivePendingUserInputOption}
              onAdvance={requests.onAdvanceActivePendingUserInput}
              onDismiss={requests.onDismissUserInput}
            />
            {requests.activePendingUserInput.responseCapability === "not_resumable" ? (
              <p className="text-sm text-warning">
                <T>Provider process is gone. Interrupt or restart the run to respond.</T>
              </p>
            ) : null}
            {question?.allowCustomAnswer !== false ? (
              <Textarea
                aria-label={gt`Your answer`}
                value={draft.activePendingProgress?.customAnswer ?? ""}
                disabled={!canOperate || requests.activePendingIsResponding}
                onChange={(event) =>
                  question &&
                  requests.onChangeActivePendingUserInputCustomAnswer(
                    question.id,
                    event.target.value,
                  )
                }
              />
            ) : null}
            <div className="flex flex-wrap gap-2">
              {draft.activePendingQuestionIndex > 0 ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={requests.onPreviousActivePendingUserInputQuestion}
                >
                  <T>Previous</T>
                </Button>
              ) : null}
              <Button
                size="sm"
                disabled={
                  !canOperate ||
                  requests.activePendingIsResponding ||
                  !draft.activePendingProgress?.canAdvance ||
                  (draft.activePendingProgress.isLastQuestion &&
                    !draft.activePendingProgress.isComplete)
                }
                onClick={requests.onAdvanceActivePendingUserInput}
              >
                {draft.activePendingProgress?.isLastQuestion ? <T>Submit answer</T> : <T>Next</T>}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              <T>To add attachments, open the conversation.</T>
            </p>
          </div>
        </BackgroundThreadContext.Provider>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </article>
  );
}
