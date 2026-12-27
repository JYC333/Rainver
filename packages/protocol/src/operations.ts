import { FILE_OPERATION_SCHEMAS } from "./fileOperations.js";
import { MY_NOTES_OPERATION_SCHEMAS } from "./myNotes.js";
import { BROWSER_INTERACTION_ACTION, BrowserInteractionSchema, BrowserInteractionOutputSchema, BROWSER_PAGE_ACTION, BrowserPageCommandSchema, BrowserPageOutputSchema } from './browserPage.js';
import {
  DevelopmentVerificationGetSchema, DevelopmentVerificationReceiptSchema,
  DevelopmentVerificationRequestSchema, DevelopmentVerificationStatusSchema,
} from './developmentVerification.js';
import {ACCOUNT_OPERATION_SCHEMAS,DAEMON_WORKSPACE_OPERATION_SCHEMAS} from './accountWorkspaceOperations.js';
import {CONTEXT_OPS_OPERATION_SCHEMAS} from './contextOps.js';
import {RESEARCH_STRATEGY_OPERATION_SCHEMAS} from './researchDiscovery.js';
import {ATTENTION_OPERATION_SCHEMAS} from './agentAttention.js';
import {PERSONAL_MEMORY_GRANT_OPERATION_SCHEMAS} from './personalMemoryGrantOperations.js';
import {INFORMATION_CENTER_OPERATION_SCHEMAS} from './informationCenter.js';
import {PLUGIN_DATA_ACCESS_OPERATION_SCHEMAS} from './pluginDataAccessOperations.js';
import {PLUGIN_PROJECT_BINDING_OPERATION_SCHEMAS} from './pluginProjectBindings.js';
import {CAPTURE_FILING_OPERATION_SCHEMAS} from './capturefiling.js';
import {CROSS_SPACE_RETRIEVAL_OPERATION_SCHEMAS,CROSS_SPACE_SETTING_OPERATION_SCHEMAS} from './crossSpaceRetrieval.js';
import {LEARNING_OPERATION_SCHEMAS} from './learningOperations.js';
import { CALENDAR_OPERATION_SCHEMAS } from './calendar.js';
import {FOCUS_OPERATION_SCHEMAS} from './focusOperations.js';
import {GRAPH_OPERATION_SCHEMAS} from './graphOperations.js';
import {ACTIVITY_OPERATION_SCHEMAS} from './activityOperations.js';
import { DIGEST_OPERATION_SCHEMAS } from './digestOperations.js';
import { INTEREST_OPERATION_SCHEMAS } from './interestOperations.js';
import { READING_OPERATION_SCHEMAS } from './readingOperations.js';
import {GMAIL_OPERATION_SCHEMAS} from './gmail.js';
import {MONITORING_STATUS_OPERATION_SCHEMAS} from './monitoringStatus.js';
import {SCHEDULE_OPERATION_SCHEMAS,SCHEDULE_REQUEST_OPERATION_SCHEMAS,WORK_CENTER_OPERATION_SCHEMAS} from './scheduleOperations.js';
import {PROJECT_RESOURCE_OPERATION_SCHEMAS} from './projectResources.js';
import {BUNDLE_DECISION_OPERATION_SCHEMAS,PROPOSAL_APPLY_OPERATION_SCHEMAS,PROPOSAL_REJECTION_OPERATION_SCHEMAS,PROPOSAL_CONSENT_OPERATION_SCHEMAS} from './proposalOperations.js';
import {AUTOMATION_FIRE_OPERATION_SCHEMAS,AUTOMATION_CONFIGURATION_OPERATION_SCHEMAS} from './automationOperations.js';
import {AUTHORIZATION_REQUEST_OPERATION_SCHEMAS} from './authorizationRequestOperations.js';
import {SKILL_LOCAL_OPERATION_SCHEMAS,SKILL_IO_OPERATION_SCHEMAS} from './skillOperations.js';
import {PUBLICATION_OPERATION_SCHEMAS} from './publicationOperations.js';
import {EVOLUTION_ASSET_OPERATION_SCHEMAS} from './evolutionAssetOperations.js';
import {PROMPT_OPERATION_SCHEMAS} from './promptOperations.js';
import {RUNTIME_CONTEXT_REQUEST_OPERATION_SCHEMAS} from './runtimeContextRequestOperations.js';
import {RUNTIME_CONTEXT_OPERATION_SCHEMAS} from './runtimeContextOperations.js';
import {EVOLUTION_OPERATION_SCHEMAS} from './evolutionOperations.js';
import {SPACE_OPERATION_SCHEMAS} from './spaceOperations.js';
import {READER_OPERATION_SCHEMAS} from './readerOperations.js';
import {READER_AGENT_OPERATION_SCHEMAS} from './readerAgentOperations.js';
import {READER_QUESTION_OPERATION_SCHEMAS} from './readerQuestions.js';
import {CONTENT_RETRIEVAL_OPERATION_SCHEMAS} from './contentRetrievalOperations.js';
import {ACADEMIC_OPERATION_SCHEMAS} from './academicOperations.js';
import {MEMORY_OPERATION_SCHEMAS} from './memoryOperations.js';
import {KNOWLEDGE_RETRIEVAL_OPERATION_SCHEMAS,MEMORY_RETRIEVAL_OPERATION_SCHEMAS} from './knowledgeRetrievalOperations.js';
import {OBJECT_SCHEMA_OPERATION_SCHEMAS} from './objectSchemaOperations.js';
import {KNOWLEDGE_PROPOSAL_SCHEMAS} from './knowledgeProposalOperations.js';
import {RELATION_OPERATION_SCHEMAS} from './relationOperations.js';
import {RESEARCH_EXECUTION_SCHEMAS} from './researchExecutionOperations.js';
import {ResearchAdhocInputSchema,ResearchAdhocReceiptSchema} from './researchAdhocOperation.js';
import {PROJECT_SOURCE_PROPOSAL_SCHEMAS} from './projectSourceProposalOperations.js';
import {PROJECT_CORPUS_SCHEMAS} from './projectCorpusOperations.js';
import {INQUIRY_AGENT_OPERATION_SCHEMAS} from './inquiryAgentOperations.js';
import {RESEARCH_AGENT_OPERATION_SCHEMAS} from './researchAgentOperations.js';
import {AGENT_CHAT_OPERATION_SCHEMAS,AGENT_OPERATION_SCHEMAS} from './agentOperations.js';
import {HOST_COMMAND_OPERATION_SCHEMAS,HOST_DIRECT_OPERATION_SCHEMAS} from './hostOperations.js';
import {SETTINGS_COMMAND_OPERATION_SCHEMAS,SETTINGS_DIRECT_OPERATION_SCHEMAS} from './settingsOperations.js';
import {ROOM_OPERATION_SCHEMAS} from './roomOperations.js';
import {PROJECT_AGENT_OPERATION_SCHEMAS} from './projectAgents.js';
import {AGENT_GROUP_OPERATION_SCHEMAS} from './agentGroupOperations.js';
import {RUN_OPERATION_SCHEMAS} from './runOperations.js';
import {SESSION_OPERATION_SCHEMAS,SESSION_QUERY_SCHEMAS} from './sessionOperations.js';
import {PROJECT_FOLDER_SCHEMAS} from './projectFolderOperations.js';
import {PROJECT_FOLDER_IO_SCHEMAS} from './projectFolderIoOperations.js';
import {PROJECT_INGRESS_SCHEMAS} from './projectIngressOperations.js';
import {PROJECT_EXECUTION_SCHEMAS} from './projectExecutionOperations.js';
import {PROJECT_MANAGEMENT_SCHEMAS} from './projectManagementOperations.js';
import {INQUIRY_OPERATION_SCHEMAS} from './inquiryOperations.js';
import {RESEARCH_WORKSPACE_SCHEMAS} from './researchWorkspaceOperations.js';
import {RESEARCH_CONTROL_SCHEMAS} from './researchControlOperations.js';
import {PROJECT_SUMMARY_DRAFT_SCHEMAS} from './projectSummaryDraftOperation.js';
import {PROJECT_WORK_DOCS_OPERATION_SCHEMAS} from './projectWorkDocs.js';
import {IMPORTED_HISTORY_EXTRACTION_SCHEMAS} from './importedHistoryExtractionOperation.js';
import {KnowledgeExtractionInputSchema,KnowledgeExtractionReceiptSchema} from './knowledgeExtractionOperation.js';
import {WorkspaceVerificationGetInputSchema,WorkspaceVerificationConfigureInputSchema,WorkspaceVerificationViewSchema,WorkspaceChangeStatusSchema,WorkspaceChangeGetInputSchema,WorkspaceChangeCompleteInputSchema,WorkspaceChangeReceiptSchema,WorkspaceIntegrationRetryInputSchema,WorkspaceChangeAbandonInputSchema,WorkspaceRetentionUpdateInputSchema,WorkspaceRetentionReceiptSchema,WorkspaceChangeListInputSchema,WorkspaceChangeListSchema,WorkspaceBranchAlignInputSchema,WorkspaceBranchAlignReceiptSchema} from "./executionWorkspaces.js";
import {KNOWLEDGE_REVIEW_SCHEMAS} from './knowledgeReviewOperations.js';
import {KNOWLEDGE_OBJECT_SCHEMAS} from './knowledgeObjectOperations.js';
import {NOTE_OBJECT_SCHEMAS} from './noteObjectOperations.js';
import {SOURCE_OBJECT_SCHEMAS,SOURCE_ITEM_DELETION_SCHEMAS,NOTE_LINK_SCHEMAS} from './sourceObjectOperations.js';
import {NOTE_SOURCE_BLOCK_SCHEMAS} from './noteSourceBlockOperations.js';
import {SOURCE_GOAL_SCHEMAS} from './sourceGoalOperations.js';
import {SourceProcessingCreateSchema,SourceProcessingUpdateSchema,SourceProcessingDispatchSchema,SourceExtractionDispatchSchema,SourceProcessingCreateOutputSchema,SourceProcessingUpdateOutputSchema,SourceDispatchReceiptSchema} from './sourceProcessingOperations.js';
import {SourceChannelCreateInputSchema,SourceChannelCreateOutputSchema} from './sourceChannelCreateOperation.js';
import {NoteControlTargetSchema,NoteRollbackInputSchema,NoteControlReceiptSchema} from './noteControlOperations.js';
import {SourceMonitorTargetSchema,SourceMonitorUpdateSchema,SourceMonitorOutputSchema,SourceMonitorScanOutputSchema} from './sourceMonitorOperations.js';
import {SourceRecipeCreateInputSchema,SourceRecipeCreateOutputSchema} from './sourceRecipeOperations.js';
import {SourceSubscriptionInputSchema,SourceRecommendationInputSchema,SourceSubscriptionOutputSchema} from './sourceSubscriptionOperations.js';
import {ProjectSourceBindInputSchema,ProjectSourceTargetSchema,ProjectSourceUpdateInputSchema,ProjectSourceBackfillOutputSchema,ProjectSourceBindingOutputSchema,ProjectSourceUnbindOutputSchema} from './projectSourceOperations.js';
import {InquiryThreadCreateInputSchema,InquiryThreadCreateReceiptSchema,NoteQuestionInputSchema,NoteQuestionReceiptSchema} from './inquiryCreationOperations.js';
import {TaskReportInputSchema,TaskCompleteInputSchema,TaskReviewInputSchema,TaskHandoffInputSchema,TaskStatusInputSchema,TaskDeleteInputSchema,TaskStatusOutputSchema,TaskReportOutputSchema,TaskCompleteOutputSchema,TaskHandoffOutputSchema,TaskDeleteOutputSchema} from './taskLifecycle.js';
import {BoardConfigurationInputSchema, BoardColumnSelectionSchema, TaskCompletionOverrideSchema, ProjectBoardColumnSchema, TASK_STATUSES} from './projectWork.js';
import { IdSchema } from './common.js';
import { COLLABORATION_OPERATION_SCHEMAS } from './roomCollaboration.js';
export * from './roomCollaboration.js';
import { z } from 'zod';
import {TaskSpacePlacementInputSchema,TaskSpacePlacementOutputSchema} from './taskSpacePlacement.js';
import {TaskCreateOperationInputSchema,TaskCreateOperationOutputSchema,TaskUpdateInputSchema,TaskUpdateOutputSchema,TaskEvaluationRecordInputSchema,TaskEvaluationRecordOutputSchema,TaskPlanRequestInputSchema,TaskRunCreateInputSchema,TaskRunReceiptSchema,BoardCreateInputSchema,BoardUpdateInputSchema,BoardReceiptSchema,PlanExecuteInputSchema,PlanExecuteOutputSchema,PlanReconcileInputSchema,PlanReconcileOutputSchema,JobCancelInputSchema,JobCancelOutputSchema} from './taskBoardPlanJob.js';
import {SourceBackfillPreviewInputSchema,SourceBackfillCreateInputSchema,SourceBackfillControlInputSchema,SourceBackfillPreviewOutputSchema,SourceBackfillReceiptSchema} from './sourceBackfillOperations.js';
export const OperationActorSchema = z.object({
  principal: z.object({
    kind: z.enum(['user', 'agent', 'automation', 'system']),
    id: z.string().min(1)
  }).strict(),
  on_behalf_of_user_id: z.string().nullable(),
  agent_id: z.string().nullable(),
  run_id: z.string().nullable(),
  origin: z.enum(['manual', 'scheduled', 'delegated', 'continuation', 'system_event']),
  effective_origin: z.string(),
  root_run_id: z.string().nullable(),
  continuation_hops: z.number().int().nonnegative(),
  surface: z.enum(['web', 'public_api', 'agent_tool', 'external_mcp', 'system_job']),
  space_id: z.string().min(1)
}).strict();
export type OperationActor = z.infer<typeof OperationActorSchema>;
export const OPERATION_ERROR_CODES = ['authentication_required', 'operation_not_granted', 'operation_not_found', 'operation_version_unsupported', 'operation_invalid_input', 'idempotency_key_required', 'idempotency_key_reused', 'idempotency_in_progress', 'operation_approval_mapping_unavailable', 'operation_approval_state_inconsistent', 'operation_approval_rejected', 'operation_approval_expired', 'operation_approval_superseded', 'operation_result_unavailable', 'operation_invalid_output', 'operation_audit_unavailable', 'operation_temporarily_unavailable', 'operation_internal_error', 'operation_conflict', 'operation_limit_exceeded', 'operation_consent_required', 'operation_policy_denied'] as const;
export type OperationErrorCode = typeof OPERATION_ERROR_CODES[number];
export const OperationErrorSchema = z.object({
  error: z.object({
    code: z.enum(OPERATION_ERROR_CODES),
    domain: z.string(),
    message: z.string(),
    metadata: z.record(z.unknown()),
    retryable: z.boolean(),
    request_id: z.string()
  }).strict()
}).strict();
export type OperationErrorBody = z.infer<typeof OperationErrorSchema>;
export type OperationOutcome<T = unknown> = {
  status: 'succeeded';
  data: T;
} | {
  status: 'pending_approval';
  proposal_id: string;
} | OperationErrorBody;
export interface OperationResponse<T = unknown> {
  http_status: number;
  request_id: string;
  replayed: boolean;
  policy_decision_record_id: string | null;
  body: OperationOutcome<T>;
}
export const ActionCatalogInputSchema = z.object({}).strict();
export const ActionCatalogOutputSchema = z.object({
  actions: z.array(z.object({
    id: z.string(),
    version: z.number().int().positive(),
    title: z.string(),
    kind: z.enum(['command', 'query'])
  }).strict())
}).strict();
const grantId = z.string().min(1).max(36);
export const ActionGrantCreateInputSchema = z.object({
  agent_id: grantId,
  action_id: z.string().min(1).max(128),
  project_id: grantId.nullable().default(null),
  target_run_id: grantId.nullable().default(null),
  resource_kind: z.string().min(1).max(64).nullable().default(null),
  resource_id: z.string().min(1).max(256).nullable().default(null),
  max_uses: z.number().int().positive().max(2147483647).nullable().default(null),
  expires_at: z.string().datetime({offset: true}).nullable().default(null),
}).strict();
export const ActionGrantRevokeInputSchema = z.object({grant_id: grantId}).strict();
export const ActionGrantOutputSchema = z.object({
  id: grantId,
  space_id: grantId,
  agent_id: grantId,
  action_id: z.string(),
  target_run_id: grantId.nullable(),
  project_id: grantId.nullable(),
  resource_kind: z.string().nullable(),
  resource_id: z.string().nullable(),
  granted_by_user_id: grantId,
  status: z.enum(['active', 'revoked', 'expired']),
  expires_at: z.string().datetime().nullable(),
  max_uses: z.number().int().positive().nullable(),
  use_count: z.number().int().nonnegative(),
  last_used_at: z.string().datetime().nullable(),
  created_at: z.string().datetime(),
  revoked_at: z.string().datetime().nullable(),
}).strict();
export const BoardConfigureOperationInputSchema = BoardConfigurationInputSchema.extend({
  project_id: IdSchema.max(36).optional(), reason:z.string().trim().min(1).max(2000).nullable().default(null),
}).strict();
export const BoardConfigureOperationOutputSchema = z.object({
  project_id:IdSchema.max(36), columns_revision:z.string().min(1),
  columns:z.array(ProjectBoardColumnSchema.omit({count:true})),
}).strict();
export const TaskMoveOperationInputSchema = BoardColumnSelectionSchema.extend({
  task_id:IdSchema.max(36), project_id:IdSchema.max(36).optional(),
  reason:z.string().trim().min(1).max(2000).nullable().default(null),
  override_completion:TaskCompletionOverrideSchema.nullable().default(null),
}).strict();
export const TaskMoveOperationOutputSchema = z.object({
  task_id:IdSchema.max(36), project_id:IdSchema.max(36),status:z.enum(TASK_STATUSES),column_id:IdSchema.max(36).nullable(),
}).strict();
// Draft labels and references do not confer orchestrator execution authority.
export const ProjectOperationCreateInputSchema = z.object({
  project_id: IdSchema.max(36),
  kind: z.enum(['custom','source_setup','source_backfill']),
  title: z.string().trim().min(1).max(256),
  intent_text: z.string().trim().nullable().default(null),
  initiating_run_id: IdSchema.max(36).nullable().default(null),
  plan_artifact_id: IdSchema.max(36).nullable().default(null),
  steps: z.array(z.object({title:z.string().trim().min(1).max(256), detail:z.record(z.unknown()).default({})}).strict()).default([]),
}).strict();
export const ProjectOperationCancelInputSchema = z.object({
  project_id: IdSchema.max(36), operation_id: IdSchema.max(36),
}).strict();
export const ProjectOperationCommandOutputSchema = z.object({
  id: IdSchema.max(36), project_id: IdSchema.max(36),
  kind: z.enum(['custom','source_setup','source_backfill','research']),
  status: z.enum(['draft','active','waiting_review','completed','failed','cancelled']),
  version: z.number().int().positive(),
}).strict();
export const PROJECT_DOCUMENT_MIME = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
} as const;

const BASE_OPERATION_SCHEMA_TABLE = {
  ...FILE_OPERATION_SCHEMAS,
  ...ACCOUNT_OPERATION_SCHEMAS,...DAEMON_WORKSPACE_OPERATION_SCHEMAS,
  'knowledge.candidate.extract':{input:KnowledgeExtractionInputSchema,output:KnowledgeExtractionReceiptSchema},
  "workspace.integration.verification.get":{input:WorkspaceVerificationGetInputSchema,output:WorkspaceVerificationViewSchema},
  "workspace.integration.verification.configure":{input:WorkspaceVerificationConfigureInputSchema,output:WorkspaceVerificationViewSchema},
  "workspace.integration.retry":{input:WorkspaceIntegrationRetryInputSchema,output:WorkspaceChangeReceiptSchema},
  "workspace.change.abandon":{input:WorkspaceChangeAbandonInputSchema,output:WorkspaceChangeReceiptSchema},
  "workspace.retention.update":{input:WorkspaceRetentionUpdateInputSchema,output:WorkspaceRetentionReceiptSchema},
  "workspace.change.list":{input:WorkspaceChangeListInputSchema,output:WorkspaceChangeListSchema},
  "workspace.branch.align":{input:WorkspaceBranchAlignInputSchema,output:WorkspaceBranchAlignReceiptSchema},
  "workspace.development_verification.request": { input: DevelopmentVerificationRequestSchema, output: DevelopmentVerificationReceiptSchema },
  "workspace.development_verification.get": { input: DevelopmentVerificationGetSchema, output: DevelopmentVerificationStatusSchema },
  [BROWSER_INTERACTION_ACTION]: { input: BrowserInteractionSchema, output: BrowserInteractionOutputSchema },
  [BROWSER_PAGE_ACTION]: { input: BrowserPageCommandSchema, output: BrowserPageOutputSchema },
  "workspace.change.get":{input:WorkspaceChangeGetInputSchema,output:WorkspaceChangeStatusSchema},
  "workspace.change.complete":{input:WorkspaceChangeCompleteInputSchema,output:WorkspaceChangeReceiptSchema},

  'source.processing.rule.create':{input:SourceProcessingCreateSchema,output:SourceProcessingCreateOutputSchema},
  'source.processing.rule.update':{input:SourceProcessingUpdateSchema,output:SourceProcessingUpdateOutputSchema},
  'source.processing.rule.dispatch':{input:SourceProcessingDispatchSchema,output:SourceDispatchReceiptSchema},
  'source.extraction.dispatch':{input:SourceExtractionDispatchSchema,output:SourceDispatchReceiptSchema},
  'source.channel.create':{input:SourceChannelCreateInputSchema,output:SourceChannelCreateOutputSchema},
  ...NOTE_OBJECT_SCHEMAS,
  ...KNOWLEDGE_OBJECT_SCHEMAS,
  ...RELATION_OPERATION_SCHEMAS,
  ...PUBLICATION_OPERATION_SCHEMAS,
  ...AUTOMATION_CONFIGURATION_OPERATION_SCHEMAS,
  ...SKILL_LOCAL_OPERATION_SCHEMAS,
  ...AUTHORIZATION_REQUEST_OPERATION_SCHEMAS,
  ...SKILL_IO_OPERATION_SCHEMAS,
  ...READER_OPERATION_SCHEMAS,
  ...READER_AGENT_OPERATION_SCHEMAS,
  ...READER_QUESTION_OPERATION_SCHEMAS,
  ...SPACE_OPERATION_SCHEMAS,
  ...EVOLUTION_OPERATION_SCHEMAS,
  ...RUNTIME_CONTEXT_OPERATION_SCHEMAS,
  ...EVOLUTION_ASSET_OPERATION_SCHEMAS,
  ...PROMPT_OPERATION_SCHEMAS,
  ...RUNTIME_CONTEXT_REQUEST_OPERATION_SCHEMAS,
  ...ACADEMIC_OPERATION_SCHEMAS,
  ...KNOWLEDGE_PROPOSAL_SCHEMAS,
  ...OBJECT_SCHEMA_OPERATION_SCHEMAS,
  ...KNOWLEDGE_RETRIEVAL_OPERATION_SCHEMAS,
  ...MEMORY_OPERATION_SCHEMAS,
  ...MEMORY_RETRIEVAL_OPERATION_SCHEMAS,
  ...SOURCE_OBJECT_SCHEMAS,
  ...SOURCE_ITEM_DELETION_SCHEMAS,
  ...NOTE_LINK_SCHEMAS,
  ...NOTE_SOURCE_BLOCK_SCHEMAS,
  ...SOURCE_GOAL_SCHEMAS,
  ...KNOWLEDGE_REVIEW_SCHEMAS,
  ...RESEARCH_WORKSPACE_SCHEMAS,
  ...RESEARCH_EXECUTION_SCHEMAS,
  ...RESEARCH_CONTROL_SCHEMAS,
  ...PROJECT_SUMMARY_DRAFT_SCHEMAS,
  ...PROJECT_WORK_DOCS_OPERATION_SCHEMAS,
  ...IMPORTED_HISTORY_EXTRACTION_SCHEMAS,
  'research.ask_ai':{input:ResearchAdhocInputSchema,output:ResearchAdhocReceiptSchema},
  ...PROJECT_SOURCE_PROPOSAL_SCHEMAS,
  ...PROJECT_CORPUS_SCHEMAS,
  ...PROJECT_FOLDER_SCHEMAS,
  ...PROJECT_FOLDER_IO_SCHEMAS,
  ...PROJECT_INGRESS_SCHEMAS,
  ...PROJECT_EXECUTION_SCHEMAS,
  ...PROJECT_MANAGEMENT_SCHEMAS,
  ...INQUIRY_OPERATION_SCHEMAS,
  ...INQUIRY_AGENT_OPERATION_SCHEMAS,
  ...RESEARCH_AGENT_OPERATION_SCHEMAS,
} as const;
const BASE_OPERATION_SCHEMA_TAIL = {
  ...HOST_COMMAND_OPERATION_SCHEMAS,
  ...HOST_DIRECT_OPERATION_SCHEMAS,
  ...SETTINGS_COMMAND_OPERATION_SCHEMAS,
  ...SETTINGS_DIRECT_OPERATION_SCHEMAS,
  ...AGENT_CHAT_OPERATION_SCHEMAS,
  ...PROJECT_AGENT_OPERATION_SCHEMAS,
  ...AGENT_GROUP_OPERATION_SCHEMAS,
  ...RUN_OPERATION_SCHEMAS,
  ...SESSION_OPERATION_SCHEMAS,
  ...SESSION_QUERY_SCHEMAS,
  'knowledge.note.rollback':{input:NoteRollbackInputSchema,output:NoteControlReceiptSchema},
  'knowledge.note.delete':{input:NoteControlTargetSchema,output:NoteControlReceiptSchema},
  'source.channel.update':{input:SourceMonitorUpdateSchema,output:SourceMonitorOutputSchema},
  'source.channel.scan':{input:SourceMonitorTargetSchema,output:SourceMonitorScanOutputSchema},
  'source.recipe.create':{input:SourceRecipeCreateInputSchema,output:SourceRecipeCreateOutputSchema},
  'source.channel.set_subscription':{input:SourceSubscriptionInputSchema,output:SourceSubscriptionOutputSchema},
  'source.recommendation.decide':{input:SourceRecommendationInputSchema,output:SourceSubscriptionOutputSchema},
  'project.source.bind':{input:ProjectSourceBindInputSchema,output:ProjectSourceBindingOutputSchema},
  'project.source.update':{input:ProjectSourceUpdateInputSchema,output:ProjectSourceBindingOutputSchema},
  'project.source.unbind':{input:ProjectSourceTargetSchema,output:ProjectSourceUnbindOutputSchema},
  'project.source.backfill':{input:ProjectSourceTargetSchema,output:ProjectSourceBackfillOutputSchema},
  'inquiry.thread.create':{input:InquiryThreadCreateInputSchema,output:InquiryThreadCreateReceiptSchema},
  'note.raise_as_question':{input:NoteQuestionInputSchema,output:NoteQuestionReceiptSchema},
  'task.report':{input:TaskReportInputSchema,output:TaskReportOutputSchema},
  'task.complete':{input:TaskCompleteInputSchema,output:TaskCompleteOutputSchema},
  'task.request_review':{input:TaskReviewInputSchema,output:TaskStatusOutputSchema},
  'task.handoff':{input:TaskHandoffInputSchema,output:TaskHandoffOutputSchema},
  'task.set_status':{input:TaskStatusInputSchema,output:TaskStatusOutputSchema},
  'task.delete':{input:TaskDeleteInputSchema,output:TaskDeleteOutputSchema},
  'board.configure':{input:BoardConfigureOperationInputSchema,output:BoardConfigureOperationOutputSchema},
  'task.move_to_column':{input:TaskMoveOperationInputSchema,output:TaskMoveOperationOutputSchema},
  'task.place_in_space_board':{input:TaskSpacePlacementInputSchema,output:TaskSpacePlacementOutputSchema},
  'task.create':{input:TaskCreateOperationInputSchema,output:TaskCreateOperationOutputSchema},
  'task.update':{input:TaskUpdateInputSchema,output:TaskUpdateOutputSchema},
  'task.evaluation.record':{input:TaskEvaluationRecordInputSchema,output:TaskEvaluationRecordOutputSchema},
  'task.plan.request':{input:TaskPlanRequestInputSchema,output:TaskRunReceiptSchema},
  'task.run.create':{input:TaskRunCreateInputSchema,output:TaskRunReceiptSchema},
  'board.create':{input:BoardCreateInputSchema,output:BoardReceiptSchema},
  'board.update':{input:BoardUpdateInputSchema,output:BoardReceiptSchema},
  'plan.execute':{input:PlanExecuteInputSchema,output:PlanExecuteOutputSchema},
  'plan.reconcile':{input:PlanReconcileInputSchema,output:PlanReconcileOutputSchema},
  'job.cancel':{input:JobCancelInputSchema,output:JobCancelOutputSchema},
  'source.backfill.preview':{input:SourceBackfillPreviewInputSchema,output:SourceBackfillPreviewOutputSchema},
  'source.backfill.create_plan':{input:SourceBackfillCreateInputSchema,output:SourceBackfillReceiptSchema},
  'source.backfill.pause':{input:SourceBackfillControlInputSchema,output:SourceBackfillReceiptSchema},
  'source.backfill.resume':{input:SourceBackfillControlInputSchema,output:SourceBackfillReceiptSchema},
  'project.operation.create': {input:ProjectOperationCreateInputSchema, output:ProjectOperationCommandOutputSchema},
  'project.operation.cancel': {input:ProjectOperationCancelInputSchema, output:ProjectOperationCommandOutputSchema},
  'policy.action_grant.create':{input:ActionGrantCreateInputSchema,output:ActionGrantOutputSchema},
  'policy.action_grant.revoke':{input:ActionGrantRevokeInputSchema,output:ActionGrantOutputSchema},
  'system.actions.list': {
    input: ActionCatalogInputSchema,
    output: ActionCatalogOutputSchema
  }
} as const;
export const OPERATION_SCHEMA_TABLE:typeof CONTEXT_OPS_OPERATION_SCHEMAS & typeof CONTENT_RETRIEVAL_OPERATION_SCHEMAS & typeof RESEARCH_STRATEGY_OPERATION_SCHEMAS & typeof CROSS_SPACE_RETRIEVAL_OPERATION_SCHEMAS & typeof ATTENTION_OPERATION_SCHEMAS & typeof INFORMATION_CENTER_OPERATION_SCHEMAS & typeof MY_NOTES_OPERATION_SCHEMAS & typeof PERSONAL_MEMORY_GRANT_OPERATION_SCHEMAS & typeof PLUGIN_DATA_ACCESS_OPERATION_SCHEMAS & typeof PLUGIN_PROJECT_BINDING_OPERATION_SCHEMAS & typeof CAPTURE_FILING_OPERATION_SCHEMAS & typeof CROSS_SPACE_SETTING_OPERATION_SCHEMAS & typeof LEARNING_OPERATION_SCHEMAS & typeof CALENDAR_OPERATION_SCHEMAS & typeof FOCUS_OPERATION_SCHEMAS & typeof GRAPH_OPERATION_SCHEMAS & typeof ACTIVITY_OPERATION_SCHEMAS & typeof DIGEST_OPERATION_SCHEMAS & typeof INTEREST_OPERATION_SCHEMAS & typeof READING_OPERATION_SCHEMAS & typeof BASE_OPERATION_SCHEMA_TABLE & typeof AGENT_OPERATION_SCHEMAS & typeof BASE_OPERATION_SCHEMA_TAIL & typeof AUTOMATION_FIRE_OPERATION_SCHEMAS & typeof PROPOSAL_CONSENT_OPERATION_SCHEMAS & typeof PROPOSAL_REJECTION_OPERATION_SCHEMAS & typeof PROPOSAL_APPLY_OPERATION_SCHEMAS & typeof BUNDLE_DECISION_OPERATION_SCHEMAS & typeof GMAIL_OPERATION_SCHEMAS & typeof COLLABORATION_OPERATION_SCHEMAS & typeof ROOM_OPERATION_SCHEMAS & typeof MONITORING_STATUS_OPERATION_SCHEMAS & typeof SCHEDULE_OPERATION_SCHEMAS & typeof SCHEDULE_REQUEST_OPERATION_SCHEMAS & typeof WORK_CENTER_OPERATION_SCHEMAS & typeof PROJECT_RESOURCE_OPERATION_SCHEMAS = {
 ...CONTEXT_OPS_OPERATION_SCHEMAS,...CONTENT_RETRIEVAL_OPERATION_SCHEMAS,...RESEARCH_STRATEGY_OPERATION_SCHEMAS,...CROSS_SPACE_RETRIEVAL_OPERATION_SCHEMAS,...ATTENTION_OPERATION_SCHEMAS,...INFORMATION_CENTER_OPERATION_SCHEMAS,...MY_NOTES_OPERATION_SCHEMAS,...PERSONAL_MEMORY_GRANT_OPERATION_SCHEMAS,...PLUGIN_DATA_ACCESS_OPERATION_SCHEMAS,...PLUGIN_PROJECT_BINDING_OPERATION_SCHEMAS,...CAPTURE_FILING_OPERATION_SCHEMAS,...CROSS_SPACE_SETTING_OPERATION_SCHEMAS,...LEARNING_OPERATION_SCHEMAS,...CALENDAR_OPERATION_SCHEMAS,...FOCUS_OPERATION_SCHEMAS,...GRAPH_OPERATION_SCHEMAS,...ACTIVITY_OPERATION_SCHEMAS,...DIGEST_OPERATION_SCHEMAS,...INTEREST_OPERATION_SCHEMAS,...READING_OPERATION_SCHEMAS,...BASE_OPERATION_SCHEMA_TABLE,...AGENT_OPERATION_SCHEMAS,...BASE_OPERATION_SCHEMA_TAIL,...AUTOMATION_FIRE_OPERATION_SCHEMAS,...PROPOSAL_CONSENT_OPERATION_SCHEMAS,...PROPOSAL_REJECTION_OPERATION_SCHEMAS,...PROPOSAL_APPLY_OPERATION_SCHEMAS,...BUNDLE_DECISION_OPERATION_SCHEMAS,...GMAIL_OPERATION_SCHEMAS,...COLLABORATION_OPERATION_SCHEMAS,...ROOM_OPERATION_SCHEMAS,...MONITORING_STATUS_OPERATION_SCHEMAS,...SCHEDULE_OPERATION_SCHEMAS,...SCHEDULE_REQUEST_OPERATION_SCHEMAS,...WORK_CENTER_OPERATION_SCHEMAS,...PROJECT_RESOURCE_OPERATION_SCHEMAS};
export type OperationId = keyof typeof OPERATION_SCHEMA_TABLE;
export type OperationInput<Id extends OperationId> = z.input<(typeof OPERATION_SCHEMA_TABLE)[Id]['input']>;
export type OperationOutput<Id extends OperationId> = z.output<(typeof OPERATION_SCHEMA_TABLE)[Id]['output']>;
