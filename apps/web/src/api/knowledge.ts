import type { MyNotesFolderCounts, MyNotesOrganizer, MyNotesChange, MyNotesPage } from "@rainver/protocol"
import type { NoteQueryRequest, NoteQueryResult } from '@rainver/protocol'
import type { NoteBlockReference, NoteBlockReferenceRead } from '@rainver/protocol'
import { sessionEpoch } from '../lib/sessionResidue'
import type {
  ClaimCandidatePacketCreateRequestInput,
  ClaimCandidatePacketCreateResponse,
  ClaimContradictionScanRequestInput,
  ClaimContradictionScanResponse,
  ContentAccessLogList,
  ContentAccessPolicy,
  ContentAccessUpdate,
  ContentDemotionDisclosure,
  ContentVisibility,
  EntityLink,
  NoteBlockBacklink,
  FocusArea,
  FocusAreaContents,
  KnowledgeCreateProposalBody,
  KnowledgeItem,
  KnowledgeItemSummary,
  KnowledgeRelation,
  KnowledgeRelationProposalBody,
  KnowledgeSourceSummary,
  KnowledgeSummary,
  KnowledgeUpdateProposalBody,
  Memory,
  MemoryMaintenanceJob,
  MemoryMaintenanceJobRunResponse,
  MemoryMaintenanceReport,
  MemoryMaintenanceScanRequestInput,
  MemoryProposalRevisionRequest,
  MemoryVersion,
  Note,
  NoteCollection,
  NoteCollectionCreateBody,
  NoteCollectionUpdateBody,
  NoteCreateBody,
  NoteJotBody,
  NoteLinkCreateBody,
  NoteProjectShare,
  NotePromoteBody,
  NoteRevision,
  NoteSummary,
  NoteTreeEntry,
  NoteUpdateBody,
  NotesTreeReorderBody,
  ObjectSchemaExportManifest,
  ObjectSchemaImportRequestInput,
  ObjectSchemaImportResponse,
  ObjectSchemaSuggestionScanRequestInput,
  ObjectSchemaSuggestionScanResponse,
  Page,
  Proposal,
  RelationDiscoveryScanRequestInput,
  RelationDiscoveryScanResponse,
  RetrievalBriefRequest,
  RetrievalBriefResponse,
  RetrievalCalibrationDecisionRequest,
  RetrievalCalibrationDecisionResponse,
  RetrievalDiagnosticsReportRequest,
  RetrievalDiagnosticsReportResponse,
  RetrievalExplainRequest,
  RetrievalExplainResponse,
  RetrievalFeedbackRequest,
  RetrievalFeedbackResponse,
  RetrievalMaintenanceScanRequestInput,
  RetrievalMaintenanceScanResponse,
  RetrievalObjectType,
  RetrievalSearchRequest,
  RetrievalSearchResponse,
  SpaceObjectProfileCreateProposalRequestInput,
  SpaceObjectProfilePage,
  SpaceObjectProfileStatus,
  SpaceObjectProfileUpdateProposalRequestInput,
} from '../types/api'
import { proposalsApi } from './artifacts'
import { contentRequest } from './jobReads'
import { callOperation, commandReceipt, noteObjectCall, projectManagementCall, operationAt } from './operations'
import { pollRead, READ_PENDING } from './pollRead'
import { accountFetch, accountHeaders, BASE, get, post, streamRefusal, type RequestOptions } from './transport'
import type {
  ContentPublication,
  ContentPublicationList,
  CreatePublicationRequest,
  GraphProjection,
  GraphProjectionViewMode,
  OperationInput,
  PublicationImport,
} from '@rainver/protocol'

// ── Content access and targeted publication ───────────────────────────────
export const contentAccessApi = {
  get: (resourceType: string, resourceId: string, options?: RequestOptions) =>
    get<ContentAccessPolicy>(`/content-access/${encodeURIComponent(resourceType)}/${encodeURIComponent(resourceId)}`, options),
  /** Keyed command, then the policy reread under current access (Memory answers with its new version's id). */
  update: async (resourceType: string, resourceId: string, body: ContentAccessUpdate, idempotencyKey: string = crypto.randomUUID(), options?: RequestOptions): Promise<ContentAccessPolicy> => {
    const receipt = await commandReceipt('content.access.update', { ...body, resource_type: resourceType, resource_id: resourceId }, idempotencyKey, options)
    return contentAccessApi.get(receipt.resource_type, receipt.resource_id, options)
  },
  accessLogs: (resourceType: string, resourceId: string, options?: RequestOptions, limit = 50, offset = 0) =>
    get<ContentAccessLogList>(`/content-access/${encodeURIComponent(resourceType)}/${encodeURIComponent(resourceId)}/access-logs?limit=${limit}&offset=${offset}`, options),
  /** Keyed disclosure command; the recorded exposure is read back by its owner-only reader. */
  discloseDemotion: async (resourceType: string, resourceId: string, targetVisibility: Exclude<ContentVisibility, 'space_shared'>, idempotencyKey: string = crypto.randomUUID(), options?: RequestOptions): Promise<ContentDemotionDisclosure> => {
    const receipt = await commandReceipt('content.demotion.disclose', { resource_type: resourceType, resource_id: resourceId, target_visibility: targetVisibility }, idempotencyKey, options)
    return get<ContentDemotionDisclosure>(`/content-access/${encodeURIComponent(receipt.resource_type)}/${encodeURIComponent(receipt.resource_id)}/demotion-disclosures/${encodeURIComponent(receipt.confirmation_id)}`, options)
  },
}

export const focusAreasApi = {
  list: (includeArchived = false, options?: RequestOptions) =>
    get<FocusArea[]>(`/focus-areas${includeArchived ? '?include_archived=true' : ''}`, options),
  get: (id: string) =>
    get<FocusArea>(`/focus-areas/${encodeURIComponent(id)}`),
  create: (body: { name: string; description?: string | null }, key:string=crypto.randomUUID(), options?: RequestOptions) =>
    commandReceipt('focus_area.create', body, key, options),
  update: (id: string, body: { name?: string; description?: string | null }, key:string=crypto.randomUUID()) =>
    commandReceipt('focus_area.update', {...body,focus_area_id:id}, key),
  /** Each list continues from its own cursor; an omitted cursor reads that list's first page. */
  contents: (id: string, params: { projects_cursor?: string; objects_cursor?: string; limit?: number } = {}) => {
    const q: Record<string, string> = {}
    if (params.projects_cursor !== undefined) q.projects_cursor = params.projects_cursor
    if (params.objects_cursor !== undefined) q.objects_cursor = params.objects_cursor
    if (params.limit !== undefined) q.limit = String(params.limit)
    const search = new URLSearchParams(q).toString()
    return get<FocusAreaContents>(`/focus-areas/${encodeURIComponent(id)}/contents${search ? `?${search}` : ''}`)
  },
  setForObject: async (objectId: string, focusAreaId: string | null, key:string=crypto.randomUUID(), options?: RequestOptions):Promise<void> => {
    await commandReceipt('focus_area.object.set', {object_id:objectId,focus_area_id:focusAreaId}, key, options)
  },
  setForProject: async (projectId:string,focusAreaId:string|null,key:string=crypto.randomUUID()) => {await projectManagementCall('project.focus_area.set',{project_id:projectId,focus_area_id:focusAreaId},key);},
}

export const publicationsApi = {
  list: (view: 'received' | 'published' = 'received', options: RequestOptions = {}) =>
    get<ContentPublicationList>(`/publications?view=${view}`, options),
  get: (publicationId: string) =>
    get<ContentPublication>(`/publications/${encodeURIComponent(publicationId)}`),
  create: (body: CreatePublicationRequest, key:string = crypto.randomUUID(), options?: RequestOptions) =>
    operationAt<ContentPublication>('POST', '/publications', body, key, options),
  import: (publicationId: string, key:string = crypto.randomUUID(), options?: RequestOptions) =>
    operationAt<PublicationImport>('POST', `/publications/${encodeURIComponent(publicationId)}/import`, {}, key, options),
  revoke: (publicationId: string, key:string = crypto.randomUUID(), options?: RequestOptions) =>
    operationAt<ContentPublication>('POST', `/publications/${encodeURIComponent(publicationId)}/revoke`, {}, key, options),
}

// ── Memory ────────────────────────────────────────────────────────────────
export const memoryApi = {
  list: (params: {
    scope?: string
    namespace?: string
    type?: string
    status?: string
    project_id?: string
    agent_id?: string
    /** `agent` = what the Agents have written on their own (ADR 0003 §2). */
    created_by?: 'agent' | 'user'
    since?: string
    session?: string
    run?: string
    limit?: number
    offset?: number
  } = {}, options: RequestOptions = {}) => {
    const q: Record<string, string> = {}
    if (params.scope !== undefined) q.scope = params.scope
    if (params.namespace !== undefined) q.namespace = params.namespace
    if (params.type !== undefined) q.type = params.type
    if (params.status !== undefined) q.status = params.status
    if (params.project_id !== undefined) q.project_id = params.project_id
    if (params.agent_id !== undefined) q.agent_id = params.agent_id
    if (params.created_by !== undefined) q.created_by = params.created_by
    if (params.since !== undefined) q.since = params.since
    if (params.session !== undefined) q.session = params.session
    if (params.run !== undefined) q.run = params.run
    if (params.limit !== undefined) q.limit = String(params.limit)
    if (params.offset !== undefined) q.offset = String(params.offset)
    return get<Page<Memory>>('/memory?' + new URLSearchParams(q), options)
  },
  get: (id: string, options: RequestOptions = {}) => get<Memory>(`/memory/${id}`, options),
  create: async (data: OperationInput<'memory.propose_create'>, key: string = crypto.randomUUID(), options: RequestOptions = {}) => {
    const receipt = await commandReceipt('memory.propose_create', data, key, options)
    return proposalsApi.get(receipt.id, {spaceId: receipt.space_id})
  },
  update: async (id: string, data: Omit<OperationInput<'memory.propose_update'>, 'memory_id'>, key: string = crypto.randomUUID()) => {
    const receipt = await commandReceipt('memory.propose_update', {...data, memory_id: id}, key)
    return proposalsApi.get(receipt.id, {spaceId: receipt.space_id})
  },
  // 200 with the archived entry when it is the caller's own; 202 with a
  // proposal when it is someone else's (ADR 0003 §3).
  delete: async (id: string, key: string = crypto.randomUUID(), options: RequestOptions = {}): Promise<Memory | Proposal> => {
    const receipt = await commandReceipt('memory.archive', {memory_id: id}, key, options)
    return receipt.outcome === 'archived' ? memoryApi.get(receipt.id, {spaceId: receipt.space_id}) : proposalsApi.get(receipt.id, {spaceId: receipt.space_id})
  },
  restore: async (id: string, key: string = crypto.randomUUID(), options: RequestOptions = {}): Promise<Memory> => {
    const receipt = await commandReceipt('memory.restore', {memory_id: id}, key, options)
    return memoryApi.get(receipt.id, {spaceId: receipt.space_id})
  },
  // Undo one revision in a single action — archive what is there, bring back
  // what it replaced. An Agent's persona has to be reversed this way: it must
  // always have one, so archiving the head alone would leave it with none.
  revert: async (id: string, key: string = crypto.randomUUID(), options: RequestOptions = {}): Promise<Memory> => {
    const receipt = await commandReceipt('memory.revert', {memory_id: id}, key, options)
    return memoryApi.get(receipt.id, {spaceId: receipt.space_id})
  },
  versions: (id: string) =>
    get<{ items: MemoryVersion[] }>(`/memory/${id}/versions`),
  // The revision a maintenance finding asked for, written into its pending
  // update; accepting the proposal is still a separate decision.
  reviseProposal: async (proposalId: string, body: MemoryProposalRevisionRequest, key: string = crypto.randomUUID()) => {
    const receipt = await commandReceipt('memory.proposal.revise', {...body, proposal_id: proposalId}, key)
    return proposalsApi.get(receipt.id, {spaceId: receipt.space_id})
  },
  search: (data: { query: string; scope?: string; namespace?: string; type?: string; limit?: number }) =>
    // Memory search is identity-scoped server-side; do not send space_id/user_id.
    contentRequest<Memory[]>('memory.search.request', data),
  retrievalSearch: (data: RetrievalSearchRequest, options: RequestOptions = {}) =>
    contentRequest<RetrievalSearchResponse>('memory.retrieval.search.request', data, undefined, options),
  retrievalBrief: (data: RetrievalBriefRequest, options?: RequestOptions) =>
    contentRequest<RetrievalBriefResponse>('memory.retrieval.brief.request', data, undefined, options),
  feedback: async (data: RetrievalFeedbackRequest, key: string = crypto.randomUUID(), options: RequestOptions = {}): Promise<RetrievalFeedbackResponse> => {
    await commandReceipt('memory.retrieval.feedback', data, key, options)
    return { ok: true }
  },
  maintenanceScan: (data: MemoryMaintenanceScanRequestInput = {}, options?: RequestOptions) =>
    contentRequest<MemoryMaintenanceReport>('memory.maintenance.scan', data, undefined, options),
  createMaintenanceJob: (data: MemoryMaintenanceScanRequestInput = {}) =>
    contentRequest<MemoryMaintenanceJob>('memory.maintenance.job.create', data),
  getMaintenanceJob: (jobId: string) =>
    get<MemoryMaintenanceJob>(`/memory/maintenance/jobs/${jobId}`),
  runMaintenanceJob: (jobId: string) =>
    contentRequest<MemoryMaintenanceJobRunResponse>('memory.maintenance.job.run', {job_id:jobId}),
}

// ── Knowledge ─────────────────────────────────────────────────────────────
export const knowledgeApi = {
  getClaim: (id: string, options?: RequestOptions) =>
    get<{ title: string; claim_text: string | null }>(`/knowledge/claims/${encodeURIComponent(id)}`, options),
  list: (params: {
    knowledge_kind?: string
    status?: string
    visibility?: string
    q?: string
    limit?: number
    offset?: number
  } = {}, options?: RequestOptions) => {
    const q: Record<string, string> = {}
    if (params.knowledge_kind !== undefined) q.knowledge_kind = params.knowledge_kind
    if (params.status !== undefined) q.status = params.status
    if (params.visibility !== undefined) q.visibility = params.visibility
    if (params.q !== undefined) q.q = params.q
    if (params.limit !== undefined) q.limit = String(params.limit)
    if (params.offset !== undefined) q.offset = String(params.offset)
    return get<Page<KnowledgeItemSummary>>('/knowledge/items?' + new URLSearchParams(q), options)
  },
  get: (id: string) => get<KnowledgeItem>(`/knowledge/items/${id}`),
  relations: (id: string) => get<KnowledgeRelation[]>(`/knowledge/items/${id}/relations`),
  backlinks: (id: string) => get<EntityLink[]>(`/knowledge/items/${id}/backlinks`),
  proposeCreate: async (body: KnowledgeCreateProposalBody, key: string = crypto.randomUUID(), options: RequestOptions = {}) => {
    const receipt = await commandReceipt('knowledge.item.propose_create', body, key, options)
    return proposalsApi.get(receipt.id, {spaceId: receipt.space_id})
  },
  proposeUpdate: async (id: string, body: KnowledgeUpdateProposalBody, key: string = crypto.randomUUID()) => {
    const receipt = await commandReceipt('knowledge.item.propose_update', {...body, item_id:id}, key)
    return proposalsApi.get(receipt.id, {spaceId: receipt.space_id})
  },
  proposeArchive: async (id: string, key: string = crypto.randomUUID()) => {
    const receipt = await commandReceipt('knowledge.item.propose_archive', {item_id:id}, key)
    return proposalsApi.get(receipt.id, {spaceId: receipt.space_id})
  },
  proposeRelation: async (body: KnowledgeRelationProposalBody, key: string = crypto.randomUUID()) => {
    const receipt = await commandReceipt('knowledge.relation.propose_create', {
      from_object_id: body.from_object_id,
      to_object_id: body.to_object_id,
      link_type: body.link_type,
      status: body.status,
      confidence: body.confidence,
      evidence_summary: body.evidence_summary,
      rationale: body.rationale,
      metadata: { endpoint_type: 'knowledge_item', requested_link_type: body.link_type },
    }, key)
    return proposalsApi.get(receipt.id, {spaceId: receipt.space_id})
  },
  proposeRelationArchive: async (id: string, key: string = crypto.randomUUID()) => {
    const receipt = await commandReceipt('knowledge.relation.propose_archive', {relation_id:id}, key)
    return proposalsApi.get(receipt.id, {spaceId: receipt.space_id})
  },
  summary: (options?: RequestOptions) => get<KnowledgeSummary>('/knowledge/summary', options),
  search: (data: RetrievalSearchRequest, options?: RequestOptions) =>
    contentRequest<RetrievalSearchResponse>('knowledge.retrieval.search.request', data, undefined, options),
  brief: (data: RetrievalBriefRequest, options?: RequestOptions) =>
    contentRequest<RetrievalBriefResponse>('knowledge.retrieval.brief.request', data, undefined, options),
  diagnosticsReport: (data: RetrievalDiagnosticsReportRequest, options?: RequestOptions) =>
    contentRequest<RetrievalDiagnosticsReportResponse>('knowledge.eval.diagnostics.report', data, undefined, options),
  calibrationDecision: (data: RetrievalCalibrationDecisionRequest, options?: RequestOptions) =>
    contentRequest<RetrievalCalibrationDecisionResponse>('knowledge.eval.calibration.record', data, undefined, options),
  maintenanceScan: (data: RetrievalMaintenanceScanRequestInput = {}, options?: RequestOptions) =>
    contentRequest<RetrievalMaintenanceScanResponse>('knowledge.maintenance.scan', data, undefined, options),
  claimCandidatePacket: (data: ClaimCandidatePacketCreateRequestInput, options?: RequestOptions) =>
    contentRequest<ClaimCandidatePacketCreateResponse>('knowledge.claim.candidate_packet.create', data, undefined, options),
  contradictionScan: (data: ClaimContradictionScanRequestInput = {}) =>
    contentRequest<ClaimContradictionScanResponse>('knowledge.claim.contradictions.scan', data),
  relationDiscoveryScan: (data: RelationDiscoveryScanRequestInput = {}) =>
    contentRequest<RelationDiscoveryScanResponse>('knowledge.relation.discovery.scan', data),
  explain: (data: RetrievalExplainRequest, options?: RequestOptions) =>
    contentRequest<RetrievalExplainResponse>('knowledge.retrieval.explain.request', data, undefined, options),
  feedback: async (data: RetrievalFeedbackRequest, key: string = crypto.randomUUID(), options: RequestOptions = {}): Promise<RetrievalFeedbackResponse> => {
    await commandReceipt('knowledge.retrieval.feedback', data, key, options)
    return { ok: true }
  },
}

export interface GraphProjectionQuery {
  mode?: Exclude<GraphProjectionViewMode, 'debug'>
  root_id?: string
  depth?: number
  node_kinds?: string[]
  edge_kinds?: string[]
  q?: string
  project_id?: string
  lens_id?: string
  limit?: number
  include_clusters?: boolean
}

interface GraphViewStateRecord {
  scope_key: string
  state_json: Record<string, unknown>
  updated_at: string | null
}

export const graphApi = {
  projection: (params: GraphProjectionQuery = {}) => {
    const q = new URLSearchParams()
    if (params.mode) q.set('mode', params.mode)
    if (params.root_id) q.set('root_id', params.root_id)
    if (params.depth !== undefined) q.set('depth', String(params.depth))
    if (params.node_kinds?.length) q.set('node_kinds', params.node_kinds.join(','))
    if (params.edge_kinds?.length) q.set('edge_kinds', params.edge_kinds.join(','))
    if (params.q) q.set('q', params.q)
    if (params.project_id) q.set('project_id', params.project_id)
    if (params.lens_id) q.set('lens_id', params.lens_id)
    if (params.limit !== undefined) q.set('limit', String(params.limit))
    if (params.include_clusters !== undefined) q.set('include_clusters', String(params.include_clusters))
    return get<GraphProjection>(`/graph/projection${q.size ? '?' + q : ''}`)
  },
  getViewState: (scopeKey: string) =>
    get<GraphViewStateRecord>(`/graph/view-state?scope_key=${encodeURIComponent(scopeKey)}`),
  saveViewState: async (scopeKey: string, stateJson: Record<string, unknown>, key: string = crypto.randomUUID()): Promise<GraphViewStateRecord> => {
    const {space_id: _space, user_id: _user, ...state} = await commandReceipt('graph.view_state.save', {scope_key:scopeKey,state_json:stateJson}, key)
    return state
  },
}

export const objectSchemaApi = {
  exportSchema: () =>
    get<ObjectSchemaExportManifest>('/knowledge/object-schema/export'),
  importSchema: async (body: ObjectSchemaImportRequestInput, key: string = crypto.randomUUID()): Promise<ObjectSchemaImportResponse> => {
    const {space_id: _space, ...result} = await commandReceipt('knowledge.object_schema.propose_import', body, key)
    return result
  },
  suggestionScan: (body: ObjectSchemaSuggestionScanRequestInput = {}) =>
    contentRequest<ObjectSchemaSuggestionScanResponse>('knowledge.object_schema.suggestions.scan', body),
  listKinds: (params: {
    base_object_type?: RetrievalObjectType
    status?: SpaceObjectProfileStatus
    limit?: number
    offset?: number
  } = {}, options?: RequestOptions) => {
    const q: Record<string, string> = {}
    if (params.base_object_type !== undefined) q.base_object_type = params.base_object_type
    if (params.status !== undefined) q.status = params.status
    if (params.limit !== undefined) q.limit = String(params.limit)
    if (params.offset !== undefined) q.offset = String(params.offset)
    return get<SpaceObjectProfilePage>('/knowledge/object-schema/profiles?' + new URLSearchParams(q), options)
  },
  proposeCreateKind: async (body: SpaceObjectProfileCreateProposalRequestInput, key: string = crypto.randomUUID()) => {
    const receipt = await commandReceipt('knowledge.object_kind.propose_create', body, key)
    return proposalsApi.get(receipt.id, {spaceId: receipt.space_id})
  },
  proposeUpdateKind: async (id: string, body: SpaceObjectProfileUpdateProposalRequestInput, key: string = crypto.randomUUID()) => {
    const receipt = await commandReceipt('knowledge.object_kind.propose_update', {...body, profile_id: id}, key)
    return proposalsApi.get(receipt.id, {spaceId: receipt.space_id})
  },
  proposeDeprecateKind: async (id: string, body: { rationale?: string } = {}, key: string = crypto.randomUUID()) => {
    const receipt = await commandReceipt('knowledge.object_kind.propose_deprecate', {...body, profile_id: id}, key)
    return proposalsApi.get(receipt.id, {spaceId: receipt.space_id})
  },
  proposeArchiveKind: async (id: string, key: string = crypto.randomUUID()) => {
    const receipt = await commandReceipt('knowledge.object_kind.propose_archive', {profile_id: id}, key)
    return proposalsApi.get(receipt.id, {spaceId: receipt.space_id})
  },
}

// ── Notes (working knowledge; direct CRUD) ─────────────────────────────────
async function currentNote(receipt:{id:string;space_id:string}){return get<Note>(`/knowledge/notes/${encodeURIComponent(receipt.id)}`,{spaceId:receipt.space_id});}

async function currentCollection(receipt:{id:string;space_id:string}){const rows=await get<NoteCollection[]>('/notes/collections',{spaceId:receipt.space_id});const row=rows.find(r=>r.id===receipt.id);if(!row)throw new Error('Collection no longer available');return row;}

export const notesCollectionsApi = {
  operations: {
    create: (body: NoteCollectionCreateBody, key: string, options: RequestOptions) =>
      noteObjectCall('knowledge.collection.create', body, key, options),
    update: (id: string, changes: NoteCollectionUpdateBody, expect: string, key: string, options: RequestOptions) =>
      noteObjectCall('knowledge.collection.update', { collection_id: id, changes, expect_updated_at: expect }, key, options),
    delete: (id: string, expect: string, key: string, options: RequestOptions) =>
      noteObjectCall('knowledge.collection.delete', { collection_id: id, expect_updated_at: expect }, key, options),
  },
  list: (options?: RequestOptions) => get<NoteCollection[]>('/notes/collections', options),
  /**
   * The Project's notes folder, created on first use. The Project notes surface
   * is hoisted to it, so it has to exist before the surface can show anything.
   */
  ensureForProject: async (projectId:string,key:string=crypto.randomUUID(),options?:RequestOptions) => currentCollection(await noteObjectCall('knowledge.collection.ensure_project',{project_id:projectId},key,options)),
  create: async (body:NoteCollectionCreateBody,key:string=crypto.randomUUID(),options?:RequestOptions) => currentCollection(await noteObjectCall('knowledge.collection.create',body,key,options)),
  update: async (id:string,body:NoteCollectionUpdateBody,key:string=crypto.randomUUID(),options?:RequestOptions) => currentCollection(await noteObjectCall('knowledge.collection.update',{collection_id:id,changes:body},key,options)),
  delete: async (id:string,key:string=crypto.randomUUID(),options?:RequestOptions) => {await noteObjectCall('knowledge.collection.delete',{collection_id:id},key,options)},
  /** Makes a folder of the Note, which becomes its home. */
  fromNote: (spaceId: string, noteId: string, name: string, parentId: string | null) =>
    noteObjectCall('knowledge.collection.create', { name, parent_id: parentId, home_note_id: noteId }, crypto.randomUUID(), { spaceId }),
  /** Takes that back: what is in the folder moves up. */
  dissolve: (spaceId: string, id: string) =>
    noteObjectCall('knowledge.collection.delete', { collection_id: id, keep_notes: true }, crypto.randomUUID(), { spaceId }),
}

/**
 * Discuss and edit the Project's notes. The routes are Project-level.
 * Do not put them under `.../research/`.
 */
type NotebookChatReply={session_id:string;run_id:string;ok:boolean;reply?:string;error?:string;notebook_review?:true;notebook_edit?:{note_id:string;version:number;conflict:boolean}|null;daily_limit:number;daily_used:number};

type NotebookChatInput = Omit<OperationInput<'project.notebook.chat'>, 'project_id'>

function submitNotebookChat(projectId: string, body: NotebookChatInput, key: string, options: RequestOptions) {
  return projectManagementCall('project.notebook.chat', { project_id: projectId, ...body }, key, options)
}

export const projectNotebookChatApi = {
  submit: submitNotebookChat,
  send: async(projectId:string,body:{message:string;session_id?:string;source_item_ids?:string[];execution:{model_provider_id:string;model_name?:string}},key:string=crypto.randomUUID()):Promise<NotebookChatReply> => {
    const epoch = sessionEpoch()
    const receipt = await submitNotebookChat(projectId, body, key, {})
    return pollRead({
      epoch, timeoutMs: 120_000, intervalMs: 500,
      sessionChanged: 'The session changed while waiting for the notebook reply',
      timedOut: () => new Error('The reply is still being prepared. Reopen this conversation shortly.'),
    }, signal => get<NotebookChatReply & { pending: boolean }>(
      `/projects/${encodeURIComponent(receipt.project_id)}/notebook-chat/${encodeURIComponent(receipt.run_id)}`,
      { spaceId: receipt.space_id, signal },
    ), result => result.pending ? READ_PENDING : result)
  },
}

export const notesTreeApi = {
  entries: (collectionIds: string[] | null, after?: string, noteId?: string) => {
    const q = new URLSearchParams({ view: 'tree' })
    if (collectionIds) q.set('collection_ids', collectionIds.join(','))
    if (after) q.set('after', after)
    if (noteId) q.set('note_id', noteId)
    return get<{ items: NoteTreeEntry[]; next_cursor: string | null }>(`/knowledge/notes?${q}`)
  },
  reorder: (body:NotesTreeReorderBody,key:string=crypto.randomUUID(),options?:RequestOptions) => noteObjectCall('knowledge.note.tree.reorder',body,key,options),
}

function updateNoteReceipt(id: string, body: NoteUpdateBody, key: string, options?: RequestOptions) {
  return noteObjectCall('knowledge.note.update', { note_id: id, changes: body }, key, options)
}

async function trashNoteReceipt(id: string, key: string = crypto.randomUUID(), options?: RequestOptions) {
  const result = await callOperation('knowledge.note.delete', { note_id: id }, key, options)
  if (!('status' in result) || result.status !== 'succeeded') throw new Error('Note trash action did not complete')
  return result.data
}

export const notesApi = {
  trashReceipt: trashNoteReceipt,
  /** The home of a folder or Project: a Project's is for its members to read, any other its creator's alone. */
  createHome: (spaceId: string, body: NoteCreateBody, key: string, signal: AbortSignal) =>
    noteObjectCall('knowledge.note.create', { ...body, folder_home: true, visibility: body.primary_project_id ? 'space_shared' : 'private' }, key, { spaceId, signal }),
  createPrivate: (spaceId: string, body: NoteCreateBody, key: string, signal: AbortSignal) =>
    noteObjectCall('knowledge.note.create', { ...body, visibility: 'private' }, key, { spaceId, signal }),
  personalGraph: (params: URLSearchParams, signal?: AbortSignal) =>
    get<import('@rainver/protocol').MyNoteGraph>('/me/notes/graph?' + params, { signal, includeSpaceContext: false }),
  citations: (root: string, signal: AbortSignal) =>
    get<Pick<import('@rainver/protocol').MyNoteGraph, 'incoming' | 'outgoing'>>(
      '/me/notes/graph?' + new URLSearchParams({ root, citations: 'only' }), { signal, includeSpaceContext: false }),
  preview: async (host: string, hostSpace: string, pointer: import('@rainver/protocol').NotePointer, signal: AbortSignal, etag?: string) => {
    const params = new URLSearchParams({ host, hostSpace, noteId: pointer.noteId, spaceId: pointer.spaceId })
    if (pointer.sourceBlockId) params.set('sourceBlockId', pointer.sourceBlockId)
    if (pointer.version) params.set('version', String(pointer.version))
    const startedIn = sessionEpoch()
    const response = await accountFetch(BASE + '/me/notes/preview?' + params, {
      signal, cache: 'no-store', headers: { ...accountHeaders(), ...(etag ? { 'If-None-Match': etag } : {}) },
    })
    if (response.status === 304 && etag) return null
    if (!response.ok) throw await streamRefusal(response, 'Reference unavailable', startedIn, signal)
    return { body: await response.json() as import('@rainver/protocol').MyNotePreview, etag: response.headers.get('ETag') ?? undefined }
  },
  mine: (params: URLSearchParams, signal?: AbortSignal) =>
    get<MyNotesPage>('/me/notes?' + params, { signal, includeSpaceContext: false }),
  folderCounts: (place: Record<string, string>, signal?: AbortSignal) =>
    get<MyNotesFolderCounts>('/me/notes/folder-counts?' + new URLSearchParams(place), { signal, includeSpaceContext: false }),
  organizer: (signal?: AbortSignal) =>
    get<MyNotesOrganizer>('/me/notes/organizer', { signal, includeSpaceContext: false }),
  organize: (change: MyNotesChange, key = crypto.randomUUID()) =>
    operationAt<{ updated: true }>('PATCH', '/me/notes/organizer', change, key, { includeSpaceContext: false }),
  evaluateQuery: (definition: NoteQueryRequest, options: RequestOptions) =>
    post<NoteQueryResult>('/knowledge/notes/query', definition, options),
  /**
   * `collection_id` selects one folder's contents in the user's manual order;
   * `collection_ids` restricts the result to a *set* of folders — the hoisted
   * subtree a notes surface is focused on — ordered by recency. With
   * include_project_notes, also include Notes owned by the supplied project_id.
   */
  list: (params: { status?: string; project_id?: string; collection_id?: string; collection_ids?: string[]; include_project_notes?: boolean; q?: string; limit?: number; offset?: number } = {}, options?: RequestOptions) => {
    const q: Record<string, string> = {}
    if (params.status !== undefined) q.status = params.status
    if (params.project_id !== undefined) q.project_id = params.project_id
    if (params.collection_id !== undefined) q.collection_id = params.collection_id
    if (params.collection_ids !== undefined) q.collection_ids = params.collection_ids.join(',')
    if (params.include_project_notes) q.include_project_notes = 'true'
    if (params.q !== undefined) q.q = params.q
    if (params.limit !== undefined) q.limit = String(params.limit)
    if (params.offset !== undefined) q.offset = String(params.offset)
    return get<Page<NoteSummary>>('/knowledge/notes?' + new URLSearchParams(q), options)
  },
  /** An editor read takes `plain_text` only for a note without a document: `content_json` already holds the same words. */
  get: (id: string, options?: RequestOptions & { editor?: boolean | "project" }) =>
    get<Note>(`/knowledge/notes/${encodeURIComponent(id)}${options?.editor ? `?editor=${options.editor}&plain_text=fallback` : ''}`, options),
  /** A Note as the editor reads it, without the body: for an editor that holds the body it just saved. */
  head: (id: string, options: RequestOptions & { editor: true | 'project' }) =>
    get<Omit<Note, 'content_json' | 'plain_text'>>(`/knowledge/notes/${encodeURIComponent(id)}?editor=${options.editor}&body=omit`, options),
  create: async (body:NoteCreateBody,key:string=crypto.randomUUID(),options?:RequestOptions) => currentNote(await noteObjectCall('knowledge.note.create',body,key,options)),
  updateReceipt: updateNoteReceipt,
  update: async (id:string,body:NoteUpdateBody,key:string=crypto.randomUUID(),options?:RequestOptions) => currentNote(await updateNoteReceipt(id,body,key,options)),
  delete: async (id: string, key?: string, options?: RequestOptions) => currentNote(await trashNoteReceipt(id, key, options)),
  /** One explicit-key purge; a retry with the same key replays its count and never deletes another batch. */
  purgeDeleted: async (key: string = crypto.randomUUID()) => {
    const { deleted, retention_days } = await noteObjectCall('knowledge.note.trash.purge', {}, key)
    return { deleted, retention_days }
  },
  /**
   * Place a note in a further folder, keeping the ones it is already in —
   * distinct from moving it, which the tree reorder does.
   */
  fileOriginal: (noteId: string, collectionId: string, share: boolean, spaceId: string) =>
    noteObjectCall('knowledge.note.placement.add', { note_id: noteId, collection_id: collectionId, share_with_project: share }, crypto.randomUUID(), { spaceId }),
  addPlacement: async (id:string,collectionId:string,shareWithProject=false,key:string=crypto.randomUUID()) => currentNote(await noteObjectCall('knowledge.note.placement.add',{note_id:id,collection_id:collectionId,share_with_project:shareWithProject},key)),
  shares: (id:string, options?: RequestOptions) => get<NoteProjectShare[]>(`/knowledge/notes/${id}/shares`, options),
  revokeShare: async (id:string,projectId:string,key:string=crypto.randomUUID(),options?:RequestOptions) => currentNote(await noteObjectCall('knowledge.note.share.revoke',{note_id:id,project_id:projectId},key, options)),
  removePlacement: async (id:string,collectionId:string,key:string=crypto.randomUUID()) => currentNote(await noteObjectCall('knowledge.note.placement.remove',{note_id:id,collection_id:collectionId},key)),
  links: (id: string, options?: RequestOptions) => get<EntityLink[]>(`/knowledge/notes/${id}/links`, options),
  backlinks: (id: string, options?: RequestOptions) => get<EntityLink[]>(`/knowledge/notes/${id}/backlinks`, options),
  readBlockReference: async (pointer: NoteBlockReference, options: { spaceId: string; signal: AbortSignal }, etag?: string) => {
    const startedIn = sessionEpoch()
    const query = new URLSearchParams({ block_id: pointer.sourceBlockId })
    if (pointer.version !== null) query.set('version', String(pointer.version))
    const response = await accountFetch(`${BASE}/knowledge/notes/${encodeURIComponent(pointer.noteId)}/block-reference?${query}`, {
      signal: options.signal,
      cache: 'no-store',
      headers: { ...accountHeaders(), 'X-Rainver-Space-Id': options.spaceId, ...(etag ? { 'If-None-Match': etag } : {}) },
    })
    if (response.status === 304 && etag) return null
    if (!response.ok) throw await streamRefusal(response, 'Block unavailable', startedIn, options.signal)
    return { block: await response.json() as NoteBlockReferenceRead, etag: response.headers.get('ETag') ?? undefined }
  },
  projectFileBlockBacklinks: (project: string, folder: string, path: string, options: RequestOptions) =>
    get<NoteBlockBacklink[]>(`/projects/${encodeURIComponent(project)}/folders/${encodeURIComponent(folder)}/file/note-backlinks?${new URLSearchParams({ path })}`, options),
  objectBlockBacklinks: (kind: 'object' | 'source-item' | 'task' | 'artifact' | 'conversation', id: string, options: RequestOptions) =>
    get<NoteBlockBacklink[]>(`/knowledge/block-backlinks/${kind}/${encodeURIComponent(id)}`, options),
  relationGraph: (id: string, options?: RequestOptions) =>
    get<GraphProjection>(`/knowledge/notes/${encodeURIComponent(id)}/relation-graph`, options),
  blockBacklinks: (id: string, options?: RequestOptions) => get<NoteBlockBacklink[]>(`/knowledge/notes/${id}/block-backlinks`, options),
  /** Link receipts carry identity only; current links are reread through links/backlinks. */
  createLink: (id: string, body: NoteLinkCreateBody, key: string = crypto.randomUUID(), options?: RequestOptions) =>
    noteObjectCall('knowledge.note.link.create', { ...body, note_id: id }, key, options),
  deleteLink: async (id: string, linkId: string, key: string = crypto.randomUUID(), options?: RequestOptions) => {
    await noteObjectCall('knowledge.note.link.delete', { note_id: id, link_id: linkId }, key, options)
  },
  revisions: (id: string, limit?: number, options?: RequestOptions) =>
    get<NoteRevision[]>(`/knowledge/notes/${id}/revisions` + (limit ? `?limit=${limit}` : ''), options),
  /** With `expectVersion`, refused (409) unless the note is still at that version. */
  rollback: async (id:string,toVersion:number,expectVersion?:number,key:string=crypto.randomUUID(),options?:RequestOptions) => {
    const result=await callOperation('knowledge.note.rollback',{note_id:id,to_version:toVersion,expect_version:expectVersion??null},key, options);
    if(!('status' in result)||result.status!=='succeeded')throw new Error('Note revision restore did not complete');
    return get<Note>(`/knowledge/notes/${encodeURIComponent(result.data.id)}?editor=true&plain_text=fallback`,{spaceId:result.data.space_id});
  },
  /**
   * Jot a note against an object and link it in one call. Two calls would
   * strand a note whenever the link failed. Do not make the connection by
   * hand across a round trip.
   */
  jot: async (body: NoteJotBody, key: string = crypto.randomUUID(), options?: RequestOptions) =>
    currentNote(await noteObjectCall('knowledge.note.jot', body, key, options)),
  /** Notes citing a non-note object — the reverse of a jot. */
  linkingTo: (objectId: string) => get<EntityLink[]>(`/knowledge/objects/${objectId}/note-links`),
  /**
   * Promote a selected passage into a Knowledge Item. Returns the
   * proposal — the review gate still applies — with the note recorded as
   * provenance.
   */
  promote: async (id: string, body: NotePromoteBody, key:string=crypto.randomUUID(),options?:RequestOptions) => {
    const receipt=await noteObjectCall('note.promote_to_knowledge',{...body,note_id:id},key, options);
    return get<Proposal>(`/proposals/${receipt.id}`,{spaceId:receipt.space_id});
  },
  /** Knowledge items this note produced. */
  promoted: (id: string) => get<KnowledgeItemSummary[]>(`/knowledge/notes/${id}/promoted`),
}

// ── Sources (provenance / evidence layer) ──────────────────────────────────
export const knowledgeSourcesApi = {
  get: (id: string, options?: RequestOptions) =>
    get<KnowledgeSourceSummary & { summary: string | null }>(`/knowledge/sources/${encodeURIComponent(id)}`, options),
  list: (params: { source_type?: string; status?: string; q?: string; limit?: number; offset?: number } = {}, options?: RequestOptions) => {
    const q: Record<string, string> = {}
    if (params.source_type !== undefined) q.source_type = params.source_type
    if (params.status !== undefined) q.status = params.status
    if (params.q !== undefined) q.q = params.q
    if (params.limit !== undefined) q.limit = String(params.limit)
    if (params.offset !== undefined) q.offset = String(params.offset)
    return get<Page<KnowledgeSourceSummary>>('/knowledge/sources?' + new URLSearchParams(q), options)
  },
}
