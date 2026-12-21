import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  formatDatabaseMigrationProgress,
} from "@t3tools/shared/databaseMigrationLog";
import {
  reconciledV2PreviewHistory,
  reconcileV2PreviewMigration,
} from "./reconcileV2PreviewMigration.ts";

const migrationEntries = [
  [1, "OrchestrationEvents", () => import("./Migrations/001_OrchestrationEvents.ts")],
  [
    2,
    "OrchestrationCommandReceipts",
    () => import("./Migrations/002_OrchestrationCommandReceipts.ts"),
  ],
  [3, "CheckpointDiffBlobs", () => import("./Migrations/003_CheckpointDiffBlobs.ts")],
  [4, "ProviderSessionRuntime", () => import("./Migrations/004_ProviderSessionRuntime.ts")],
  [5, "Projections", () => import("./Migrations/005_Projections.ts")],
  [
    6,
    "ProjectionThreadSessionRuntimeModeColumns",
    () => import("./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts"),
  ],
  [
    7,
    "ProjectionThreadMessageAttachments",
    () => import("./Migrations/007_ProjectionThreadMessageAttachments.ts"),
  ],
  [
    8,
    "ProjectionThreadActivitySequence",
    () => import("./Migrations/008_ProjectionThreadActivitySequence.ts"),
  ],
  [9, "ProviderSessionRuntimeMode", () => import("./Migrations/009_ProviderSessionRuntimeMode.ts")],
  [
    10,
    "ProjectionThreadsRuntimeMode",
    () => import("./Migrations/010_ProjectionThreadsRuntimeMode.ts"),
  ],
  [
    11,
    "OrchestrationThreadCreatedRuntimeMode",
    () => import("./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts"),
  ],
  [
    12,
    "ProjectionThreadsInteractionMode",
    () => import("./Migrations/012_ProjectionThreadsInteractionMode.ts"),
  ],
  [
    13,
    "ProjectionThreadProposedPlans",
    () => import("./Migrations/013_ProjectionThreadProposedPlans.ts"),
  ],
  [
    14,
    "ProjectionThreadProposedPlanImplementation",
    () => import("./Migrations/014_ProjectionThreadProposedPlanImplementation.ts"),
  ],
  [
    15,
    "ProjectionTurnsSourceProposedPlan",
    () => import("./Migrations/015_ProjectionTurnsSourceProposedPlan.ts"),
  ],
  [
    16,
    "CanonicalizeModelSelections",
    () => import("./Migrations/016_CanonicalizeModelSelections.ts"),
  ],
  [
    17,
    "ProjectionThreadsArchivedAt",
    () => import("./Migrations/017_ProjectionThreadsArchivedAt.ts"),
  ],
  [
    18,
    "ProjectionThreadsArchivedAtIndex",
    () => import("./Migrations/018_ProjectionThreadsArchivedAtIndex.ts"),
  ],
  [
    19,
    "ProjectionSnapshotLookupIndexes",
    () => import("./Migrations/019_ProjectionSnapshotLookupIndexes.ts"),
  ],
  [20, "AuthAccessManagement", () => import("./Migrations/020_AuthAccessManagement.ts")],
  [21, "AuthSessionClientMetadata", () => import("./Migrations/021_AuthSessionClientMetadata.ts")],
  [
    22,
    "AuthSessionLastConnectedAt",
    () => import("./Migrations/022_AuthSessionLastConnectedAt.ts"),
  ],
  [
    23,
    "ProjectionThreadShellSummary",
    () => import("./Migrations/023_ProjectionThreadShellSummary.ts"),
  ],
  [
    24,
    "BackfillProjectionThreadShellSummary",
    () => import("./Migrations/024_BackfillProjectionThreadShellSummary.ts"),
  ],
  [
    25,
    "CleanupInvalidProjectionPendingApprovals",
    () => import("./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts"),
  ],
  [
    26,
    "CanonicalizeModelSelectionOptions",
    () => import("./Migrations/026_CanonicalizeModelSelectionOptions.ts"),
  ],
  [
    27,
    "ProviderSessionRuntimeInstanceId",
    () => import("./Migrations/027_ProviderSessionRuntimeInstanceId.ts"),
  ],
  [
    28,
    "ProjectionThreadSessionInstanceId",
    () => import("./Migrations/028_ProjectionThreadSessionInstanceId.ts"),
  ],
  [
    29,
    "ProjectionThreadDetailOrderingIndexes",
    () => import("./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts"),
  ],
  [
    30,
    "ProjectionThreadShellArchiveIndexes",
    () => import("./Migrations/030_ProjectionThreadShellArchiveIndexes.ts"),
  ],
  [31, "AuthAuthorizationScopes", () => import("./Migrations/031_AuthAuthorizationScopes.ts")],
  [
    32,
    "AuthPairingProofKeyThumbprint",
    () => import("./Migrations/032_AuthPairingProofKeyThumbprint.ts"),
  ],
  [33, "ProjectionThreadsSettled", () => import("./Migrations/033_ProjectionThreadsSettled.ts")],
  [34, "ProjectionThreadsSnoozed", () => import("./Migrations/034_ProjectionThreadsSnoozed.ts")],
  [
    35,
    "ProjectionThreadTitleRegeneration",
    () => import("./Migrations/035_ProjectionThreadTitleRegeneration.ts"),
  ],
  [36, "ProjectionThreadsPinned", () => import("./Migrations/036_ProjectionThreadsPinned.ts")],
  [
    37,
    "ProjectionTurnsKeysetIndex",
    () => import("./Migrations/037_ProjectionTurnsKeysetIndex.ts"),
  ],
  [
    38,
    "ProjectionThreadsPinOrderKey",
    () => import("./Migrations/038_ProjectionThreadsPinOrderKey.ts"),
  ],
  [
    39,
    "ProjectionProjectsDefaultThreadEnvMode",
    () => import("./Migrations/039_ProjectionProjectsDefaultThreadEnvMode.ts"),
  ],
  [
    40,
    "ProjectionProjectFaviconPath",
    () => import("./Migrations/040_ProjectionProjectFaviconPath.ts"),
  ],
  [
    41,
    "AuthSessionClientConnection",
    () => import("./Migrations/041_AuthSessionClientConnection.ts"),
  ],
  [
    42,
    "ProjectionThreadLinkedPullRequest",
    () => import("./Migrations/042_ProjectionThreadLinkedPullRequest.ts"),
  ],
  [
    43,
    "ProjectionThreadsUnsettledAt",
    () => import("./Migrations/043_ProjectionThreadsUnsettledAt.ts"),
  ],
  [
    44,
    "ClearAutomaticProjectModelDefaults",
    () => import("./Migrations/044_ClearAutomaticProjectModelDefaults.ts"),
  ],
  [
    45,
    "ProjectionProjectsAutoPull",
    () => import("./Migrations/045_ProjectionProjectsAutoPull.ts"),
  ],
  [
    46,
    "RepairAutomaticSettlementTimestamps",
    () => import("./Migrations/046_RepairAutomaticSettlementTimestamps.ts"),
  ],
  [47, "ProjectionProjectIcon", () => import("./Migrations/047_ProjectionProjectIcon.ts")],
  [
    48,
    "ProjectionThreadBranchPullRequest",
    () => import("./Migrations/048_ProjectionThreadBranchPullRequest.ts"),
  ],
  [
    49,
    "ProjectionThreadsActiveOrderKey",
    () => import("./Migrations/049_ProjectionThreadsActiveOrderKey.ts"),
  ],
  [
    50,
    "ProjectionThreadPullRequests",
    () => import("./Migrations/050_ProjectionThreadPullRequests.ts"),
  ],
  [
    51,
    "ProjectionThreadMessageContext",
    () => import("./Migrations/051_ProjectionThreadMessageContext.ts"),
  ],
  [
    52,
    "ProjectionThreadTitleState",
    () => import("./Migrations/052_ProjectionThreadTitleState.ts"),
  ],
  [53, "PullRequestFilesViewed", () => import("./Migrations/053_PullRequestFilesViewed.ts")],
  [
    54,
    "ProjectionThreadsAutoSettleDisabledAt",
    () => import("./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts"),
  ],
  [55, "OrchestrationV2", () => import("./Migrations/055_OrchestrationV2.ts")],
  [
    56,
    "RemoveRedundantProjectionIndexes",
    () => import("./Migrations/056_RemoveRedundantProjectionIndexes.ts"),
  ],
  [57, "ScheduledTaskWebhooks", () => import("./Migrations/057_ScheduledTaskWebhooks.ts")],
  [58, "WebhookRelayDeliveries", () => import("./Migrations/058_WebhookRelayDeliveries.ts")],
  [59, "McpAppModelContext", () => import("./Migrations/059_McpAppModelContext.ts")],
  [
    60,
    "ThreadSnapshotWindowIndexes",
    () => import("./Migrations/060_ThreadSnapshotWindowIndexes.ts"),
  ],
  [61, "PullRequestReviewGuides", () => import("./Migrations/061_PullRequestReviewGuides.ts")],
  [62, "ThreadFailureLookupIndex", () => import("./Migrations/062_ThreadFailureLookupIndex.ts")],
  [63, "DropUnusedV1Projections", () => import("./Migrations/063_DropUnusedV1Projections.ts")],
  [
    64,
    "CanonicalizeThreadPullRequestLinks",
    () => import("./Migrations/064_CanonicalizeThreadPullRequestLinks.ts"),
  ],
  [65, "CodexUsageNativeTurnIndex", () => import("./Migrations/065_CodexUsageNativeTurnIndex.ts")],
  [
    66,
    "RepairClientSettlementTimestamps",
    () => import("./Migrations/066_RepairClientSettlementTimestamps.ts"),
  ],
  [67, "WebhookDedupe", () => import("./Migrations/067_WebhookDedupe.ts")],
  [68, "ShellStopRequestIndex", () => import("./Migrations/068_ShellStopRequestIndex.ts")],
  [69, "ThreadMessageSearch", () => import("./Migrations/069_ThreadMessageSearch.ts")],
  [70, "PeerLinks", () => import("./Migrations/070_PeerLinks.ts")],
  [71, "PeerLinkFence", () => import("./Migrations/071_PeerLinkFence.ts")],
  [72, "WaitingLinkRequestIndex", () => import("./Migrations/072_WaitingLinkRequestIndex.ts")],
  [73, "ActiveTurnItemIndexes", () => import("./Migrations/073_ActiveTurnItemIndexes.ts")],
  [
    74,
    "ExcludeAttachmentPlaceholdersFromSearch",
    () => import("./Migrations/074_ExcludeAttachmentPlaceholdersFromSearch.ts"),
  ],
  [75, "SubagentDeliveryState", () => import("./Migrations/075_SubagentDeliveryState.ts")],
  [
    76,
    "ProjectionProjectsPinArchive",
    () => import("./Migrations/076_ProjectionProjectsPinArchive.ts"),
  ],
  [
    77,
    "RepairBooleanSettledOverride",
    () => import("./Migrations/077_RepairBooleanSettledOverride.ts"),
  ],
  [
    78,
    "DropOrchestrationEventCorrelationIndex",
    () => import("./Migrations/078_DropOrchestrationEventCorrelationIndex.ts"),
  ],
  [79, "DelegatedRecoveryIndexes", () => import("./Migrations/079_DelegatedRecoveryIndexes.ts")],
  [80, "ScheduledTaskThreadMode", () => import("./Migrations/080_ScheduledTaskThreadMode.ts")],
  [
    81,
    "ProjectionMessageSearchText",
    () => import("./Migrations/081_ProjectionMessageSearchText.ts"),
  ],
  [82, "TurnItemConversationIndex", () => import("./Migrations/082_TurnItemConversationIndex.ts")],
  [83, "CommandReadIndexes", () => import("./Migrations/083_CommandReadIndexes.ts")],
  [84, "LastExecutedRunIndex", () => import("./Migrations/084_LastExecutedRunIndex.ts")],
  [85, "TurnItemCounts", () => import("./Migrations/085_TurnItemCounts.ts")],
  [86, "QueuedTurnInputIndex", () => import("./Migrations/086_QueuedTurnInputIndex.ts")],
  [
    87,
    "ProjectionProjectsCustomTitle",
    () => import("./Migrations/087_ProjectionProjectsCustomTitle.ts"),
  ],
  [88, "TurnItemTypeStatusIndex", () => import("./Migrations/088_TurnItemTypeStatusIndex.ts")],
  [89, "ShellThreadReadIndexes", () => import("./Migrations/089_ShellThreadReadIndexes.ts")],
  [90, "AuthConnectDevices", () => import("./Migrations/090_AuthConnectDevices.ts")],
  [91, "AuthConnectDeniedRequests", () => import("./Migrations/091_AuthConnectDeniedRequests.ts")],
  [
    92,
    "QueuedTurnInputIndexJsonValid",
    () => import("./Migrations/092_QueuedTurnInputIndexJsonValid.ts"),
  ],
  [93, "ProviderTurnAttemptIndex", () => import("./Migrations/093_ProviderTurnAttemptIndex.ts")],
  [
    94,
    "TurnItemMessageOrdinalIndex",
    () => import("./Migrations/094_TurnItemMessageOrdinalIndex.ts"),
  ],
  [95, "TurnItemInlineWorkOutput", () => import("./Migrations/095_TurnItemInlineWorkOutput.ts")],
  [
    96,
    "RepairStaleTitleRegeneration",
    () => import("./Migrations/096_RepairStaleTitleRegeneration.ts"),
  ],
  [97, "IssueTrackerBindings", () => import("./Migrations/097_IssueTrackerBindings.ts")],
  [98, "ActiveShellIndexIndexes", () => import("./Migrations/098_ActiveShellIndexIndexes.ts")],
  [99, "BackgroundRecoveryIndexes", () => import("./Migrations/099_BackgroundRecoveryIndexes.ts")],
  [100, "TurnStartReadIndexes", () => import("./Migrations/100_TurnStartReadIndexes.ts")],
  [101, "DelegatedTaskReadIndexes", () => import("./Migrations/101_DelegatedTaskReadIndexes.ts")],
  [102, "ThreadItemCounts", () => import("./Migrations/102_ThreadItemCounts.ts")],
  [
    103,
    "IssueTrackerAdditionalScopes",
    () => import("./Migrations/103_IssueTrackerAdditionalScopes.ts"),
  ],
  [
    104,
    "ProjectionProjectsTrackedFolders",
    () => import("./Migrations/104_ProjectionProjectsTrackedFolders.ts"),
  ],
  [105, "TaskFolders", () => import("./Migrations/105_TaskFolders.ts")],
  [106, "WorktreePathKeyIndex", () => import("./Migrations/106_WorktreePathKeyIndex.ts")],
  [107, "DeferredSlashCommandIndex", () => import("./Migrations/107_DeferredSlashCommandIndex.ts")],
  [108, "AgentFeedback", () => import("./Migrations/108_AgentFeedback.ts")],
  [109, "IssueTrackerAccounts", () => import("./Migrations/109_IssueTrackerAccounts.ts")],
  [110, "Workflows", () => import("./Migrations/110_Workflows.ts")],
  [111, "SupersededRunAttemptIndex", () => import("./Migrations/111_SupersededRunAttemptIndex.ts")],
  [112, "LayoutCommandApprovals", () => import("./Migrations/112_LayoutCommandApprovals.ts")],
  [113, "WorkflowSkippedRuns", () => import("./Migrations/113_WorkflowSkippedRuns.ts")],
  [114, "WorkflowRunIndexes", () => import("./Migrations/114_WorkflowRunIndexes.ts")],
  [115, "WorkflowRunTags", () => import("./Migrations/115_WorkflowRunTags.ts")],
  [116, "ForkHistoryMembership", () => import("./Migrations/116_ForkHistoryMembership.ts")],
  [117, "WorkflowMailSender", () => import("./Migrations/117_WorkflowMailSender.ts")],
  [118, "WorkflowPools", () => import("./Migrations/118_WorkflowPools.ts")],
  [119, "WorkflowRunSubject", () => import("./Migrations/119_WorkflowRunSubject.ts")],
  [
    120,
    "PeerLinkReachabilityErrors",
    () => import("./Migrations/120_PeerLinkReachabilityErrors.ts"),
  ],
  [121, "AgentFeedbackErrorCode", () => import("./Migrations/121_AgentFeedbackErrorCode.ts")],
  [122, "WorkflowOpenedRunReceipts", () => import("./Migrations/122_WorkflowOpenedRunReceipts.ts")],
  [123, "WorkflowRunTagIndex", () => import("./Migrations/123_WorkflowRunTagIndex.ts")],
  [124, "PullRequestThreadIndex", () => import("./Migrations/124_PullRequestThreadIndex.ts")],
  [
    125,
    "WorkflowRunReferenceLookup",
    () => import("./Migrations/125_WorkflowRunReferenceLookup.ts"),
  ],
  [
    126,
    "ScheduledTaskPendingOutcome",
    () => import("./Migrations/126_ScheduledTaskPendingOutcome.ts"),
  ],
  [127, "ScheduledRunPromptIndex", () => import("./Migrations/127_ScheduledRunPromptIndex.ts")],
  [
    128,
    "RunRestartContinuationIndex",
    () => import("./Migrations/128_RunRestartContinuationIndex.ts"),
  ],
  [129, "PendingSettleScripts", () => import("./Migrations/129_PendingSettleScripts.ts")],
  [130, "CleanMessageSearchIndex", () => import("./Migrations/130_CleanMessageSearchIndex.ts")],
  [
    131,
    "ProjectThreadLineageIndexes",
    () => import("./Migrations/131_ProjectThreadLineageIndexes.ts"),
  ],
  [132, "BotProfiles", () => import("./Migrations/132_BotProfiles.ts")],
  [133, "BotRooms", () => import("./Migrations/133_BotRooms.ts")],
  [134, "BotWork", () => import("./Migrations/134_BotWork.ts")],
  [135, "BotSchedules", () => import("./Migrations/135_BotSchedules.ts")],
  [136, "BotScheduleResults", () => import("./Migrations/136_BotScheduleResults.ts")],
  [137, "BotActionStore", () => import("./Migrations/137_BotActionStore.ts")],
  [138, "BotWorkOwnerAnswers", () => import("./Migrations/138_BotWorkOwnerAnswers.ts")],
  [139, "BotRecoveryIndexes", () => import("./Migrations/139_BotRecoveryIndexes.ts")],
  [140, "BotActionStagedRun", () => import("./Migrations/140_BotActionStagedRun.ts")],
  [141, "WorkflowRunResultPreviews", () => import("./Migrations/141_WorkflowRunResultPreviews.ts")],
  [
    142,
    "DropCommandReceiptSequenceIndex",
    () => import("./Migrations/142_DropCommandReceiptSequenceIndex.ts"),
  ],
  [
    143,
    "StripStoredToolOutputImageBytes",
    () => import("./Migrations/143_StripStoredToolOutputImageBytes.ts"),
  ],
  [144, "SharedResources", () => import("./Migrations/144_SharedResources.ts")],
  [
    145,
    "SharedResourceAuthorityRevision",
    () => import("./Migrations/145_SharedResourceAuthorityRevision.ts"),
  ],
  [146, "DropSharedResources", () => import("./Migrations/146_DropSharedResources.ts")],
  [147, "BotOffers", () => import("./Migrations/147_BotOffers.ts")],
  [148, "BotWorkerReservations", () => import("./Migrations/148_BotWorkerReservations.ts")],
  [149, "BotArchive", () => import("./Migrations/149_BotArchive.ts")],
  [150, "BotCoordination", () => import("./Migrations/150_BotCoordination.ts")],
  [151, "BotMemory", () => import("./Migrations/151_BotMemory.ts")],
  [152, "BotOperations", () => import("./Migrations/152_BotOperations.ts")],
  [153, "BotWorkSchedules", () => import("./Migrations/153_BotWorkSchedules.ts")],
  [154, "BotScheduleReviews", () => import("./Migrations/154_BotScheduleReviews.ts")],
  [155, "BotRemote", () => import("./Migrations/155_BotRemote.ts")],
  [156, "BotRemoteFiles", () => import("./Migrations/156_BotRemoteFiles.ts")],
  [157, "BotRemoteLinks", () => import("./Migrations/157_BotRemoteLinks.ts")],
  [158, "BotWorkerQueue", () => import("./Migrations/158_BotWorkerQueue.ts")],
  [159, "BotMemoryTidy", () => import("./Migrations/159_BotMemoryTidy.ts")],
  [160, "BotWorkerResults", () => import("./Migrations/160_BotWorkerResults.ts")],
  [161, "BotMessaging", () => import("./Migrations/161_BotMessaging.ts")],
  [162, "BotMessagingAccess", () => import("./Migrations/162_BotMessagingAccess.ts")],
  [163, "BotMessagingOwner", () => import("./Migrations/163_BotMessagingOwner.ts")],
  [164, "BotMessagingAgent", () => import("./Migrations/164_BotMessagingAgent.ts")],
  [165, "BotMessagingReactions", () => import("./Migrations/165_BotMessagingReactions.ts")],
  [166, "BotMessagingLocalTurns", () => import("./Migrations/166_BotMessagingLocalTurns.ts")],
  [167, "BotMessagingLocalStop", () => import("./Migrations/167_BotMessagingLocalStop.ts")],
  [168, "BotMessagingHome", () => import("./Migrations/168_BotMessagingHome.ts")],
  [169, "BotMessagingModel", () => import("./Migrations/169_BotMessagingModel.ts")],
  [170, "BotWorkerAlerts", () => import("./Migrations/170_BotWorkerAlerts.ts")],
  [171, "BotTidyAgent", () => import("./Migrations/171_BotTidyAgent.ts")],
  [
    172,
    "RefreshLinkLabelSearchText",
    () => import("./Migrations/172_RefreshLinkLabelSearchText.ts"),
  ],
  [173, "ScheduledTaskGateScript", () => import("./Migrations/173_ScheduledTaskGateScript.ts")],
  [
    174,
    "DropUnusedNodeAndTurnItemIndexes",
    () => import("./Migrations/174_DropUnusedNodeAndTurnItemIndexes.ts"),
  ],
  [175, "EffectClaimIndex", () => import("./Migrations/175_EffectClaimIndex.ts")],
  [
    176,
    "ActiveShellIndexDelegatedFrom",
    () => import("./Migrations/176_ActiveShellIndexDelegatedFrom.ts"),
  ],
  [
    177,
    "TurnItemFoldPlanningIndexes",
    () => import("./Migrations/177_TurnItemFoldPlanningIndexes.ts"),
  ],
  [178, "LimitRecoveryWakeIndex", () => import("./Migrations/178_LimitRecoveryWakeIndex.ts")],
  [179, "PendingHandoffIndex", () => import("./Migrations/179_PendingHandoffIndex.ts")],
  [180, "ThreadWorktreeLookupIndex", () => import("./Migrations/180_ThreadWorktreeLookupIndex.ts")],
  [181, "IssueThreadIndex", () => import("./Migrations/181_IssueThreadIndex.ts")],
  [182, "ScheduledTaskSendMode", () => import("./Migrations/182_ScheduledTaskSendMode.ts")],
  [
    183,
    "SubagentResultTransferIndex",
    () => import("./Migrations/183_SubagentResultTransferIndex.ts"),
  ],
  [184, "EffectOutboxPruneIndex", () => import("./Migrations/184_EffectOutboxPruneIndex.ts")],
  [185, "WorkflowStepThreadIndex", () => import("./Migrations/185_WorkflowStepThreadIndex.ts")],
  [186, "HomeWidgets", () => import("./Migrations/186_HomeWidgets.ts")],
  [
    187,
    "HomeWidgetInlineWorkOutput",
    () => import("./Migrations/187_HomeWidgetInlineWorkOutput.ts"),
  ],
  [188, "ActiveThreadGroupIndex", () => import("./Migrations/188_ActiveThreadGroupIndex.ts")],
  [189, "WebhookTaskDueIndex", () => import("./Migrations/189_WebhookTaskDueIndex.ts")],
  [190, "GuestShareLookupIndex", () => import("./Migrations/190_GuestShareLookupIndex.ts")],
  [191, "RunUpdatedEventIndex", () => import("./Migrations/191_RunUpdatedEventIndex.ts")],
  [
    192,
    "WorkflowRunsByWorkflowIndex",
    () => import("./Migrations/192_WorkflowRunsByWorkflowIndex.ts"),
  ],
  [193, "WorkflowExpiryIndexes", () => import("./Migrations/193_WorkflowExpiryIndexes.ts")],
  [194, "WorkflowRunningStepIndex", () => import("./Migrations/194_WorkflowRunningStepIndex.ts")],
  [195, "FreshContextRunIndex", () => import("./Migrations/195_FreshContextRunIndex.ts")],
  [
    196,
    "WorkflowRunsParentWaitIndex",
    () => import("./Migrations/196_WorkflowRunsParentWaitIndex.ts"),
  ],
  [197, "LiveRunForkIndex", () => import("./Migrations/197_LiveRunForkIndex.ts")],
  [
    198,
    "ProjectSettledThreadsIndex",
    () => import("./Migrations/198_ProjectSettledThreadsIndex.ts"),
  ],
  [
    199,
    "TimelineHistoryReadIndexes",
    () => import("./Migrations/199_TimelineHistoryReadIndexes.ts"),
  ],
  [
    200,
    "LegacyCommandReceiptsIndex",
    () => import("./Migrations/200_LegacyCommandReceiptsIndex.ts"),
  ],
  [201, "ThreadMessageCjkSearch", () => import("./Migrations/201_ThreadMessageCjkSearch.ts")],
  [
    202,
    "ProviderThreadNativeIdIndex",
    () => import("./Migrations/202_ProviderThreadNativeIdIndex.ts"),
  ],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

// Startup screens warn before steps that scan or rewrite every turn item, event, or message.
const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([
  60, 62, 64, 66, 68, 69, 72, 73, 81, 82, 85, 86, 88, 92, 94, 95, 99, 130, 143, 172, 177, 187, 191,
  199, 201,
]);

// SQLite skips overflow pages during index builds, defeating filesystem read-ahead.
// Closing another descriptor here would drop SQLite's POSIX locks. Only a child opens the file.
const migrationPrefetch = Effect.fn("migrationPrefetch")(
  function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin" && platform !== "linux") return;
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    if (Option.isNone(spawner)) return;
    const sql = yield* SqlClient.SqlClient;
    const [db] = yield* sql<{ file: string; bytes: number }>`
      SELECT file, page_count * page_size AS bytes
      FROM pragma_database_list, pragma_page_count, pragma_page_size
      WHERE name = 'main'
    `;
    const MiB = 1024 * 1024;
    if (!db?.file || db.bytes < 128 * MiB) return;
    const readCommand = (skip: number, count: number) =>
      ChildProcess.make(
        "/bin/dd",
        [`if=${db.file}`, "of=/dev/null", `bs=${MiB}`, `skip=${skip}`, `count=${count}`],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          ...(platform === "linux" ? { forceKillAfter: "2 seconds" } : {}),
        },
      );

    if (platform === "darwin") {
      const totalMemory = yield* HostProcess.TotalMemoryBytes;
      yield* spawner.value.spawn(readCommand(0, Math.floor(totalMemory() / 2 / MiB)));
      return;
    }

    // Node accounts for the process's cgroup limit. Leave room for the WAL and other allocations.
    const available = yield* HostProcess.AvailableMemoryBytes;
    const count = Math.min(
      Math.ceil(db.bytes / (4 * MiB)),
      Math.floor((available() * 0.75) / (4 * MiB)),
    );
    if (count < 1) return;
    // exitCode scopes each child to its read so a failure stops the other readers before migrations run.
    const read = Effect.fn("Migrations.readRange")(function* (skip: number) {
      const code = yield* spawner.value.exitCode(readCommand(skip, count));
      if (code !== 0) return yield* Effect.fail(code);
    });
    return Effect.forEach([0, count, 2 * count, 3 * count], read, {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.ignore);
  },
  Effect.catch(() => Effect.undefined),
);

const makeMigrationLoader = (throughId?: number): Migrator.Loader<never> =>
  Effect.succeed(
    migrationEntries
      .filter(([id]) => throughId === undefined || id <= throughId)
      .map(([id, name, load]) => [id, name, Effect.promise(load)] as const),
  );

const FIRST_V2_MIGRATION_ID = 55;
const manifestNames = new Map<number, string>(migrationManifest);
export const BUILD_MIGRATION_HEAD = Math.max(...migrationManifest.map(([id]) => id));
type MigrationRow = { readonly id: number; readonly name: string };

// A track switch is safe only when this build knows the recorded V2 history. Older
// databases can have site-local migrations before V2, so those remain warnings.
export function checkMigrationHistory(
  recorded: ReadonlyArray<MigrationRow>,
  throughId = BUILD_MIGRATION_HEAD,
) {
  const unknown = recorded.findLast(
    ({ id }) => id >= FIRST_V2_MIGRATION_ID && !manifestNames.has(id),
  );
  if (unknown) {
    return {
      reason: `This T3 Code build does not support database migration ${unknown.id}_${unknown.name}. Its latest migration is ${BUILD_MIGRATION_HEAD}. Start the build that wrote the database or update to a release that includes this migration.`,
    };
  }

  // Preview ids move before the migrator skips everything up to the highest recorded id.
  const history =
    throughId < FIRST_V2_MIGRATION_ID ? recorded : reconciledV2PreviewHistory(recorded);
  if (history === null) {
    return {
      reason:
        "Cannot upgrade V2 preview with unexpected later migrations. Start the build that wrote this database.",
    };
  }
  const latest = history.at(-1)?.id ?? 0;
  const names = new Map(history.map(({ id, name }) => [id, name]));
  for (const [id, name] of migrationManifest) {
    if (id < FIRST_V2_MIGRATION_ID || id > latest || id > throughId) continue;
    const actual = names.get(id);
    if (actual !== name) {
      return {
        reason: `This database's migration history would skip ${id}_${name} (recorded: ${actual ?? "nothing"}). Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
      };
    }
  }
  return { history, latest, preview: history !== recorded };
}

export const checkMigrations = Effect.fn("checkMigrations")(function* (throughId?: number) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return { latest: 0, preview: false };
  const recorded = yield* sql<MigrationRow>`
    SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  const result = checkMigrationHistory(recorded, throughId);
  if (result.reason !== undefined) {
    return yield* new Migrator.MigrationError({ kind: "BadState", message: result.reason });
  }
  const divergent = result.history.flatMap(({ id, name }) => {
    const expected = manifestNames.get(id);
    return expected === name ? [] : [`${id}:${name} (this build: ${expected ?? "unknown"})`];
  });
  if (divergent.length > 0) {
    yield* Effect.logWarning(
      "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
    ).pipe(Effect.annotateLogs({ divergent }));
  }
  return { latest: result.latest, preview: result.preview };
});

export const isDatabaseBusy = (cause: unknown) =>
  SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError";

// Closing a writer can checkpoint a WAL left by a crashed server, even without a single write.
export const checkDatabaseFile = Effect.fn("checkDatabaseFile")(function* (
  filename: string,
  options?: {
    readonly writerWorker?: boolean;
    readonly sqliteClientLayer?: typeof NodeSqliteClient.layer;
  },
) {
  const clientLayer = options?.sqliteClientLayer ?? NodeSqliteClient.layer;
  yield* checkMigrations().pipe(
    Effect.provide(
      clientLayer({
        ...(options?.writerWorker === undefined ? {} : { writerWorker: options.writerWorker }),
        filename,
        readonly: true,
      }),
    ),
  );
});

const run = Migrator.make({});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const { latest: latestRecordedId, preview } = yield* checkMigrations(toMigrationInclusive);
  // The desktop waits past its readiness budget until the finished line follows this one.
  if (preview || latestRecordedId < (toMigrationInclusive ?? BUILD_MIGRATION_HEAD)) {
    yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  }
  const previewMigrations = preview ? yield* reconcileV2PreviewMigration() : [];
  const pending = migrationEntries.filter(
    ([id]) =>
      id > latestRecordedId && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );
  // One transaction per migration: an index build on a large database can take minutes, and a
  // restart then resumes after the last finished migration instead of rolling all of them back.
  const executedMigrations: Array<readonly [id: number, name: string]> = [...previewMigrations];
  yield* Effect.gen(function* () {
    const prefetch =
      latestRecordedId > 0 && pending.some(([id]) => id === 177 || id === 187 || id === 191)
        ? yield* migrationPrefetch()
        : undefined;
    for (const [index, [id, name]] of pending.entries()) {
      const step = {
        current: index + 1,
        total: pending.length,
        ...(LONG_MIGRATION_IDS.has(id) || (index === 0 && prefetch) ? { long: true } : {}),
      };
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, step);
      }
      if (latestRecordedId > 0) {
        yield* Effect.log(formatDatabaseMigrationProgress(step)).pipe(
          Effect.annotateLogs({
            migration: `${id}_${name}`,
            progress: `${index + 1} of ${pending.length}`,
          }),
        );
      }
      if (index === 0 && prefetch) yield* prefetch;
      executedMigrations.push(...(yield* run({ loader: makeMigrationLoader(id) })));
    }
  }).pipe(
    Effect.scoped,
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));

  return executedMigrations;
});
