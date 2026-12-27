import { sessionEpoch } from '../lib/sessionResidue'
import { invalidateConversationPages } from '../lib/conversationPageCache'
import type {
  ContinueRoomAfterProposalRequest,
  ConversationRetryResponse,
  CreateRoomRequest,
  CreateRoomResponse,
  ExtendRoomDiscussionRequest,
  OpenRoomDiscussionRequest,
  OpenRoomDiscussionResponse,
  Page,
  QueuedRoomMessage,
  QueuedRoomMessageResponse,
  Room,
  RoomAgentAddRequest,
  RoomAgentCandidatesResponse,
  RoomAgentMutationResponse,
  RoomAgentPresetRequest,
  RoomConversation,
  RoomConversationQuota,
  RoomDetail,
  RoomDiscussionDetail,
  RoomDiscussionListResponse,
  RoomInvitation,
  RoomInvitationCreateRequest,
  RoomInvitationDecisionRequest,
  RoomInvitationListResponse,
  RoomMessage,
  RoomOwnerTransferRequest,
  RoomPendingApprovalListResponse,
  SendRoomMessageRequest,
  ThreadReferencePick,
} from '../types/api'
import { commandReceipt, operationAt, queryOperation } from './operations'
import type { RequestOptions } from './transport'
import { ApiRequestError, get, pageQuery } from './transport'
import { ROOM_LIVE_INPUT_CHOICE_REQUIRED, ROOM_LIVE_INPUT_TARGET_UNAVAILABLE, type ConversationInputPart, type DelegatedRunLink, type OperationOutput, type RunLiveInputResult } from '@rainver/protocol'

export function roomSendWasRefused(error: unknown): boolean {
  if (!(error instanceof ApiRequestError)) return false
  // Only refusals that establish the command wrote nothing let the next attempt start fresh.
  return error.status === 422 && error.code === 'operation_invalid_input'
    || error.status === 429 && error.code === 'operation_limit_exceeded'
    || error.status === 409 && (error.code === 'operation_conflict'
      || error.code === ROOM_LIVE_INPUT_CHOICE_REQUIRED || error.code === ROOM_LIVE_INPUT_TARGET_UNAVAILABLE
      || error.code === 'reference_disclosure_confirmation_required')
}

/** A live input's recorded outcome is read back briefly; past that it is reported as still pending. */
async function roomDetailAfter(receipt:{room_id:string;space_id:string},options:RequestOptions={}):Promise<RoomDetail>{
  return get<RoomDetail>(`/rooms/${encodeURIComponent(receipt.room_id)}`,{...options,spaceId:receipt.space_id})
}

async function roomMutationAfter(receipt:{room_id:string;space_id:string},options:RequestOptions={},revoked=0):Promise<RoomAgentMutationResponse>{
  return {...await roomDetailAfter(receipt,options),revoked_grant_count:revoked}
}

async function roomInvitationAfter(receipt:{room_id:string;space_id:string;invitation_id:string}):Promise<RoomInvitation>{
  // The exact invitation, however many newer ones exist; access is the page's.
  const page=await get<RoomInvitationListResponse>(`/rooms/${encodeURIComponent(receipt.room_id)}/invitations?limit=1&invitation_id=${encodeURIComponent(receipt.invitation_id)}`,{spaceId:receipt.space_id})
  const invitation=page.items.find(item=>item.id===receipt.invitation_id);if(!invitation)throw new Error('Room invitation no longer available');return invitation
}

/** The receipt's exact message (an old one on replay, too) with the conversation it belongs to. */
async function turnAfter(receipt:{room_id:string;session_id:string;space_id:string;message_id:string},options:RequestOptions={}){
  const q=new URLSearchParams({limit:'1',message_id:receipt.message_id})
  const page=await get<{items:RoomMessage[];conversation?:RoomConversation}>(`/rooms/${encodeURIComponent(receipt.room_id)}/conversations/${encodeURIComponent(receipt.session_id)}/messages?${q}`,{...options,spaceId:receipt.space_id})
  return turnFrom(page,receipt.message_id)
}

/** The posted turn's message and conversation, read back from the conversation page. */
function turnFrom(page:{items:RoomMessage[];conversation?:RoomConversation},messageId:string):{message:RoomMessage;conversation:RoomConversation}{
  const message=page.items.find(item=>item.id===messageId)
  if(!message||!page.conversation)throw new Error('Room message no longer available')
  return {message,conversation:page.conversation}
}

/** What `room.conversation.create` answered: the conversation it created (or already had for that key). */
export interface CreatedConversationReceipt { space_id: string; room_id: string; session_id: string }

/**
 * The create command succeeded, but the person's read of the conversation it
 * made failed — refused, missing or failing for the moment. The conversation
 * exists; asking again reads this receipt rather than creating another, and
 * nothing of it is shown until a read authorizes it.
 */
export class CreatedConversationReadError extends Error {
  constructor(readonly receipt: CreatedConversationReceipt, readonly readFailure: unknown) {
    super(readFailure instanceof Error ? readFailure.message : String(readFailure))
    this.name = 'CreatedConversationReadError'
  }
}

/** An ordinary send that went into an active Run through its live input. */
export interface RoomLiveInputSent {
  message: RoomMessage
  conversation: RoomConversation
  live: { run_id: string; message_id: string; state: RunLiveInputResult['state'] }
}

export const roomsApi = {
  list: (params: { project_id?: string; limit?: number; offset?: number } = {}, options: RequestOptions = {}) => {
    const q: Record<string, string> = {}
    if (params.project_id) q.project_id = params.project_id
    if (params.limit !== undefined) q.limit = String(params.limit)
    if (params.offset !== undefined) q.offset = String(params.offset)
    return get<Page<Room>>('/rooms?' + new URLSearchParams(q), options)
  },
  pendingApprovals: (params: { limit?: number; offset?: number } = {}) => {
    const q = new URLSearchParams()
    if (params.limit !== undefined) q.set('limit', String(params.limit))
    if (params.offset !== undefined) q.set('offset', String(params.offset))
    return get<RoomPendingApprovalListResponse>(`/rooms/pending-approvals?${q}`)
  },
  create: async (body: CreateRoomRequest, idempotencyKey: string = crypto.randomUUID(), options: RequestOptions = {}): Promise<CreateRoomResponse> =>
    roomDetailAfter(await commandReceipt('room.create', body, idempotencyKey, options)),
  get: (roomId: string, options: RequestOptions = {}) => get<RoomDetail>(`/rooms/${roomId}`, options),
  /** Copy picked content into a conversation that already exists. */
  attachReferences: async (
    roomId: string,
    sessionId: string,
    body: { references: ThreadReferencePick[]; confirm_disclosure?: boolean | string[] }, options: RequestOptions = {},
  ) => {
    const receipt = await operationAt<OperationOutput<'room.conversation.attach_references'>>('POST', `/rooms/${encodeURIComponent(roomId)}/conversations/${encodeURIComponent(sessionId)}/references`, body, options.idempotencyKey ?? crypto.randomUUID(), options)
    const page = await roomsApi.messages(receipt.room_id, receipt.session_id, { limit: 50 }, { ...options, spaceId: receipt.space_id })
    return { items: page.items, task_group_ids: page.task_group_ids, conversation: page.conversation ?? null, limit: page.limit, offset: page.offset }
  },
  agentCandidates: (roomId: string, params: { q?: string; limit?: number; offset?: number; source_role_id?: string } = {}) =>
    get<RoomAgentCandidatesResponse>(`/rooms/${roomId}/agent-candidates?${pageQuery(params)}`),
  // Host restore/archive happen after the roster commits; the receipt says whether a restore was requested.
  addAgent: async (roomId: string, body: RoomAgentAddRequest, key: string = crypto.randomUUID()): Promise<RoomAgentMutationResponse> =>
    roomMutationAfter(await commandReceipt('room.agent.add', { ...body, room_id: roomId }, key)),
  addAgentPreset: async (roomId: string, body: RoomAgentPresetRequest, idempotencyKey: string = crypto.randomUUID()): Promise<RoomAgentMutationResponse> =>
    roomMutationAfter(await commandReceipt('room.agent.add_preset', { ...body, room_id: roomId }, idempotencyKey)),
  removeAgent: async (roomId: string, agentId: string, key: string = crypto.randomUUID()): Promise<RoomAgentMutationResponse> => {
    const receipt = await commandReceipt('room.agent.remove', { room_id: roomId, agent_id: agentId }, key)
    return roomMutationAfter(receipt, {}, receipt.revoked_grant_count)
  },
  invitations: (roomId: string, params: { limit?: number; offset?: number } = {}) => {
    const q = new URLSearchParams()
    if (params.limit !== undefined) q.set('limit', String(params.limit))
    if (params.offset !== undefined) q.set('offset', String(params.offset))
    return get<RoomInvitationListResponse>(`/rooms/${roomId}/invitations?${q}`)
  },
  inviteUser: async (roomId: string, body: RoomInvitationCreateRequest, key: string = crypto.randomUUID()) =>
    roomInvitationAfter(await commandReceipt('room.invitation.create', { ...body, room_id: roomId }, key)),
  decideInvitation: async (roomId: string, invitationId: string, body: RoomInvitationDecisionRequest, key: string = crypto.randomUUID()) =>
    roomInvitationAfter(await commandReceipt('room.invitation.decide', { ...body, room_id: roomId, invitation_id: invitationId }, key)),
  removeUser: async (roomId: string, userId: string, key: string = crypto.randomUUID()): Promise<RoomAgentMutationResponse | null> => {
    const receipt = await commandReceipt('room.member.remove', { room_id: roomId, user_id: userId }, key)
    invalidateConversationPages({ roomId })
    // Leaving may end the person's own access; the roster is then simply no longer theirs to read.
    return roomMutationAfter(receipt).catch(() => null)
  },
  transferOwner: async (roomId: string, body: RoomOwnerTransferRequest, key: string = crypto.randomUUID()): Promise<RoomAgentMutationResponse> => {
    const receipt = await commandReceipt('room.owner.transfer', { ...body, room_id: roomId }, key)
    invalidateConversationPages({ roomId })
    return roomMutationAfter(receipt)
  },
  claimOwner: async (roomId: string, key: string = crypto.randomUUID()): Promise<RoomAgentMutationResponse> =>
    roomMutationAfter(await commandReceipt('room.owner.claim', { room_id: roomId }, key)),
  resetAgentContext: async (roomId: string, agentId: string, sessionId?: string, options: RequestOptions = {}): Promise<RoomAgentMutationResponse> =>
    roomMutationAfter(await commandReceipt('room.agent.reset_context', { room_id: roomId, agent_id: agentId, ...(sessionId ? { session_id: sessionId } : {}) }, options.idempotencyKey ?? crypto.randomUUID(), options), options),
  summarizeAgentContext: async (roomId: string, agentId: string, key: string = crypto.randomUUID()): Promise<RoomAgentMutationResponse> =>
    roomMutationAfter(await commandReceipt('room.agent.summarize_context', { room_id: roomId, agent_id: agentId }, key)),
  /** The Agent summarizes its session, and its next turn starts from that summary. */
  compactAgentContext: async (roomId: string, agentId: string, sessionId: string, options: RequestOptions = {}) => {
    await commandReceipt('room.agent.summarize_context', { room_id: roomId, agent_id: agentId, session_id: sessionId, compact: true }, options.idempotencyKey ?? crypto.randomUUID(), options)
  },
  restartFromSummary: async (roomId: string, agentId: string, key: string = crypto.randomUUID()): Promise<RoomAgentMutationResponse> =>
    roomMutationAfter(await commandReceipt('room.agent.restart_from_summary', { room_id: roomId, agent_id: agentId }, key)),
  conversations: (roomId: string, params: { limit?: number; offset?: number; status?: 'archived' | 'deleted'; knownRevision?: string } = {}, options: RequestOptions = {}) => {
    const q = new URLSearchParams()
    if (params.limit !== undefined) q.set('limit', String(params.limit))
    if (params.offset !== undefined) q.set('offset', String(params.offset))
    if (params.status) q.set('status', params.status)
    if (params.knownRevision !== undefined) q.set('known_revision', params.knownRevision)
    return get<Page<RoomConversation> & { revision?: string; unchanged?: boolean }>(`/rooms/${roomId}/conversations?${q}`, options)
  },
  conversationDefaults: async (roomId: string, options: RequestOptions = {}) => {
    const result = await queryOperation('room.settings.read', {room_id:roomId}, options)
    if (!('status' in result) || result.status !== 'succeeded') throw new Error('Room settings unavailable')
    return result.data
  },
  saveConversationDefaults: async (roomId: string, defaults: import('@rainver/protocol').RoomConversationDefault[], expectedRevision: number, options: RequestOptions = {}) => {
    await commandReceipt('room.defaults.save', {room_id:roomId,defaults,expected_revision:expectedRevision}, options.idempotencyKey ?? crypto.randomUUID(),options)
  },
  setConversationArchived: async (roomId: string, sessionId: string, archived: boolean, options: RequestOptions = {}) => {
    await commandReceipt(archived ? 'room.conversation.archive' : 'room.conversation.restore',
      { room_id: roomId, session_id: sessionId }, options.idempotencyKey ?? crypto.randomUUID(), options)
    invalidateConversationPages({ roomId, conversationId: sessionId })
  },
  restoreDeletedConversation: async (roomId: string, sessionId: string, options: RequestOptions = {}) => {
    await commandReceipt('room.conversation.restore_deleted', { room_id: roomId, session_id: sessionId }, options.idempotencyKey ?? crypto.randomUUID(), options)
  },
  deleteConversation: async (roomId: string, sessionId: string, options: RequestOptions = {}) => {
    await commandReceipt('room.conversation.delete', { room_id: roomId, session_id: sessionId }, options.idempotencyKey ?? crypto.randomUUID(), options)
    invalidateConversationPages({ roomId, conversationId: sessionId })
  },
  /**
   * Opens a Room conversation for execution setup. `reuseOpenDraft: false` is
   * the person explicitly starting a new conversation: the server always
   * creates one rather than returning an older unused draft of the Room.
   * A caller asking again for the same draft passes the same
   * `idempotencyKey`: the server then answers with the conversation it
   * already made, and only the read below runs again.
   *
   * Two steps: the command that creates it, then the person's read of what it
   * created. Once the command has answered, a failed read (refused, 404, a
   * 5xx, a lost connection) throws `CreatedConversationReadError` with that
   * receipt; a caller passing it back as `created` only reads that
   * conversation again and never asks to create one. `onReceipt` hears the
   * command's answer as soon as it arrives, before the read, so a caller can
   * keep it whatever the read, or the caller's own later steps, then do.
   */
  createConversation: async (roomId: string, options: RequestOptions = {}, { reuseOpenDraft, created, onReceipt }: {
    reuseOpenDraft?: boolean
    created?: CreatedConversationReceipt
    onReceipt?: (receipt: CreatedConversationReceipt) => void
  } = {}): Promise<RoomConversation> => {
    let receipt: CreatedConversationReceipt
    if (created) receipt = created
    else {
      const answer = await commandReceipt('room.conversation.create', { room_id: roomId, ...(reuseOpenDraft === false ? { reuse_open_draft: false } : {}) },
        options.idempotencyKey ?? crypto.randomUUID(), options)
      receipt = { space_id: answer.space_id, room_id: answer.room_id, session_id: answer.session_id }
      onReceipt?.(receipt)
    }
    try {
      // A read, not part of the command: it carries no idempotency key.
      const page = await roomsApi.messages(receipt.room_id, receipt.session_id, { limit: 1 }, { ...options, idempotencyKey: undefined, spaceId: receipt.space_id })
      if (!page.conversation) throw new Error('Room conversation no longer available')
      return page.conversation
    } catch (cause) {
      throw new CreatedConversationReadError({ space_id: receipt.space_id, room_id: receipt.room_id, session_id: receipt.session_id }, cause)
    }
  },
  messages: (
    roomId: string,
    sessionId: string,
    params: { limit?: number; offset?: number; messageId?: string; knownRevision?: string } = {}, options: RequestOptions = {},
  ) => {
    const q = new URLSearchParams()
    if (params.limit !== undefined) q.set('limit', String(params.limit))
    if (params.offset !== undefined) q.set('offset', String(params.offset))
    if (params.messageId !== undefined) q.set('message_id', params.messageId)
    if (params.knownRevision !== undefined) q.set('known_revision', params.knownRevision)
    return (
    get<{
      items: RoomMessage[]
      /** What people said while the turn was taken, not yet posted. */
      queued?: QueuedRoomMessage[]
      /** Visible active Room Runs across the conversation, on the first page. */
      active_run_ids?: string[]
      /** The delegated Runs among those the page's messages name, as far as this viewer may read them. */
      delegated_runs?: DelegatedRunLink[]
      conversation?: RoomConversation
      task_group_ids: string[]
      limit: number
      offset: number
      /** What `knownRevision` answers, when it was given (empty for none held). */
      revision?: string
      /** The page is still the one of `knownRevision`; its content is not repeated. */
      unchanged?: boolean
    }>(`/rooms/${roomId}/conversations/${sessionId}/messages?${q}`, options)
    )
  },
  sendMessage: async (
    roomId: string,
    sessionId: string,
    body: Omit<SendRoomMessageRequest, 'input_parts' | 'queue'> & { input_parts?: ConversationInputPart[]; queue?: boolean },
    /**
     * `onAccepted` is called as soon as the server records the message, with the
     * Runs its receipt names, before the message is read back: a failed reread
     * cannot hide that it was sent or what it started.
     */
    options: RequestOptions & { onAccepted?: (accepted: { runIds: string[] }) => void } = {},
  ): Promise<{ message: RoomMessage; conversation: RoomConversation; task_group_ids: string[]; run_ids: string[] } | QueuedRoomMessageResponse | { queued: null } | RoomLiveInputSent> => {
    if (options.signal?.aborted) throw new DOMException('Request aborted', 'AbortError')
    const epoch = sessionEpoch()
    const { signal, onAccepted, ...commandOptions } = options
    const receipt = await commandReceipt('room.message.send', { ...body, room_id: roomId, session_id: sessionId }, options.idempotencyKey ?? crypto.randomUUID(), onAccepted ? commandOptions : options)
      .catch(error => {
        // Several active Runs could take it, or the Run the person chose no longer can: nothing was
        // recorded or sent, and the person chooses (`modules/rooms.md`).
        const metadata = error instanceof ApiRequestError ? (error.payload?.error as { metadata?: Record<string, unknown> } | undefined)?.metadata : undefined
        if (metadata?.code === ROOM_LIVE_INPUT_CHOICE_REQUIRED || metadata?.code === ROOM_LIVE_INPUT_TARGET_UNAVAILABLE) {
          throw new ApiRequestError(error.message, error.status, metadata.code, metadata, error.requestId)
        }
        throw error
      })
    if (sessionEpoch() !== epoch) throw new DOMException('Account changed', 'AbortError')
    onAccepted?.({ runIds: receipt.status === 'live_input' ? [receipt.run_id] : receipt.status === 'queued' ? [] : receipt.run_ids })
    if (signal?.aborted) throw new DOMException('Request aborted', 'AbortError')
    try {
      if (receipt.status === 'live_input') {
        // Added to an active Run; the message is canonical in the conversation, its outcome is the Run's to report.
        return { ...await turnAfter(receipt, options), live: { run_id: receipt.run_id, message_id: receipt.message_id, state: receipt.delivery_state } }
      }
      if (receipt.status === 'queued') {
        // Queued messages are listed whole with any page; only one item is needed.
        const page = await roomsApi.messages(receipt.room_id, receipt.session_id, { limit: 1 }, { ...options, spaceId: receipt.space_id })
        // A successful receipt is durable even if the message already left the queue.
        return { queued: page.queued?.find(item => item.id === receipt.queued_id) ?? null }
      }
      return { ...await turnAfter(receipt, options), task_group_ids: receipt.task_group_ids, run_ids: receipt.run_ids }
    } catch (error) {
      // The write receipt already succeeded. A read failure must preserve the send key.
      throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { cause: error })
    }
  },
  /** Takes back one's own message that is still waiting for the turn. */
  withdrawQueuedMessage: async (roomId: string, sessionId: string, queuedId: string, options: RequestOptions = {}) => {
    const receipt = await commandReceipt('room.message.withdraw_queued', { room_id: roomId, session_id: sessionId, queued_id: queuedId }, options.idempotencyKey ?? crypto.randomUUID(), options)
    return { id: receipt.queued_id }
  },
  retryMessage: async (roomId: string, sessionId: string, runId: string, options: RequestOptions = {}): Promise<Omit<ConversationRetryResponse, 'reused'>> => {
    const { space_id: _space, room_id: _room, ...retry } = await commandReceipt('room.message.retry', { room_id: roomId, session_id: sessionId, run_id: runId }, options.idempotencyKey ?? crypto.randomUUID(), options)
    return retry
  },
  /** The receipt identifies the Runs; its internal instruction is hidden from the transcript. */
  continueAfterProposal: (
    roomId: string,
    sessionId: string,
    body: ContinueRoomAfterProposalRequest, options: RequestOptions = {},
  ) => commandReceipt('room.message.continue_after_proposal', { ...body, room_id: roomId, session_id: sessionId }, options.idempotencyKey ?? crypto.randomUUID(), options),
  /** Posts the topic as the person's message and dispatches the first wave; 409 while another discussion is active. */
  openDiscussion: async (roomId: string, sessionId: string, body: OpenRoomDiscussionRequest, options: RequestOptions = {}): Promise<OpenRoomDiscussionResponse> => {
    const receipt = await commandReceipt('room.discussion.start', { ...body, room_id: roomId, session_id: sessionId }, options.idempotencyKey ?? crypto.randomUUID(), options)
    const scoped = { ...options, spaceId: receipt.space_id }
    const [turn, detail] = await Promise.all([turnAfter(receipt, options), roomsApi.discussion(receipt.room_id, receipt.session_id, receipt.discussion_id, scoped)])
    return { ...turn, task_group_ids: receipt.task_group_ids, run_ids: receipt.run_ids, discussion: detail.discussion }
  },
  /** Newest first. */
  discussions: (roomId: string, sessionId: string, options: RequestOptions = {}) =>
    get<RoomDiscussionListResponse>(`/rooms/${roomId}/conversations/${sessionId}/discussions`, options),
  discussion: (roomId: string, sessionId: string, discussionId: string, options: RequestOptions = {}) =>
    get<RoomDiscussionDetail>(`/rooms/${roomId}/conversations/${sessionId}/discussions/${discussionId}`, options),
  /** No further waves; the Manager then writes the conclusion. */
  stopDiscussion: (roomId: string, sessionId: string, discussionId: string, options: RequestOptions = {}) =>
    commandReceipt('room.discussion.stop', { room_id: roomId, session_id: sessionId, discussion_id: discussionId }, options.idempotencyKey ?? crypto.randomUUID(), options),
  /** Adds rounds; on an emergent discussion held at its cap this also opens it. */
  extendDiscussion: (roomId: string, sessionId: string, discussionId: string, body: ExtendRoomDiscussionRequest, options: RequestOptions = {}) =>
    commandReceipt('room.discussion.extend', { ...body, room_id: roomId, session_id: sessionId, discussion_id: discussionId }, options.idempotencyKey ?? crypto.randomUUID(), options),
  /** The Space's quota lines, the windows of the logins this conversation's Agents use, and what is held. */
  conversationQuota: (roomId: string, sessionId: string, options: RequestOptions = {}) =>
    get<RoomConversationQuota>(`/rooms/${roomId}/conversations/${sessionId}/quota`, options),
  /** "Continue anyway": admits the Agent-triggered turns held at the reserve line (Project writer). */
  continuePastQuota: async (roomId: string, sessionId: string, options: RequestOptions = {}): Promise<RoomConversationQuota> => {
    const receipt = await commandReceipt('room.quota.continue', { room_id: roomId, session_id: sessionId }, options.idempotencyKey ?? crypto.randomUUID(), options)
    return roomsApi.conversationQuota(receipt.room_id, receipt.session_id, { ...options, spaceId: receipt.space_id })
  },
}
