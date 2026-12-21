import * as Schema from "effect/Schema";
import { GitPreparePullRequestThreadInput, GitRunStackedActionInput } from "./git.ts";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthStandardClientScopes,
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  mcpClientScopes,
} from "./auth.ts";
import { PeerLinkLinkPairingInput } from "./peerLink.ts";
import {
  PersonalClusterSetEnabledInput,
  PersonalClusterWebProjectsInput,
  personalClusterOperationScopes,
} from "./personalCluster.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS } from "./rpc.ts";

/** Incremental client enforcement; the server still authorizes every request. */
export const CLIENT_GUARDED_RPC_SCOPES = {
  [WS_METHODS.toolsUpdateLibrary]: AuthSettingsWriteScope,
  [WS_METHODS.toolsManagePackage]: AuthProvidersManageScope,
  [WS_METHODS.botsCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsDecideOffer]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsSetPolicy]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsEmergencyStop]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsRemote]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsTidy]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsMessaging]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsDismissInspection]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsAcceptWork]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsArchive]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsCoordinate]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsRemove]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsChat]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsReadHome]: AuthFilesystemReadScope,
  [WS_METHODS.botsSaveHome]: AuthFilesystemWriteScope,
  [WS_METHODS.botsSetGrant]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsSaveGroup]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsCreateRoom]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsPost]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsStopRoom]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsResolveRoot]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsCreateWork]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsUpdateWork]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsDispatchWork]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsInstructWork]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsStopWork]: AuthOrchestrationOperateScope,
  [WS_METHODS.providerAuthRemoveMethod]: AuthProvidersManageScope,
  // An MCP sign-in stores a credential for the agent, as an account sign-in does.
  [WS_METHODS.providerMcpSignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignOut]: AuthProvidersManageScope,
  [WS_METHODS.providerMcpSignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.previewClose]: AuthPreviewOperateScope,
  // Stopping a server signals its processes, as closing a terminal does.
  [WS_METHODS.previewStopLocalServer]: AuthTerminalOperateScope,
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  // Restarts the server, as an update does.
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCheckOtlpEndpoint]: AuthSettingsWriteScope,
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
  // The agent's commands can read the stored key, as they can read what a sent message names.
  [WS_METHODS.secretsStorePasted]: AuthOrchestrationOperateScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsRunAction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdateComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSubmitReview]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsReplyToThread]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetThreadResolution]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetReaction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetFilesViewed]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsRequestReviewers]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetLabels]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesCreate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesComment]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesSetState]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesReact]: AuthSourceControlWriteScope,
  // A tracker credential and a project's binding are settings, saved under the same grant.
  [WS_METHODS.issueTrackersConnect]: AuthSettingsWriteScope,
  [WS_METHODS.issueTrackersBindProject]: AuthSettingsWriteScope,
  // Writing a guide runs a model on this environment's providers, which reading one does not.
  [WS_METHODS.pullRequestsGenerateReviewGuide]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsCreateFromThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadsMoveWorkspace]: AuthOrchestrationOperateScope,
  [WS_METHODS.sourceControlCloneRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlPublishRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlStar]: AuthSourceControlWriteScope,
  // Signing in replaces the server's GitHub credential, as saving a token in Settings does.
  [WS_METHODS.sourceControlSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInWait]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInCancel]: AuthSettingsWriteScope,
  [WS_METHODS.projectCloneStart]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneCancel]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneRetry]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsPull]: AuthSourceControlWriteScope,
  [WS_METHODS.gitRunStackedAction]: AuthSourceControlWriteScope,
  [WS_METHODS.gitPreparePullRequestThread]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsRemoveWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.workspaceAddTaskFolderRepository]: AuthSourceControlWriteScope,
  // The server runs an approved layout command: approving one is running code there, as a terminal does.
  [WS_METHODS.workspaceApproveLayoutCommands]: AuthTerminalOperateScope,
  [WS_METHODS.vcsCreateRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsSwitchRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsInit]: AuthSourceControlWriteScope,

  // Starts an agent session on this environment that can read its logs and database.
  [WS_METHODS.serverPrepareTriage]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.homeWidgetsDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.homeWidgetsApplyEdits]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRunNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRotateWebhookToken]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: AuthOrchestrationOperateScope,
  // An answer, a resume and a cancel each decide what a run's agents do next.
  [WS_METHODS.workflowsAnswer]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsResume]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsCancel]: AuthOrchestrationOperateScope,
  // The server runs this file: saving it is running code there, as a terminal does.
  [WS_METHODS.workflowsSaveDefinition]: AuthTerminalOperateScope,
  [WS_METHODS.workflowsDeleteDefinition]: AuthTerminalOperateScope,
  // Force stop kills agent processes, as Stop on a terminal does.
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: AuthOrchestrationOperateScope,
  // A guest link hands thread access to someone outside, like a pairing link.
  [WS_METHODS.guestShareCreate]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksLink]: AuthAccessWriteScope,
  [WS_METHODS.personalClusterSetEnabled]: AuthAccessWriteScope,
  [WS_METHODS.personalClusterEnroll]: AuthAccessWriteScope,
  [WS_METHODS.personalClusterJoin]: AuthAccessWriteScope,
  [WS_METHODS.personalClusterConsent]: AuthAccessWriteScope,
  [WS_METHODS.personalClusterMembers]: AuthAccessReadScope,
  [WS_METHODS.personalClusterWebAccess]: AuthAccessWriteScope,
  [WS_METHODS.personalClusterWebProjects]: AuthOrchestrationReadScope,
  [WS_METHODS.peerLinksUnlink]: AuthAccessWriteScope,
  // A link lets every agent here reach the other environment: Settings' bar.
  [WS_METHODS.peerLinksAnswerRequest]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairClient]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairLink]: AuthAccessWriteScope,
  // Moving a thread ends its work here and starts it on the linked environment.
  [WS_METHODS.threadHandoffStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffAdopt]: AuthOrchestrationOperateScope,
  // Send stores and sends a report from a thread's turn: the bar of running that thread.
  [WS_METHODS.agentFeedbackAnswerRequest]: AuthOrchestrationOperateScope,
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);
const decodeStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);
const decodeLinkPairing = Schema.decodeUnknownSync(PeerLinkLinkPairingInput);
const decodePersonalClusterSetEnabled = Schema.decodeUnknownSync(PersonalClusterSetEnabledInput);
const decodePersonalClusterWebProjects = Schema.decodeUnknownSync(PersonalClusterWebProjectsInput);

export function clientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  if (
    method === WS_METHODS.toolsManagePackage ||
    method === WS_METHODS.botsDecideOffer ||
    method === WS_METHODS.botsSetPolicy ||
    method === WS_METHODS.botsEmergencyStop ||
    method === WS_METHODS.botsRemote ||
    method === WS_METHODS.botsTidy ||
    method === WS_METHODS.botsMessaging ||
    method === WS_METHODS.botsDismissInspection ||
    method === WS_METHODS.botsAcceptWork ||
    method === WS_METHODS.botsArchive ||
    method === WS_METHODS.botsCoordinate
  )
    return AuthStandardClientScopes;
  if (
    method === WS_METHODS.scheduledTasksUpsert &&
    typeof input === "object" &&
    input !== null &&
    (("expectedBotTrigger" in input && input.expectedBotTrigger === "work_accepted") ||
      ("confirmAutomaticMemory" in input && input.confirmAutomaticMemory === true) ||
      ("expectedBotEnabled" in input && input.expectedBotEnabled !== undefined) ||
      ("expectedBotOptions" in input && input.expectedBotOptions !== undefined) ||
      ("botSchedule" in input &&
        typeof input.botSchedule === "object" &&
        input.botSchedule !== null &&
        ("missedRunPolicy" in input.botSchedule || "action" in input.botSchedule)) ||
      ("schedule" in input &&
        typeof input.schedule === "object" &&
        input.schedule !== null &&
        "type" in input.schedule &&
        input.schedule.type === "work_accepted"))
  )
    return AuthStandardClientScopes;
  if (
    method === WS_METHODS.botsDispatchWork &&
    typeof input === "object" &&
    input !== null &&
    "modelSelection" in input &&
    input.modelSelection !== undefined
  )
    return AuthStandardClientScopes;
  if (method === WS_METHODS.toolsUpdateLibrary)
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  if (
    method === WS_METHODS.personalClusterJoin ||
    method === WS_METHODS.personalClusterEnroll ||
    method === WS_METHODS.personalClusterWebAccess
  )
    return AuthStandardClientScopes;
  if (method === WS_METHODS.personalClusterWebProjects && input !== undefined) {
    return personalClusterOperationScopes(decodePersonalClusterWebProjects(input).operation);
  }
  // Enabling can establish connections with the network's full standard privileges.
  if (method === WS_METHODS.personalClusterSetEnabled && input !== undefined) {
    const { enabled } = decodePersonalClusterSetEnabled(input);
    return enabled
      ? [
          AuthAccessWriteScope,
          ...AuthStandardClientScopes.filter((scope) => scope !== AuthAccessWriteScope),
        ]
      : [AuthAccessWriteScope];
  }
  if (method === WS_METHODS.botsReadHome)
    return [AuthFilesystemReadScope, AuthOrchestrationReadScope];
  if (method === WS_METHODS.botsSaveHome)
    return [AuthFilesystemWriteScope, AuthOrchestrationOperateScope];
  if (method === WS_METHODS.gitPreparePullRequestThread && input !== undefined) {
    const payload = decodePrepareThread(input);
    if (payload.mode === "worktree" && payload.threadId !== undefined)
      return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (method === WS_METHODS.gitRunStackedAction && input !== undefined) {
    const payload = decodeStackedAction(input);
    if (
      payload.threadId !== undefined &&
      (payload.action === "create_pr" || payload.action === "commit_push_pr")
    )
      return [AuthSourceControlWriteScope, AuthOrchestrationReadScope];
  }
  // Handing out access takes holding it: the caller gets back a credential it can spend itself.
  if (method === WS_METHODS.peerLinksPairLink && input !== undefined) {
    const held = mcpClientScopes(decodeLinkPairing(input).access);
    return [AuthAccessWriteScope, ...held];
  }
  if (method === WS_METHODS.guestShareCreate) {
    return [AuthAccessWriteScope, AuthOrchestrationReadScope];
  }
  // Checking a secret source resolves a caller-named reference and applies it to providers.
  if (method === WS_METHODS.serverCheckSecretSource) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
