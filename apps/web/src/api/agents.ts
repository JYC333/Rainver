import type { CliAccountChoiceSave, ConversationAccountModel, IdleSummarySave } from '@rainver/protocol'
import type { RuntimeTrial, RuntimeTrialCheck, RuntimeTrialLeft, RuntimeTrialTarget, SpaceAgentRuntimeDefaultTarget } from '@rainver/protocol'
import { sessionEpoch } from '../lib/sessionResidue'
import type {
  AgentConfigUpdateBody,
  AgentCreateBody,
  AgentOut,
  AgentRuntimeProfileCreateBody,
  AgentRuntimeProfileOut,
  AgentRuntimeProfileUpdateBody,
  AgentRoleOut,
  AgentRoleVersionOut,
  AgentUpdateBody,
  AgentVersionOut,
  AskSpaceRequest,
  AskSpaceResponse,
  ChatTurnAccepted,
  ChatTurnRequest,
  ContextOpsContextObservationScanRequestInput,
  ContextOpsContextObservationScanResponse,
  ContextOpsDrilldown,
  ContextOpsDrilldownSection,
  ContextOpsSummary,
  ContextReviewCycleRequestInput,
  ContextReviewCycleResponse,
  ConversationBackendBinding,
  ConversationBackendCatalog,
  ConversationBackendIdentity,
  ConversationRetryResponse,
  CreateAgentFromRoleBody,
  Page,
  Proposal,
  Run,
  RunCreateBody,
  RunTurn,
  SkillImportApprovalProposalResponse,
  SkillImportPreviewResponse,
  SkillPackage,
  SpaceAgentRuntimeDefaultOut,
  SpaceAgentRuntimeDefaultWrite,
  SpaceAssistantSettingsOut,
  SpaceAssistantSettingsUpdate,
} from '../types/api'
import { postChatTurn } from './conversation'
import { pollRead, READ_PENDING } from './pollRead'
import { contentRequest } from './jobReads'
import { commandReceipt, operationAt } from './operations'
import type { RequestOptions } from './transport'
import { ApiRequestError, del, get, post } from './transport'
import type {
  ConversationInputPart,
  MyAgentsPage,
  MyAgentsQuery,
  UsageAccuracy,
  UsageBudgetPreviewResponse,
  UsageDashboardResponse,
  UsageDimensionsResponse,
  UsageEventsResponse,
  UsageExecutionChannel,
  UsageOperationalTotalsResponse,
  UsageSessionsResponse,
  UsageSubjectsResponse,
  UsageSummaryResponse,
  UsageTimeseriesResponse,
  UsageView,
} from '@rainver/protocol'
import { AGENT_WRITE_BASIS_CHANGED } from '@rainver/protocol'

// ── Agents ────────────────────────────────────────────────────────────────
/**
 * Asked once a command's receipt has arrived, right before its read back is
 * sent: `false` sends no read (the page that sent the command was left). The
 * detail page's write coordinator also takes the commit's place in its read
 * order here, so the read back is ordered by when it started.
 */
export type BeforeReadBack=()=>boolean

/**
 * The read that follows a committed command. Its failure is not the write's:
 * the error carries `commandSaved: true`, so a caller reports a stale view and
 * retries only the read, never the write.
 */
async function readAfterCommand<T>(read:()=>Promise<T>,receipt:Record<string,unknown>={},beforeRead?:BeforeReadBack):Promise<T>{
  if(beforeRead&&!beforeRead())throw Object.assign(new Error('The page that sent this command was left; its read back was not sent'),{readBackSkipped:true,receipt})
  try{return await read()}
  catch(error){throw Object.assign(error instanceof Error?error:new Error(String(error)),{commandSaved:true,receipt})}
}

/** Whether an Agent command committed and only the following read failed. */
export function commandSavedReadFailed(error:unknown):boolean{
  return (error as {commandSaved?:unknown}|null)?.commandSaved===true
}

/**
 * Whether an Agent definition or Runtime Profile command was refused because
 * its `expected` basis moved (nothing written; reread), as opposed to a
 * business-rule 409 whose own message says what to do.
 */
export function writeBasisChanged(error:unknown):boolean{
  const refused=error as {status?:unknown;payload?:{error?:{metadata?:{code?:unknown}}}}|null
  if(refused?.status!==409)return false
  const metadata=refused.payload?.error?.metadata
  return metadata?.code===AGENT_WRITE_BASIS_CHANGED
}

/** The Agent a committed creation named, when only its read back failed. */
export function createdAgentReceipt(error:unknown):{id:string;space_id:string}|null{
  if(!commandSavedReadFailed(error))return null
  const receipt=(error as {receipt?:{agent_id?:unknown;space_id?:unknown}}).receipt
  return typeof receipt?.agent_id==='string'&&typeof receipt.space_id==='string'?{id:receipt.agent_id,space_id:receipt.space_id}:null
}

/** The Profile a committed Profile command named, when only its read back failed. */
export function committedProfileId(error:unknown):string|null{
  if(!commandSavedReadFailed(error))return null
  const id=(error as {receipt?:{profile_id?:unknown}}).receipt?.profile_id
  return typeof id==='string'?id:null
}

/**
 * The Agent read after a definition command, with the version that command's
 * own transaction created (from its receipt): a later read may already show
 * another write's version as current.
 */
export type AgentDefinitionWriteOut=AgentOut&{created_version_id?:string}

/** The version a committed definition command created, whether or not its read back succeeded. */
export function committedVersionId(result:unknown,error:unknown):string|null{
  const id=commandSavedReadFailed(error)
    ?(error as {receipt?:{created_version_id?:unknown}}).receipt?.created_version_id
    :(result as {created_version_id?:unknown}|null|undefined)?.created_version_id
  return typeof id==='string'?id:null
}

/** A receipt stored before receipts named their version replays without it; the caller then confirms by the current version moving. */
async function definitionWrite(receipt:{agent_id:string;space_id:string;created_version_id?:string},beforeRead?:BeforeReadBack):Promise<AgentDefinitionWriteOut>{
  const created=receipt.created_version_id?{created_version_id:receipt.created_version_id}:{}
  const agent=await readAfterCommand(()=>get<AgentOut>(`/agents/${encodeURIComponent(receipt.agent_id)}`,{spaceId:receipt.space_id}),created,beforeRead)
  return {...agent,...created}
}

/** Current Profile view after a Profile command; the receipt carries only identities. */
async function runtimeProfile(receipt:{agent_id:string;profile_id:string;space_id:string},beforeRead?:BeforeReadBack):Promise<AgentRuntimeProfileOut>{
  return readAfterCommand(async()=>{
    const profiles=await get<AgentRuntimeProfileOut[]>(`/agents/${encodeURIComponent(receipt.agent_id)}/runtime-profiles`,{spaceId:receipt.space_id})
    const profile=profiles.find(row=>row.id===receipt.profile_id);if(!profile)throw new Error('Runtime profile no longer available');return profile
  },{profile_id:receipt.profile_id},beforeRead)
}

/**
 * What a trial is of: an Agent's source, or the source of an Agent being created in this Project (null: for the
 * person). It names its Space, because a trial is read and stopped where it was started, not where the person is now.
 */
export type RuntimeTrialSubject = { spaceId: string | null } & ({ agentId: string; projectId?: undefined } | { agentId?: undefined; projectId: string | null })

function runtimeTrialPath(subject: RuntimeTrialSubject, rest = '', params: Record<string, string> = {}): string {
  const query = new URLSearchParams({ ...params, ...(subject.projectId && { project_id: subject.projectId }) }).toString()
  return `/agents/${subject.agentId === undefined ? 'new' : encodeURIComponent(subject.agentId)}/runtime-trials${rest}${query && `?${query}`}`
}
const inTrialSpace = (subject: RuntimeTrialSubject, options: RequestOptions = {}): RequestOptions => ({ ...options, spaceId: subject.spaceId ?? undefined })

export const agentsApi = {
  list: (params: Record<string, string> = {}, options: { spaceId?: string } = {}) =>
    get<AgentOut[]>('/agents?' + new URLSearchParams(params), { spaceId: options.spaceId }),
  /** My Agents across every Space the person is in (`GET /me/agents`); each entry carries its own Space. */
  listMine: (params: { manage?: 'all' | 'manageable'; source?: MyAgentsQuery['source']; space?: string; limit?: number; offset?: number } = {}, options: RequestOptions = {}) => {
    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) if (value !== undefined) query.set(key, String(value))
    // Person-scoped: never carries the browsed Space, which may be stale or not yet resolved.
    return get<MyAgentsPage>(`/me/agents?${query}`, { ...options, includeSpaceContext: false })
  },
  get: (agentId: string, options: RequestOptions = {}) => get<AgentOut>(`/agents/${agentId}`, options),
  /** The managed Assistant instance for a scope: the Space's own, or a Project's (null before its first Room message). */
  getSystemAssistant: (projectId?: string | null) =>
    get<{ assistant: AgentOut | null }>(`/agents/system-assistant${projectId ? `?project_id=${encodeURIComponent(projectId)}` : ''}`),
  // One keyed command per call (no retries); the receipt names the Agent, then the current view is read.
  // `spaceId`: the Space it was first sent from. A key belongs to one Space, so asking again from another would not find it.
  create: async (data: AgentCreateBody, key: string = crypto.randomUUID(), options: { spaceId?: string } = {}) => {
    const receipt = await commandReceipt('agent.create', data, key, options)
    return readAfterCommand(() => get<AgentOut>(`/agents/${encodeURIComponent(receipt.agent_id)}`, { spaceId: receipt.space_id }), receipt)
  },
  update: async (agentId: string, data: AgentUpdateBody, key: string = crypto.randomUUID(), beforeRead?: BeforeReadBack) => {
    const receipt = await commandReceipt('agent.update', { ...data, agent_id: agentId }, key)
    return readAfterCommand(() => get<AgentOut>(`/agents/${encodeURIComponent(receipt.agent_id)}`, { spaceId: receipt.space_id }), {}, beforeRead)
  },
  // Config edit: appends a new immutable AgentVersion and repoints current_version_id.
  updateConfig: async (agentId: string, data: AgentConfigUpdateBody, key: string = crypto.randomUUID(), beforeRead?: BeforeReadBack) =>
    definitionWrite(await commandReceipt('agent.config.update', { ...data, agent_id: agentId }, key), beforeRead),
  listRuntimeProfiles: (agentId: string, options: RequestOptions = {}) =>
    get<AgentRuntimeProfileOut[]>(`/agents/${agentId}/runtime-profiles`, options),
  /** Free: reads what is already known about a model source. */
  checkRuntimeTrial: (subject: RuntimeTrialSubject, target: RuntimeTrialTarget, options: RequestOptions = {}) => {
    const { model, model_provider_id, ...rest } = target
    return get<RuntimeTrialCheck>(runtimeTrialPath(subject, '/check', {
      ...rest, ...(model_provider_id && { model_provider_id }), ...(model && { model }),
    }), inTrialSpace(subject, options))
  },
  /** Sends a real message that may be charged; only ever on a person's press. */
  startRuntimeTrial: (subject: RuntimeTrialSubject, target: RuntimeTrialTarget, fingerprint: string, holder: string) =>
    post<RuntimeTrial>(runtimeTrialPath(subject), { target, fingerprint, holder }, inTrialSpace(subject)),
  getRuntimeTrial: (subject: RuntimeTrialSubject, trialId: string, options: RequestOptions = {}) =>
    get<RuntimeTrial>(runtimeTrialPath(subject, `/${encodeURIComponent(trialId)}`), inTrialSpace(subject, options)),
  /** Stops it for good; with `holder`, only gives up that form's part, and it goes on while another form waits for it. */
  stopRuntimeTrial: (subject: RuntimeTrialSubject, trialId: string, { holder, ...options }: { holder?: string; keepalive?: boolean } = {}) =>
    del<RuntimeTrialLeft | null>(runtimeTrialPath(subject, `/${encodeURIComponent(trialId)}`, holder ? { holder } : {}), inTrialSpace(subject, options)),
  /** What an Agent created now without its own source would run on, in that Space. */
  getSpaceRuntimeDefaultTarget: (options: RequestOptions = {}) => get<SpaceAgentRuntimeDefaultTarget>('/agents/runtime-default/target', options),
  getSpaceRuntimeDefault: (options: RequestOptions = {}) => get<SpaceAgentRuntimeDefaultOut | null>('/agents/runtime-default', options),
  setSpaceRuntimeDefault: async (data: SpaceAgentRuntimeDefaultWrite, key: string = crypto.randomUUID()) => {
    const receipt = await commandReceipt('agent.runtime_default.set', data, key)
    const value = await get<SpaceAgentRuntimeDefaultOut | null>('/agents/runtime-default', { spaceId: receipt.space_id })
    if (!value) throw new Error('Runtime default no longer available')
    return value
  },
  createRuntimeProfile: async (agentId: string, data: AgentRuntimeProfileCreateBody, key: string = crypto.randomUUID(), beforeRead?: BeforeReadBack) =>
    runtimeProfile(await commandReceipt('agent.runtime_profile.create', { ...data, agent_id: agentId }, key), beforeRead),
  resolveHostRuntimeProfile: async (agentId: string, data: {
    execution_host_id: string
    workspace_location_id: string | null
    workspace_mode: 'location' | 'managed'
    runtime_key: string
    runtime_installation: string
  }, key: string = crypto.randomUUID()) => runtimeProfile(await commandReceipt('agent.runtime_profile.ensure_host', { ...data, agent_id: agentId }, key)),
  updateRuntimeProfile: async (agentId: string, profileId: string, data: AgentRuntimeProfileUpdateBody, key: string = crypto.randomUUID(), beforeRead?: BeforeReadBack) =>
    runtimeProfile(await commandReceipt('agent.runtime_profile.update', { ...data, agent_id: agentId, profile_id: profileId }, key), beforeRead),
  currentVersion: (agentId: string) => get<AgentVersionOut>(`/agents/${agentId}/current-version`),
  conversationBackends: (
    agentId: string,
    options: RequestOptions & { sessionId?: string; projectId?: string; catalog?: 'local' } = {},
  ) =>
    get<ConversationBackendCatalog>(
      `/agents/${agentId}/conversation-backends${options.sessionId
        ? `?session_id=${encodeURIComponent(options.sessionId)}${options.catalog === 'local' ? '&catalog=local' : ''}`
        : options.projectId ? `?project_id=${encodeURIComponent(options.projectId)}` : ''}`,
      { spaceId: options.spaceId, signal: options.signal },
    ),
  saveConversationSessionConfig: async (
    agentId: string,
    data: { session_id: string; runtime_profile_id: string; session_config: NonNullable<ConversationBackendCatalog['session_config']>; allow_quota_model_switch?: boolean },
    options: RequestOptions = {},
  ): Promise<{ session_config: NonNullable<ConversationBackendCatalog['session_config']>; allow_quota_model_switch?: boolean }> => {
    const receipt = await commandReceipt('conversation.session_config.save', { ...data, agent_id: agentId }, options.idempotencyKey ?? crypto.randomUUID(), options)
    try {
      const catalog = await get<ConversationBackendCatalog>(`/agents/${encodeURIComponent(agentId)}/conversation-backends?session_id=${encodeURIComponent(receipt.session_id)}`, { spaceId: receipt.space_id, signal: options.signal })
      return { session_config: catalog.session_config ?? [], allow_quota_model_switch: catalog.allow_quota_model_switch ?? false }
    } catch (error) {
      // The command is already committed. Consumers must retry only readback.
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { settingsSaved: true })
    }
  },
  /** What this Agent's clones use in this conversation; null follows the Agent. */
  saveConversationCloneConfig: async (agentId: string, sessionId: string, clone_config: NonNullable<ConversationBackendCatalog['clone_config']> | null, options: RequestOptions = {}) => {
    await commandReceipt('conversation.session_config.save', { agent_id: agentId, session_id: sessionId, clone_config }, options.idempotencyKey ?? crypto.randomUUID(), options)
  },
  /** Moves a started conversation to the backend the person was shown; the caller reads the catalog back. */
  adoptConversationBackend: async (
    agentId: string,
    data: { session_id: string; runtime_profile_id: string; adopt_backend: ConversationBackendIdentity },
    options: RequestOptions = {},
  ) => {
    await commandReceipt('conversation.session_config.save', { ...data, agent_id: agentId }, options.idempotencyKey ?? crypto.randomUUID(), options)
  },
  /** Moves this conversation between its model service and OpenCode's free models. The caller reads the catalog back. */
  switchConversationModelSource: async (
    agentId: string,
    data: { session_id: string; runtime_profile_id: string; model_source: { source: 'native_free' | 'service'; model: string; provider_id?: string } },
    options: RequestOptions = {},
  ) => {
    await commandReceipt('conversation.session_config.save', { ...data, agent_id: agentId }, options.idempotencyKey ?? crypto.randomUUID(), options)
  },
  /** Which CLI account this Agent uses in this conversation; the quota read model carries the result. */
  saveConversationAccountChoice: async (agentId: string, sessionId: string, account_choice: CliAccountChoiceSave, options: RequestOptions = {}) => {
    await commandReceipt('conversation.session_config.save', { agent_id: agentId, session_id: sessionId, account_choice }, options.idempotencyKey ?? crypto.randomUUID(), options)
  },
  /** The confirmed account and a model it offers, saved together. */
  switchConversationAccountModel: async (agentId: string, sessionId: string, account_model: ConversationAccountModel, options: RequestOptions = {}) => {
    await commandReceipt('conversation.session_config.save', { agent_id: agentId, session_id: sessionId, account_model }, options.idempotencyKey ?? crypto.randomUUID(), options)
  },
  saveConversationIdleSummary: async (agentId: string, sessionId: string, idle_summary: IdleSummarySave, options: RequestOptions = {}) => {
    await commandReceipt('conversation.session_config.save', { agent_id: agentId, session_id: sessionId, idle_summary }, options.idempotencyKey ?? crypto.randomUUID(), options)
  },
  saveConversationQuotaAutoContinue: async (agentId: string, sessionId: string, enabled: boolean, options: RequestOptions = {}) => {
    await commandReceipt('conversation.session_config.save', {
      agent_id: agentId, session_id: sessionId, allow_quota_auto_continue: enabled,
    }, options.idempotencyKey ?? crypto.randomUUID(), options)
  },
  // Assistant preferences (soft UI/context layer — never edits prompt or hard policy).
  // `projectId` names a Project's Assistant; without it, the Space's own.
  getAssistantSettings: (projectId?: string | null) =>
    get<SpaceAssistantSettingsOut>(`/agents/default-assistant/settings${projectId ? `?project_id=${encodeURIComponent(projectId)}` : ''}`),
  updateAssistantSettings: async (data: SpaceAssistantSettingsUpdate, projectId?: string | null, key: string = crypto.randomUUID(), beforeRead?: BeforeReadBack) => {
    const receipt = await commandReceipt('agent.assistant_settings.update', projectId ? { ...data, project_id: projectId } : data, key)
    return readAfterCommand(() => get<SpaceAssistantSettingsOut>(`/agents/default-assistant/settings${receipt.project_id ? `?project_id=${encodeURIComponent(receipt.project_id)}` : ''}`, { spaceId: receipt.space_id }), {}, beforeRead)
  },
  listVersions: (agentId: string) => get<AgentVersionOut[]>(`/agents/${agentId}/versions`),
  getVersion: (agentId: string, versionId: string, options?: RequestOptions) =>
    get<AgentVersionOut>(`/agents/${agentId}/versions/${versionId}`, options),
  // `version_id` is the restored source; the receipt's `created_version_id` is the new version it appended.
  restoreVersion: async (agentId: string, versionId: string, key: string = crypto.randomUUID(), beforeRead?: BeforeReadBack) =>
    definitionWrite(await commandReceipt('agent.version.restore', { agent_id: agentId, version_id: versionId }, key), beforeRead),
  listProposals: (agentId: string, status = 'pending') =>
    get<Proposal[]>(`/agents/${agentId}/proposals?status=${encodeURIComponent(status)}`),
  createRun: async (agentId: string, body: RunCreateBody = {}, key: string = crypto.randomUUID()) => {
    const receipt = await commandReceipt('agent.run.create', { ...body, agent_id: agentId }, key)
    return get<Run>(`/runs/${encodeURIComponent(receipt.run_id)}`, { spaceId: receipt.space_id })
  },
  // Queue the Chat Run, then subscribe to its canonical lifecycle stream.
  chat: (
    agentId: string,
    body: {
      message: string
      input_parts?: ConversationInputPart[]
      session_id?: string
      project_id?: string
      restore_workspace?: boolean
      backend?: Pick<ConversationBackendBinding, 'runtime_profile_id'>
      session_config?: NonNullable<ChatTurnRequest['session_config']>
    },
    options: RequestOptions & {
      onAccepted?: (accepted: ChatTurnAccepted) => void
      onTurn?: (turn: RunTurn) => void
      onInterrupted?: (consecutive: number) => void
    } = {},
  ) => postChatTurn(agentId, body, options),
  // A same-key replay returns the same receipt; the transport no longer reports a separate `reused` flag.
  retryConversation: async (agentId: string, runId: string, options: RequestOptions = {}): Promise<Omit<ConversationRetryResponse, 'reused'>> => {
    const { space_id: _space, ...retry } = await commandReceipt('agent.chat.retry', { agent_id: agentId, run_id: runId }, options.idempotencyKey ?? crypto.randomUUID(), options)
    return retry
  },
  /** `sessionId`: the open direct conversation; the server resets the Host container its turns use (its own, or the person's direct one). */
  resetContext: async (agentId: string, options: RequestOptions & { sessionId?: string } = {}) => {
    const { sessionId, ...request } = options
    const receipt = await commandReceipt('agent.chat.reset_context', { agent_id: agentId, ...(sessionId ? { session_id: sessionId } : {}) }, request.idempotencyKey ?? crypto.randomUUID(), request)
    return { agent_id: receipt.agent_id, session_reset: receipt.session_reset, thread_id: receipt.thread_id, workspace_mode: receipt.workspace_mode }
  },
  listRuns:       (limit = 50)        => get<Run[]>(`/agents/runs?limit=${limit}`),
  getRun:         (runId: string, options: RequestOptions = {})     => get<Run>(`/runs/${runId}`, options),
  listRunsForAgent:  (agentId: string, options: RequestOptions = {})   => get<Run[]>(`/agents/${agentId}/runs`, options),
}

// ── Agent Roles (reusable factories) ────────────────────────────────────
export const agentRolesApi = {
  list: (params: Record<string, string> = {}) =>
    get<AgentRoleOut[]>('/agent-roles?' + new URLSearchParams(params)),
  get: (roleId: string) => get<AgentRoleOut>(`/agent-roles/${roleId}`),
  listVersions: (roleId: string) =>
    get<AgentRoleVersionOut[]>(`/agent-roles/${roleId}/versions`),
  getVersion: (roleId: string, versionId: string) =>
    get<AgentRoleVersionOut>(`/agent-roles/${roleId}/versions/${versionId}`),
  createAgent: async (roleId: string, body: CreateAgentFromRoleBody = {}, key: string = crypto.randomUUID(), options: { spaceId?: string } = {}) => {
    const receipt = await commandReceipt('agent.role.instantiate', { ...body, role_id: roleId }, key, options)
    return readAfterCommand(() => get<AgentOut>(`/agents/${encodeURIComponent(receipt.agent_id)}`, { spaceId: receipt.space_id }), receipt)
  },
}

/** A single source command followed only by authorized result reads. */
async function skillSourceRequest<T>(path:string,input:unknown,options:RequestOptions={}):Promise<T>{
  const epoch = sessionEpoch()
  const receipt = await operationAt<{ job_id: string; space_id: string }>('POST', path, input, options.idempotencyKey ?? crypto.randomUUID(), options)
  return pollRead({
    signal: options.signal, epoch, timeoutMs: 180_000, intervalMs: 500,
    sessionChanged: 'The session changed while Skills were loading',
    timedOut: () => new Error('Skill source request is still running; refresh later'),
  }, signal => get<{ status: string; result: T | null; error?: { code: string; message: string } | null }>(
    `/skill-sources/requests/${encodeURIComponent(receipt.job_id)}`, { ...options, spaceId: receipt.space_id, signal },
  ), job => {
    if (job.status === 'completed' && job.result) return job.result
    if (job.status === 'failed' || job.status === 'cancelled') {
      if (job.error) throw new ApiRequestError(job.error.message, 409, job.error.code)
      throw new Error('Skill source request did not complete')
    }
    return READ_PENDING
  })
}

export const skillsApi = {
  scanHostSkills: (hostId: string, options?: RequestOptions) =>
    skillSourceRequest<import('@rainver/protocol').HostSkillScan>(`/skill-sources/hosts/${encodeURIComponent(hostId)}/scan`, {}, options),
  /** Skills enabled for every addressed recipient; a Room menu names them in `recipient_agent_ids` (none means the manager). */
  availableSkills: (query: { session_id?: string | null; project_id?: string | null; agent_id?: string | null; recipient_agent_ids?: readonly string[] }, options?: RequestOptions) => {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) {
      const text = typeof value === 'string' || value == null ? value : value.join(',')
      if (text) params.set(key, text)
    }
    return get<import('@rainver/protocol').ConversationInputSkillPart[]>(`/skills/available?${params}`, options)
  },
  previewSkillImport: (data: import('@rainver/protocol').SkillImportPreviewRequest, options?: RequestOptions) =>
    skillSourceRequest<SkillImportPreviewResponse>('/skill-sources/import-preview', data, options),
  /** Imports the previewed package; `package_hash` is the preview's, and a changed package answers 409 `skill_package_changed`. */
  importSkill: (data: import('@rainver/protocol').SkillImportRequest, options?: RequestOptions) =>
    skillSourceRequest<SkillPackage>('/skill-sources/import', data, options),
  listSkillPackages: (options?: RequestOptions, offset = 0) =>
    get<Page<SkillPackage>>(`/skill-packages?limit=100&offset=${offset}`, options),
  getSkillContent: (id: string, options?: RequestOptions) =>
    get<import('@rainver/protocol').SkillPackageContent>(`/skill-packages/${encodeURIComponent(id)}/content`, options),
  listSkillBindings: (id: string, options?: RequestOptions) =>
    get<import('@rainver/protocol').SkillBinding[]>(`/skill-packages/${encodeURIComponent(id)}/bindings`, options),
  createSkillBindingProposal: (id: string, data: import('@rainver/protocol').SkillBindingRequest, options?: RequestOptions) =>
    operationAt<{proposal_id:string}>('POST',`/skill-packages/${encodeURIComponent(id)}/binding-proposal`,data,options?.idempotencyKey??crypto.randomUUID(),options).then(receipt=>get<Proposal>(`/proposals/${encodeURIComponent(receipt.proposal_id)}`,options)),
  getSkillPackage: (id: string, options?: RequestOptions) =>
    get<SkillPackage>(`/skill-packages/${encodeURIComponent(id)}`, options),
  /** Files the review; an enabling `binding` makes the same approval enable the package for that scope. */
  createSkillReviewProposal: (skillPackageId: string, data: import('@rainver/protocol').SkillReviewProposalRequest = {}, options?: RequestOptions) =>
    operationAt<{proposal_id:string}>('POST',`/skill-packages/${encodeURIComponent(skillPackageId)}/review-proposal`,data,options?.idempotencyKey??crypto.randomUUID(),options).then(receipt=>get<SkillImportApprovalProposalResponse>(`/proposals/${encodeURIComponent(receipt.proposal_id)}`,options)),

}

export const contextOpsApi = {
  summary: (params: { window_days?: number; limit?: number } = {}) => {
    const q: Record<string, string> = {}
    if (params.window_days !== undefined) q.window_days = String(params.window_days)
    if (params.limit !== undefined) q.limit = String(params.limit)
    const suffix = new URLSearchParams(q).toString()
    return get<ContextOpsSummary>(`/context-ops/summary${suffix ? `?${suffix}` : ''}`)
  },
  drilldown: (section: ContextOpsDrilldownSection, params: { limit?: number } = {}) => {
    const q: Record<string, string> = { section }
    if (params.limit !== undefined) q.limit = String(params.limit)
    return get<ContextOpsDrilldown>(`/context-ops/drilldown?${new URLSearchParams(q).toString()}`)
  },
  reviewCycleRun: (data: ContextReviewCycleRequestInput = {},key:string=crypto.randomUUID()) =>
    operationAt<ContextReviewCycleResponse>('POST','/context-ops/review-cycle/run',data,key),
  contextObservationScan: (data: ContextOpsContextObservationScanRequestInput = {},key:string=crypto.randomUUID()) =>
    operationAt<ContextOpsContextObservationScanResponse>('POST','/context-ops/context-observations/scan',data,key),
}

export const askSpaceApi = {
  think: (data: AskSpaceRequest, key?: string, options?: RequestOptions) =>
    contentRequest<AskSpaceResponse>('ask_space.think', data, key, options),
}

export interface UsageApiQuery {
  view?: UsageView
  from?: string
  to?: string
  group_by?: string
  granularity?: 'day' | 'week' | 'month'
  accuracy?: UsageAccuracy
  execution_channel?: UsageExecutionChannel
  provider_id?: string
  model?: string
  task?: string
  subject_type?: string
  subject_id?: string
  session_id?: string
  external_session_id?: string
  session_path?: string
  dimension_key?: string
  dimension_value?: string
  include_imported?: boolean
  limit?: number
  offset?: number
  projection_window_days?: number
}

function usageQuery(params: UsageApiQuery = {}): string {
  const q = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue
    q.set(key, String(value))
  }
  const queryString = q.toString()
  return queryString ? `?${queryString}` : ''
}

export const usageApi = {
  dashboard: (params: UsageApiQuery & { custom_dimension_key?: string }, options: RequestOptions = {}) =>
    get<UsageDashboardResponse>(`/usage/dashboard${usageQuery(params)}`, options),
  summary: (params: UsageApiQuery = {}, options: RequestOptions = {}) =>
    get<UsageSummaryResponse>(`/usage/summary${usageQuery(params)}`, options),
  timeseries: (params: UsageApiQuery = {}) =>
    get<UsageTimeseriesResponse>(`/usage/timeseries${usageQuery(params)}`),
  events: (params: UsageApiQuery = {}) =>
    get<UsageEventsResponse>(`/usage/events${usageQuery(params)}`),
  dimensions: (params: UsageApiQuery = {}) =>
    get<UsageDimensionsResponse>(`/usage/dimensions${usageQuery(params)}`),
  subjects: (params: UsageApiQuery = {}) =>
    get<UsageSubjectsResponse>(`/usage/subjects${usageQuery(params)}`),
  sessions: (params: UsageApiQuery = {}) =>
    get<UsageSessionsResponse>(`/usage/sessions${usageQuery(params)}`),
  budgetPreview: (params: UsageApiQuery = {}) =>
    get<UsageBudgetPreviewResponse>(`/usage/budget-preview${usageQuery(params)}`),
  operationalTotals: (params: Pick<UsageApiQuery, 'from' | 'to'> = {}) =>
    get<UsageOperationalTotalsResponse>(`/usage/operations/totals${usageQuery(params)}`),
}
