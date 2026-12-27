import { defineActionApprovalGrants } from "./actionApprovalGrants.js";
import { defineActivity } from "./activity.js";
import { defineAgentGroups } from "./agentGroups.js";
import { defineAgents } from "./agents.js";
import { defineArtifacts } from "./artifacts.js";
import { defineEvolution } from "./evolution.js";
import { defineEvolvableAssets } from "./evolvableAssets.js";
import { defineFiles } from "./files.js";
import { defineHostThreads } from "./hostThreads.js";
import { defineJobs } from "./jobs.js";
import { definePersonalMemoryGrants } from "./personalMemoryGrants.js";
import { defineProjectFolders } from "./projectFolders.js";
import { defineProjects } from "./projects.js";
import { defineProposals } from "./proposals.js";
import { defineRoomDiscussions } from "./roomDiscussions.js";
import { defineRooms } from "./rooms.js";
import { defineRuns } from "./runs.js";
import { defineSessions } from "./sessions.js";
import { defineSources } from "./sources.js";
import { defineTasks } from "./tasks.js";
import { defineWorkspaceLocations } from "./workspaceLocations.js";

// These tables reference each other, so no file order lets each import the next.
// Each file declares its own tables and takes the others as callbacks; this file
// builds every table once and wires them. Drizzle calls the callbacks only when
// it reads the constraints, after every table here exists. The declaring files
// must not import this one. Everything else imports these tables from here.

export const { actionApprovalGrants } = defineActionApprovalGrants({
  agents: () => agents,
  projects: () => projects,
  runs: () => runs,
});

export const { activityRecords } = defineActivity({
  agents: () => agents,
  sessions: () => sessions,
  runs: () => runs,
  projectFolders: () => projectFolders,
  projects: () => projects,
  tasks: () => tasks,
});

export const { agentRunGroups, agentRunGroupMembers, agentRunMessages, runDelegations } = defineAgentGroups({
  roomDiscussions: () => roomDiscussions,
  agents: () => agents,
  runs: () => runs,
  projectFolders: () => projectFolders,
  rooms: () => rooms,
  sessions: () => sessions,
  messages: () => messages,
});

export const { agents, actors, agentVersions, agentRuntimeProfiles } = defineAgents({
  projects: () => projects,
  activityRecords: () => activityRecords,
  proposals: () => proposals,
  workspaceLocations: () => workspaceLocations,
});

export const { artifacts } = defineArtifacts({
  proposals: () => proposals,
  runs: () => runs,
  projectFolders: () => projectFolders,
  projects: () => projects,
  fileVersions: () => fileVersions,
});

export const {
  evolutionBundles,
  evolutionBundleMembers,
  evolutionSignals,
  evolutionTargets,
  evolutionStrategyAssets,
  evolutionExperiences,
  evolutionSelectorDecisions,
  runReflections,
  evolutionBundleDecisions,
} = defineEvolution({
  proposals: () => proposals,
  runs: () => runs,
});

export const {
  evolvableAssets,
  evolvableAssetVersions,
  evolvableAssetPins,
  evolvableAssetEvaluationRuns,
  evaluationCases,
} = defineEvolvableAssets({
  proposals: () => proposals,
  evolutionTargets: () => evolutionTargets,
  runs: () => runs,
  artifacts: () => artifacts,
});

export const {
  fileBlobs,
  fileBlobLocations,
  files,
  fileVersions,
  fileIngests,
  fileDerivatives,
  fileStorageAccounts,
} = defineFiles({
  projects: () => projects,
  runs: () => runs,
});

export const { managedWorkspaceGenerationSeq, hostThreads } = defineHostThreads({
  runDelegations: () => runDelegations,
  workspaceLocations: () => workspaceLocations,
  tasks: () => tasks,
  sessions: () => sessions,
  agents: () => agents,
  artifacts: () => artifacts,
});

export const { jobs, jobEvents } = defineJobs({
  agents: () => agents,
  projectFolders: () => projectFolders,
});

export const { participationRecords, personalMemoryGrantEvents, personalMemoryGrants } = definePersonalMemoryGrants({
  proposals: () => proposals,
  runs: () => runs,
  agents: () => agents,
});

export const { projectFolders, projectFolderExecutionConfigs } = defineProjectFolders({
  projects: () => projects,
  validationRecipes: () => validationRecipes,
});

export const {
  projects,
  projectBriefVersions,
  projectInstructionVersions,
  projectAttentionUserStates,
  projectPublicSummaries,
  projectPublicSummaryPublications,
  projectMembers,
} = defineProjects({
  runs: () => runs,
});

export const { proposals, proposalApprovals, proposalCardPlacements } = defineProposals({
  projects: () => projects,
  agents: () => agents,
  runs: () => runs,
  projectFolders: () => projectFolders,
  personalMemoryGrants: () => personalMemoryGrants,
  actionApprovalGrants: () => actionApprovalGrants,
});

export const { roomDiscussions, roomQueuedMessages, roomMessageTextOrigins } = defineRoomDiscussions({
  rooms: () => rooms,
  sessions: () => sessions,
  messages: () => messages,
});

export const {
  roomConversationListEpochs,
  rooms,
  roomUserMembers,
  roomAgentMembers,
  roomAgentAccessGrants,
  roomUserInvitations,
  roomInvitationAgentApprovals,
  roomAgentPresetIdempotencies,
} = defineRooms({
  projectFolders: () => projectFolders,
  projects: () => projects,
  agents: () => agents,
});

export const {
  runs,
  runAttempts,
  runSupervisorDecisions,
  externalRunRecords,
  runExecutionLocks,
  verificationResults,
  runSteps,
  runEvaluations,
  runEvents,
  runFinalizations,
  taskEvaluations,
  taskRuns,
} = defineRuns({
  evolvableAssetVersions: () => evolvableAssetVersions,
  projects: () => projects,
  agents: () => agents,
  agentVersions: () => agentVersions,
  runDelegations: () => runDelegations,
  hostThreads: () => hostThreads,
  agentRuntimeProfiles: () => agentRuntimeProfiles,
  agentRunGroups: () => agentRunGroups,
  sessions: () => sessions,
  projectFolders: () => projectFolders,
  workspaceLocations: () => workspaceLocations,
  jobs: () => jobs,
  tasks: () => tasks,
  actors: () => actors,
  artifacts: () => artifacts,
  proposals: () => proposals,
});

export const { sessions, sessionConversationBackends, messages, personalConversationSends } = defineSessions({
  agents: () => agents,
  projectFolders: () => projectFolders,
  projects: () => projects,
  rooms: () => rooms,
  agentRuntimeProfiles: () => agentRuntimeProfiles,
  roomDiscussions: () => roomDiscussions,
  runs: () => runs,
});

export const {
  extractionJobs,
  sourceItems,
  sourceSnapshots,
  sourceConnections,
  sourceItemUserStates,
  sourcePostProcessingRules,
  sourcePostProcessingRuns,
  sourcePostProcessingItemDecisions,
  readerPositions,
  readerAnnotations,
  readerCommentThreads,
  readerComments,
  sourceHandlerVersions,
  sourceRecipeVersions,
  sourceHandlerRuns,
} = defineSources({
  artifacts: () => artifacts,
  projects: () => projects,
  runs: () => runs,
  agents: () => agents,
  fileVersions: () => fileVersions,
  proposals: () => proposals,
});

export const {
  boards,
  boardColumns,
  tasks,
  taskArtifacts,
  taskDependencies,
  taskProposals,
  validationRecipes,
  taskEntityLinks,
} = defineTasks({
  agents: () => agents,
  projectFolders: () => projectFolders,
  projects: () => projects,
  activityRecords: () => activityRecords,
  artifacts: () => artifacts,
  proposals: () => proposals,
  runs: () => runs,
  actors: () => actors,
});

export const { workspaceLocations } = defineWorkspaceLocations({
  projectFolders: () => projectFolders,
});
