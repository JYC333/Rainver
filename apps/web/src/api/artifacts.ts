import type {
  Artifact,
  EgressApprovalRequest,
  Page,
  PersonalMemoryGrantAuditResponse,
  PersonalMemoryGrantCreateRequest,
  PersonalMemoryGrantPreviewRequest,
  PersonalMemoryGrantResponse,
  Proposal,
} from '../types/api'
import { operationAt } from './operations'
import type { RequestOptions } from './transport'
import { downloadFile, mediaAddress } from './fileContent'
import { get } from './transport'
import type { OperationOutput } from '@rainver/protocol'

// ── Personal Memory Grants ─────────────────────────────────────────────────
export const personalMemoryGrantsApi = {
  previewPersonalMemoryGrant: (input: PersonalMemoryGrantPreviewRequest, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'personal_memory_grant.preview'>>('POST','/personal-memory-grants/preview',input,key),
  createPersonalMemoryGrant: (input: PersonalMemoryGrantCreateRequest, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'personal_memory_grant.create'>>('POST','/personal-memory-grants',input,key),
  listPersonalMemoryGrants: (filters: { status?: string; target_space_id?: string } = {}) => {
    const q: Record<string, string> = {}
    if (filters.status !== undefined) q.status = filters.status
    if (filters.target_space_id !== undefined) q.target_space_id = filters.target_space_id
    return get<PersonalMemoryGrantResponse[]>('/personal-memory-grants?' + new URLSearchParams(q))
  },
  revokePersonalMemoryGrant: (grantId: string, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'personal_memory_grant.revoke'>>('POST',`/personal-memory-grants/${grantId}/revoke`,{},key),
  getPersonalMemoryGrantAudit: (grantId: string) =>
    get<PersonalMemoryGrantAuditResponse>(`/personal-memory-grants/${grantId}/audit`),
}

// ── Artifacts ─────────────────────────────────────────────────────────────
interface ArtifactFileParams { project_folder_id?: string; project_id?: string; version_id?: string }

function filePath(id: string, what: 'content' | 'cover' | 'export', params: ArtifactFileParams): string {
  const query = new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => entry[1] !== undefined))
  return `/artifacts/${encodeURIComponent(id)}/${what}${query.size ? `?${query}` : ''}`
}

export const artifactsApi = {
  list: (params: {
    artifact_type?: string
    documents_only?: boolean
    project_id?: string
    project_folder_id?: string
    run_id?: string
    limit?: number
    offset?: number
  } = {}, options: RequestOptions = {}) => {
    const q: Record<string, string> = {}
    if (params.documents_only) q.documents_only = 'true'
    if (params.artifact_type !== undefined) q.artifact_type = params.artifact_type
    if (params.project_id !== undefined) q.project_id = params.project_id
    if (params.project_folder_id !== undefined) q.project_folder_id = params.project_folder_id
    if (params.run_id !== undefined) q.run_id = params.run_id
    if (params.limit !== undefined) q.limit = String(params.limit)
    if (params.offset !== undefined) q.offset = String(params.offset)
    return get<Page<Artifact>>('/artifacts?' + new URLSearchParams(q), options)
  },
  get: (id: string, params: { project_folder_id?: string; project_id?: string } = {}, options: RequestOptions = {}) => {
    const q: Record<string, string> = {}
    if (params.project_folder_id !== undefined) q.project_folder_id = params.project_folder_id
    if (params.project_id !== undefined) q.project_id = params.project_id
    const suffix = new URLSearchParams(q).toString()
    return get<Artifact>(`/artifacts/${id}${suffix ? `?${suffix}` : ''}`, options)
  },
  /** The stored file, for a viewer. It needs reading access, not `exportable`. `version_id` names one version of a Project document. */
  contentPath: (id: string, params: ArtifactFileParams = {}) => filePath(id, 'content', params),
  /** An address of the picture of a PDF's first page. */
  coverAddress: (id: string, params: ArtifactFileParams = {}, spaceId?: string) => mediaAddress(filePath(id, 'cover', params), spaceId),
  export: (id: string, params: ArtifactFileParams = {}, options: RequestOptions = {}) => downloadFile(filePath(id, 'export', params), options),
}

// ── Proposals (canonical list) ────────────────────────────────────────────
export const proposalsApi = {
  list: (params: {
    status?: string
    type?: string
    proposal_type?: string
    types?: readonly string[]
    urgency?: string
    expired?: boolean
    project_id?: string
    limit?: number
    offset?: number
  } = {}, options: RequestOptions = {}) => {
    const q: Record<string, string> = {}
    if (params.status !== undefined) q.status = params.status
    if (params.type !== undefined) q.type = params.type
    if (params.proposal_type !== undefined) q.type = params.proposal_type
    if (params.types?.length) q.types = params.types.join(',')
    if (params.urgency !== undefined) q.urgency = params.urgency
    if (params.expired !== undefined) q.expired = String(params.expired)
    if (params.project_id !== undefined) q.project_id = params.project_id
    if (params.limit !== undefined) q.limit = String(params.limit)
    if (params.offset !== undefined) q.offset = String(params.offset)
    return get<Page<Proposal>>('/proposals?' + new URLSearchParams(q), options)
  },
  get: (id: string, options: RequestOptions = {}) => get<Proposal>(`/proposals/${id}`, options),
  /** `expectedRevision`: the revision the person was shown (a card's `card_revision`); refused once the Proposal changed since. */
  accept: (id: string, options: RequestOptions & { confirmIncompletePatch?: boolean; expectedRevision?: string } = {}) => {
    return operationAt<OperationOutput<'proposal.accept'>>('POST', `/proposals/${encodeURIComponent(id)}/accept`, {confirm_incomplete_patch:options.confirmIncompletePatch??false,...(options.expectedRevision?{expected_revision:options.expectedRevision}:{})}, options.idempotencyKey ?? crypto.randomUUID(), options)
  },
  rollback: (id: string, options: RequestOptions = {}) => operationAt<OperationOutput<'proposal.rollback'>>('POST', `/proposals/${encodeURIComponent(id)}/rollback`, {}, options.idempotencyKey ?? crypto.randomUUID(), options),
  reject: (id: string, options: RequestOptions = {}) => operationAt<OperationOutput<'proposal.reject'>>('POST', `/proposals/${encodeURIComponent(id)}/reject`, {}, options.idempotencyKey ?? crypto.randomUUID(), options),
  approveEgressGrantingUserProposal: (id: string, input: EgressApprovalRequest = {}, options: RequestOptions = {}) =>
    operationAt<OperationOutput<'proposal.egress.approve'>>('POST', `/proposals/${encodeURIComponent(id)}/approvals/egress-granting-user`, input, options.idempotencyKey ?? crypto.randomUUID(), options),
}
