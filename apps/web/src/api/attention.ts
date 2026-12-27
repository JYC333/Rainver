import { sessionEpoch } from '../lib/sessionResidue'
import type {
  CrossSpaceRetrievalRequest,
  HomeSummaryOut,
  MePendingProposalItem,
  MeSummaryOut,
  MeTaskItem,
  MeTimelineEntry,
  Page,
  SpaceMemberNotification,
} from '../types/api'
import { operationAt } from './operations'
import { readServerSentEvents } from './streams'
import type { RequestOptions } from './transport'
import { accountFetch, accountHeaders, ApiRequestError, BASE, get, streamRefusal } from './transport'
import type {
  AgentAttentionConversation,
  AgentAttentionPage,
  AgentAttentionResultPage,
  AgentAttentionQueryInput,
  AgentAttentionReadRequest,
  AgentAttentionReadState,
  AgentAttentionStreamFrame,
  AgentAttentionViewRequest,
  AgentAttentionViewResult,
  AgentWorkIdentity,
  AgentWorkItem,
  ConversationStatusPage,
  OperationOutput,
} from '@rainver/protocol'
import {
  AgentAttentionQuerySchema,
  AgentAttentionReadRequestSchema,
  AgentAttentionStreamFrameSchema,
  AgentAttentionViewRequestSchema,
  ATTENTION_ACTIVITY_HEADER,
  ATTENTION_CHANGES_HEADER,
  ATTENTION_CONVERSATIONS_HEADER,
  ATTENTION_OUTLINE_HEADER,
  ATTENTION_READING_RECEIPTS_HEADER,
  ATTENTION_UNREAD_PROMPT_HEADER,
} from '@rainver/protocol'

/** The window after a frame that carries only what changed in it: works, and the statuses if any did. An unchanged work stays the same object. */
function wholeWindow(changes: AgentAttentionPage, order: string[] | null, held: AgentAttentionPage | null): AgentAttentionPage {
  const works = new Map([...held?.items ?? [], ...changes.items].map(item => [item.work_key, item]))
  const items = (order ?? held?.items.map(item => item.work_key) ?? []).flatMap(key => works.get(key) ?? [])
  // Not the window the server believes this connection has: only another connection can tell.
  if (!held || order && items.length !== order.length) throw new ApiRequestError('Attention changes do not fit the window', 502)
  const conversations = changes.conversations ?? held.conversations
  return { ...changes, items, ...(conversations && { conversations }) }
}

/** User-level aggregate: active Space never supplies authority or filters. */
export const agentAttentionApi = {
  /** `knownVersion`: the version this tab shows; `page` is null when it still stands. */
  snapshot: ({ knownVersion, ...options }: RequestOptions & { knownVersion?: string } = {}) => {
    const params = new URLSearchParams({ reading_receipts: '1', activity: '1', unread_prompt: '1', conversations: '1', ...(knownVersion && { known_version: knownVersion }) })
    return get<AgentAttentionStreamFrame>(`/me/agent-attention/snapshot?${params}`, { ...options, includeSpaceContext: false })
  },
  /** Every frame reaches `onFrame` with its whole window, whatever part of it was sent. */
  stream: async (onFrame: (frame: AgentAttentionStreamFrame) => void, options: RequestOptions = {}) => {
    const headers: Record<string, string> = { Accept: 'text/event-stream', [ATTENTION_READING_RECEIPTS_HEADER]: '1', [ATTENTION_ACTIVITY_HEADER]: '1', [ATTENTION_UNREAD_PROMPT_HEADER]: '1',
      [ATTENTION_CONVERSATIONS_HEADER]: '1', [ATTENTION_CHANGES_HEADER]: '1', ...accountHeaders() }
    const startedIn = sessionEpoch()
    const response = await accountFetch(`${BASE}/me/agent-attention/stream`, { headers, signal: options.signal })
    if (options.signal?.aborted) { await response.body?.cancel().catch(() => {}); return }
    if (!response.ok || !response.body) throw await streamRefusal(response, 'Attention stream failed', startedIn, options.signal)
    let held: AgentAttentionPage | null = null
    for await (const event of readServerSentEvents(response)) {
      if (options.signal?.aborted) return
      const { order, ...frame } = AgentAttentionStreamFrameSchema.parse(JSON.parse(event.data))
      if (frame.page) held = frame.page = order === undefined ? frame.page : wholeWindow(frame.page, order, held)
      onFrame(frame)
    }
    if (!options.signal?.aborted) throw new ApiRequestError('Attention stream disconnected', 502)
  },
  /** `outline`: current works without their history and content, a whole window in one page where the server can. */
  list(query: AgentAttentionQueryInput = {}, { outline = false, ...options }: RequestOptions & { outline?: boolean } = {}) {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(AgentAttentionQuerySchema.parse(query))) {
      if (value !== undefined) params.set(key, String(value))
    }
    return get<AgentAttentionPage>(`/me/agent-attention?${params}`, { ...options, includeSpaceContext: false,
      headers: { [ATTENTION_CONVERSATIONS_HEADER]: '1', ...(outline ? { [ATTENTION_OUTLINE_HEADER]: '1' } : {}) } })
  },
  /** Statuses of the listed conversations (`<space id>:<session id>`, at most `CONVERSATION_STATUS_BATCH`), in one read. */
  conversationStatuses(conversations: readonly string[], options: RequestOptions = {}) {
    const params = new URLSearchParams(conversations.map(conversation => ['conversation', conversation]))
    return get<ConversationStatusPage>(`/me/agent-attention/conversation-status?${params}`, { ...options, includeSpaceContext: false, headers: { [ATTENTION_CONVERSATIONS_HEADER]: '1' } })
  },
  item(identity: AgentWorkIdentity & { space_id: string; runs_cursor?: string }, options: RequestOptions = {}) {
    const params = new URLSearchParams(Object.entries(identity).filter((entry): entry is [string, string] => entry[1] !== undefined))
    return get<AgentWorkItem>(`/me/agent-attention/item?${params}`, { ...options, includeSpaceContext: false })
  },
  /** A work's current results, newest first; `cursor` continues the server's keyset page. */
  itemResults(identity: AgentWorkIdentity & { space_id: string }, page: { cursor?: string | null; limit?: number } = {}, options: RequestOptions = {}) {
    const params = new URLSearchParams({ space_id: identity.space_id, kind: identity.kind, source_id: identity.source_id })
    if (page.cursor) params.set('cursor', page.cursor)
    if (page.limit) params.set('limit', String(page.limit))
    return get<AgentAttentionResultPage>(`/me/agent-attention/item/results?${params}`, { ...options, includeSpaceContext: false })
  },
  /** One conversation's own reasons and current Runs, whichever works they belong to, under the Session's read gate. */
  conversation(target: { space_id: string; session_id: string }, page: { cursor?: string | null; limit?: number } = {}, options: RequestOptions = {}) {
    const params = new URLSearchParams(target)
    if (page.cursor) params.set('cursor', page.cursor)
    if (page.limit) params.set('limit', String(page.limit))
    return get<AgentAttentionConversation>(`/me/agent-attention/conversation?${params}`, { ...options, includeSpaceContext: false })
  },
  async setReadState(body: AgentAttentionReadRequest, options: RequestOptions = {}):Promise<AgentAttentionReadState> {
    const receipt=await operationAt<OperationOutput<'attention.read_state.change'>>('PATCH','/me/agent-attention/read-state',AgentAttentionReadRequestSchema.parse(body),options.idempotencyKey??crypto.randomUUID(),{...options,includeSpaceContext:false})
    return receipt.state
  },
  /** A conversation surface displayed these messages or finished results. */
  recordViews(body: AgentAttentionViewRequest, options: RequestOptions = {}) {
    return operationAt<OperationOutput<'attention.views.record'>>('POST','/me/agent-attention/views',AgentAttentionViewRequestSchema.parse(body),options.idempotencyKey??crypto.randomUUID(),{...options,includeSpaceContext:false}).then(({read_count,read_states}):AgentAttentionViewResult=>({read_count,read_states}))
  },
}

// ── Home (Today Command Center summary) ───────────────────────────────────
export const homeApi = {
  summary: (params: Record<string, string> = {}) =>
    get<HomeSummaryOut>('/home/summary?' + new URLSearchParams(params)),
}

// ── Personal perspective (/me aggregation) ─────────────────────────────────
export const meApi = {
  summary: (params: Record<string, string> = {}) =>
    get<MeSummaryOut>('/me/summary?' + new URLSearchParams(params), { includeSpaceContext: false }),
  timeline: (params: Record<string, string> = {}) =>
    get<MeTimelineEntry[]>('/me/timeline?' + new URLSearchParams(params), { includeSpaceContext: false }),
  tasks: (params: Record<string, string> = {}) =>
    get<Page<MeTaskItem>>('/me/tasks?' + new URLSearchParams(params), { includeSpaceContext: false }),
  pending: (params: Record<string, string> = {}) =>
    get<MePendingProposalItem[]>('/me/pending?' + new URLSearchParams(params), { includeSpaceContext: false }),
  retrievalSearch: (data: CrossSpaceRetrievalRequest, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'personal.retrieval.search'>>('POST','/me/retrieval/search',data,key,{includeSpaceContext:false}),
  resolveRetrievalPointers: (pointerIds: string[], key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'personal.retrieval.resolve'>>('POST','/me/retrieval/pointers/resolve',{pointer_ids:pointerIds},key,{includeSpaceContext:false}),
  storeSourceSummary: (pointerIds: string[], summary: string, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'personal.retrieval.summary.store'>>('POST','/me/retrieval/summaries',{pointer_ids:pointerIds,summary},key,{includeSpaceContext:false}),
  discloseFusedStore: (pointerIds: string[], key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'personal.retrieval.egress.disclose'>>('POST','/me/retrieval/egress/disclose',{pointer_ids:pointerIds},key,{includeSpaceContext:false}),
  storeFusedConclusion: (disclosureId: string, pointerIds: string[], conclusion: string, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'personal.retrieval.fused.store'>>('POST','/me/retrieval/fused-conclusions',{disclosure_id:disclosureId,pointer_ids:pointerIds,conclusion},key,{includeSpaceContext:false}),
  notifications: () =>
    get<{ items: SpaceMemberNotification[] }>('/me/notifications', { includeSpaceContext: false }),
}

export const spaceEgressApi = {
  updateNotifications: (spaceId: string, enabled: boolean, idempotencyKey: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'space.egress_notifications.update'>>('PATCH',`/spaces/${encodeURIComponent(spaceId)}/egress-notifications`, {
      egress_notifications_enabled: enabled,
    }, idempotencyKey),
}
