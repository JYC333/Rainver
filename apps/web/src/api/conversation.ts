import { mergeAbortSignals } from '../lib/mergeAbortSignals'
import { sessionEpoch } from '../lib/sessionResidue'
import type {
  ApiError,
  ChatTurnAccepted,
  ChatTurnOut,
  ConversationAttachmentMutation,
  ConversationAttachmentMutationResponse,
  ConversationExecutionInitializeRequest,
  ConversationExecutionPreflightRequest,
  ConversationExecutionPreflightResponse,
  ConversationExecutionSummary,
  DiagnosticTurnPart,
  Message,
  Page,
  ReflectResult,
  RunTurn,
  Session,
  TurnStreamFrame,
} from '../types/api'
import { commandReceipt, queryOperation } from './operations'
import { readServerSentEvents } from './streams'
import { turnConnections } from './turnConnections'
import { receiveTurnFrame, shownTurn, type ReceivedTurn } from './turnFrames'
import type { RequestOptions } from './transport'
import { _spaceId, accountFetch, accountHeaders, ApiRequestError, BASE, del, formatApiErrorMessage, get, noteAccountSwitched, requestSessionCheck, streamRefusal } from './transport'
import type { ConversationInputFileSearchResponse, ConversationInputMediaOut, FollowedTurn, OperationInput } from '@rainver/protocol'
import { RecentConversationPageSchema, ATTENTION_READING_RECEIPTS_HEADER, ConversationInputMediaOutSchema, TURN_TEXT_APPENDED_HEADER, TurnOutputRefSchema, TurnStreamErrorSchema } from '@rainver/protocol'

export const conversationInputApi = {
  uploadImage: (file: File, onProgress?: (progress: number) => void, options: RequestOptions = {}): Promise<ConversationInputMediaOut> => {
    const form = new FormData()
    form.append('file', file, file.name)
    return new Promise((resolve, reject) => {
      // Captured when the request is sent (below), never when it answers.
      let startedIn: number
      const xhr = new XMLHttpRequest()
      xhr.open('POST', `${BASE}/conversation-inputs/media`)
      xhr.withCredentials = true
      xhr.setRequestHeader('X-Rainver-Space-Id', options.spaceId ?? _spaceId)
      for (const [name, value] of Object.entries(accountHeaders())) xhr.setRequestHeader(name, value)
      xhr.upload.onprogress = event => {
        if (event.lengthComputable) onProgress?.(Math.round((event.loaded / event.total) * 100))
      }
      xhr.onerror = () => reject(new ApiRequestError('Image upload failed', 0))
      xhr.onabort = () => reject(new ApiRequestError('Image upload cancelled', 0))
      xhr.onload = () => {
        if (xhr.status === 401 && !options.signal?.aborted) requestSessionCheck(startedIn)
        noteAccountSwitched(xhr.status, xhr.getResponseHeader('x-rainver-account-switched'), startedIn, options.signal)
        let payload: unknown = null
        try { payload = xhr.responseText ? JSON.parse(xhr.responseText) : null } catch { /* use status text */ }
        if (xhr.status < 200 || xhr.status >= 300) {
          const error = payload && typeof payload === 'object'
            ? payload as ApiError & { code?: unknown }
            : { error: `${xhr.status} ${xhr.statusText}` }
          const message = formatApiErrorMessage(error, `${xhr.status} ${xhr.statusText}`)
          reject(new ApiRequestError(message, xhr.status, typeof error.code === 'string' ? error.code : undefined, error as unknown as Record<string, unknown>))
          return
        }
        try {
          resolve(ConversationInputMediaOutSchema.parse(payload))
        } catch {
          reject(new ApiRequestError('Image upload returned an invalid response', xhr.status))
        }
      }
      const abort = () => xhr.abort()
      options.signal?.addEventListener('abort', abort, { once: true })
      xhr.addEventListener('loadend', () => options.signal?.removeEventListener('abort', abort), { once: true })
      if (options.signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return }
      startedIn = sessionEpoch()
      xhr.send(form)
    })
  },
  deletePendingImage: (mediaId: string, options: RequestOptions = {}) => del<null>(`/conversation-inputs/media/${encodeURIComponent(mediaId)}`, options),
  imageBlob: async (mediaId: string, options: RequestOptions = {}): Promise<Blob> => {
    const headers: Record<string, string> = { 'X-Rainver-Space-Id': options.spaceId ?? _spaceId, ...accountHeaders() }
    const startedIn = sessionEpoch()
    const response = await accountFetch(`${BASE}/conversation-inputs/media/${encodeURIComponent(mediaId)}`, { headers, signal: options.signal })
    if (!response.ok) throw await streamRefusal(response, 'Could not load image', startedIn, options.signal)
    return response.blob()
  },
  searchFiles: (sessionId: string, query: string, signal?: AbortSignal, options: RequestOptions = {}) =>
    get<ConversationInputFileSearchResponse>(`/sessions/${encodeURIComponent(sessionId)}/input-files?q=${encodeURIComponent(query)}&limit=20`, { ...options, signal: mergeAbortSignals(signal, options.signal) }),
}

/**
 * A `server.error` frame, as the failure it reports. A 401 inside an opened
 * turn stream is the server finding the session gone mid-stream (logout,
 * revocation), so it requests the same check as a refused response; a 404 is the
 * Run no longer being readable in full and leaves the session alone.
 */
function turnStreamFailure(data: string, startedIn: number): ApiRequestError {
  const parsed = TurnStreamErrorSchema.safeParse(JSON.parse(data))
  const failure = parsed.success ? parsed.data : null
  if (failure?.status === 401) requestSessionCheck(startedIn)
  return new ApiRequestError(failure?.message ?? 'Live progress could not be read.', failure?.status ?? 502, failure?.error)
}

function turnStreamUrl(runId: string): string {
  return `${BASE}/runs/${encodeURIComponent(runId)}/turn/stream`
}

function streamHeaders(spaceId?: string): Record<string, string> {
  const headers: Record<string, string> = { ...accountHeaders(), [ATTENTION_READING_RECEIPTS_HEADER]: '1', [TURN_TEXT_APPENDED_HEADER]: '1' }
  headers['X-Rainver-Space-Id'] = spaceId ?? _spaceId
  return headers
}

type TurnStreamOptions = {
  spaceId?: string
  signal?: AbortSignal
  onTurn: (turn: RunTurn) => void
}
const isSettled = (turn: RunTurn | null) => turn?.state === 'done' || turn?.state === 'failed'

/**
 * Reads one connection of a turn stream and returns the turn it ended on.
 *
 * Every frame hands the caller the whole turn so far. How the ending is
 * judged belongs to the caller: `streamTurnParts` reports a stream that
 * ended on `working`, `followTurn` opens another connection. A frame that does
 * not follow from the ones before it (`receiveTurnFrame`) ends the read as a
 * broken connection does, so what is shown stays and is put right by the
 * snapshot the next connection begins with.
 *
 * The read ends at the first settled frame (`done` or `failed`), whether
 * it is the opening snapshot or a state change. The server sends nothing
 * after one, so what is left is only the close. A connection that broke in
 * that gap would otherwise throw away the settled state it had already
 * delivered: the follow would reconnect, and a refusal on the reconnect
 * would make a finished turn read as failed.
 */
async function readTurnStream(url: string, options: TurnStreamOptions): Promise<RunTurn | null> {
  const startedIn = sessionEpoch()
  const response = await accountFetch(url, {
    headers: streamHeaders(options.spaceId),
    signal: options.signal,
  })
  if (!response.ok || !response.body) throw await streamRefusal(response, 'Live progress could not be read.', startedIn, options.signal)
  let received: ReceivedTurn | null = null
  let turn: RunTurn | null = null
  for await (const { event, data } of readServerSentEvents(response)) {
    if (event === 'server.error') throw turnStreamFailure(data, startedIn)
    const frame = JSON.parse(data) as TurnStreamFrame | { error?: string; message?: string }
    if (!('type' in frame)) continue
    received = receiveTurnFrame(received, frame)
    if (!received) throw turnStreamInterrupted()
    turn = shownTurn(received)
    if (!options.signal?.aborted) options.onTurn(turn)
    // Returning cancels the body (`readServerSentEvents`'s `finally`).
    if (isSettled(turn)) return turn
  }
  return turn
}

/** How often a turn is read that has no stream of its own. */
export const TURN_READ_MS = 2500
/** Reads the turn until it has settled; `onTurn` hears of each change. The parts already here are not sent again. */
async function readTurnAgain(runId: string, options: TurnStreamOptions): Promise<RunTurn> {
  let turn: RunTurn | undefined, held = ''
  while (true) {
    const { held: next, parts_from: from = 0, ...read } = await get<FollowedTurn>(`/runs/${encodeURIComponent(runId)}/turn?${new URLSearchParams({ held })}`,
      { spaceId: options.spaceId, signal: options.signal })
    const kept = turn?.parts.slice(0, from) ?? []
    const changed = !turn || JSON.stringify({ ...turn, parts: turn.parts.slice(from) }) !== JSON.stringify(read)
    turn = { ...read, parts: [...kept, ...read.parts] }
    held = next
    if (changed && !options.signal?.aborted) options.onTurn(turn)
    if (isSettled(turn)) return turn
    await pauseFor(TURN_READ_MS, options.signal)
  }
}
/** Ends early when the browser comes back online, and rejects when it is cancelled. Without `ms` only that ends it. */
function pauseFor(ms: number | null, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException('Request aborted', 'AbortError')); return }
    // Absent outside a browser, where there is no such event to wait for.
    const browser = typeof window === 'undefined' || ms === null ? null : window
    const release = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', aborted)
      browser?.removeEventListener('online', online)
    }
    const online = () => { release(); resolve() }
    const aborted = () => { release(); reject(new DOMException('Request aborted', 'AbortError')) }
    const timer = ms === null ? undefined : setTimeout(online, ms)
    signal?.addEventListener('abort', aborted, { once: true })
    browser?.addEventListener('online', online, { once: true })
  })
}

/**
 * One reading of a turn, over its stream or without one (`TurnConnections`).
 * Which of them it is can change meanwhile; both begin with the whole turn.
 * Ends like `readTurnStream`.
 */
async function readLiveTurn(runId: string, { url = turnStreamUrl(runId), ...options }: TurnStreamOptions & { url?: string }): Promise<RunTurn | null> {
  const startedIn = sessionEpoch()
  const seat = turnConnections.follow()
  try {
    while (true) {
      // Another way to read it is another request: never for a session that has ended.
      if (sessionEpoch() !== startedIn) throw new DOMException('Account changed', 'AbortError')
      const { access, changed } = seat
      const reading = { ...options, signal: mergeAbortSignals(options.signal, changed) }
      try {
        if (access === 'wait') { await pauseFor(null, reading.signal); continue }
        const turn = access === 'stream' ? await readTurnStream(url, reading) : await readTurnAgain(runId, reading)
        if (!changed.aborted || isSettled(turn)) return turn
      } catch (error) {
        if (!changed.aborted || options.signal?.aborted) throw error
      }
    }
  } finally { seat.leave() }
}

/**
 * The live turn, as parts.
 *
 * `onTurn` receives the whole turn on every change rather than a patch: a
 * turn is small, and handing a renderer the current state is simpler to hold
 * correctly than replaying appends and updates into a local copy.
 */
export async function streamTurnParts(runId: string, options: TurnStreamOptions): Promise<void> {
  const turn = await readLiveTurn(runId, options)
  // The server sends the settled state before it closes, so a stream that
  // ends on `working` ended for some other reason — the poll hit a database
  // error, the connection dropped, a proxy timed out. Resolving quietly here
  // would leave the caller holding a turn that says the Agent is still
  // working, on a reply that is finished, with nothing to correct it: the
  // stream is gone and every read-back guard treats a held turn as current.
  // Reported so the caller can go and read the turn again.
  //
  // `blocked` is deliberately not included. The server keeps that stream
  // open on purpose — the turn resumes where it stopped once somebody
  // decides — so it waits at human pace, and an idle timeout on that
  // connection is the ordinary ending rather than a fault. Reporting it
  // would make the caller drop the one turn that carries the approval link.
  //
  // A stream that closed without one frame — an empty 200 from a proxy —
  // ended the same way: nothing says the turn settled.
  if (!turn || turn.state === 'working') throw turnStreamInterrupted()
}

/** The stream is of no more use before the turn settled; the turn itself goes on (`isTurnStreamInterruption`). */
function turnStreamInterrupted(): ApiRequestError {
  return new ApiRequestError('Live progress stopped before the reply was finished.', 502, 'turn_stream_interrupted')
}

const TURN_STREAM_RECONNECT_BASE_MS = 1_000
const TURN_STREAM_RECONNECT_MAX_MS = 10_000
/** A connection held open this long worked, whatever ended it. */
const TURN_STREAM_HEALTHY_MS = 15_000
/** Reads of a settled turn's reply that may find no row before the read is given up. */
const TURN_REPLY_MISSING_READS = 4

/**
 * Whether a turn stream broke rather than being refused: the connection
 * dropped (a network `TypeError`, including one raised mid-body), the server
 * could not keep polling, or the stream ended before the turn settled. The
 * Run itself is unaffected, so reading the turn again is the remedy. A 4xx —
 * a session gone, a Run no longer readable — is a refusal and is never
 * retried; neither is a cancelled request.
 */
export function isTurnStreamInterruption(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return false
  if (error instanceof TypeError) return true
  const status = answeredStatus(error)
  return status !== null && status >= 500
}

/**
 * The HTTP status the server answered a failed request with; `null` when the
 * request got no answer. Structural rather than `instanceof`, so a test
 * double of the error class reads the same way.
 */
function answeredStatus(error: unknown): number | null {
  const status = error instanceof Error ? (error as { status?: unknown }).status : undefined
  return typeof status === 'number' ? status : null
}

/**
 * Whether a keyed command's failure leaves it unknown if the server recorded
 * the command: the request never got an answer, the answer was a 5xx (a proxy
 * can fail after the commit), or the first attempt is still executing. Sending
 * the same submission again must then carry the same key, so it replays the
 * recorded receipt instead of running a second time. Any other answer is the
 * server's refusal: nothing was recorded, and since a refusal is itself kept
 * against its key, the next attempt needs a new one.
 */
export function isCommandOutcomeUnknown(error: unknown): boolean {
  const status = answeredStatus(error)
  if (status === null) return true
  return status >= 500 || (error as { code?: unknown }).code === 'idempotency_in_progress'
}

/**
 * Waits before the next read of a turn or its reply: doubling from one second
 * to a ten-second ceiling. The browser coming back online ends the wait at
 * once, so a reply is not held back by a delay chosen while offline.
 */
function recoveryDelay(failures: number, signal?: AbortSignal): Promise<void> {
  return pauseFor(Math.min(TURN_STREAM_RECONNECT_MAX_MS, TURN_STREAM_RECONNECT_BASE_MS * 2 ** (failures - 1)), signal)
}

type FollowTurnOptions = TurnStreamOptions & {
  url?: string
  /**
   * Consecutive connections that brought nothing new, reported after each
   * one; `0` once a connection brings news again. For a quiet notice only:
   * the turn is still being followed.
   */
  onInterrupted?: (consecutive: number) => void
}

/**
 * Follows a turn to its end, opening the stream again when a connection
 * breaks before the turn settled — including while it is blocked, since a
 * blocked turn resumes on the same Run.
 *
 * A dropped connection says nothing about the Run: it keeps working on the
 * server, so no number of broken connections makes the turn failed. The
 * follow ends on the server's settled state, a refusal (thrown at once), or
 * cancellation. Each new connection starts from a fresh snapshot, which
 * replaces whatever the previous one left, so nothing is applied twice.
 *
 * The wait between connections doubles to a ceiling and starts over only when
 * a connection brought news: a frame after its opening snapshot, an opening
 * snapshot that differs from the previous connection's, or a connection that
 * stayed open long enough to have worked (a blocked turn's stream is held open
 * and ends on an idle timeout). An opening snapshot alone is not news — every
 * connection sends one, so counting it would reopen a stream that breaks right
 * after it once a second for as long as it keeps breaking.
 */
export async function followTurn(runId: string, options: FollowTurnOptions): Promise<RunTurn> {
  /** Drives the wait before the next connection. */
  let failures = 0
  /** Consecutive connections that brought nothing new. */
  let idle = 0
  let previousOpening: string | null = null
  while (true) {
    let frames = 0
    let opening: string | null = null
    const openedAt = Date.now()
    try {
      const turn = await readLiveTurn(runId, {
        ...options,
        onTurn: next => {
          frames += 1
          if (frames === 1) opening = JSON.stringify(next)
          if (idle > 0 && (frames > 1 || opening !== previousOpening)) {
            idle = 0
            failures = 0
            options.onInterrupted?.(0)
          }
          options.onTurn(next)
        },
      })
      if (options.signal?.aborted) throw new DOMException('Request aborted', 'AbortError')
      if (turn && isSettled(turn)) return turn
    } catch (error) {
      if (options.signal?.aborted || !isTurnStreamInterruption(error)) throw error
    }
    const delivered = frames as number
    const news = delivered > 1
      || (delivered === 1 && (opening as string | null) !== previousOpening)
      || Date.now() - openedAt >= TURN_STREAM_HEALTHY_MS
    if (delivered > 0) previousOpening = opening
    if (news) {
      if (idle > 0) options.onInterrupted?.(0)
      idle = 0
      failures = 1
    } else {
      idle += 1
      failures += 1
      options.onInterrupted?.(idle)
    }
    await recoveryDelay(failures, options.signal)
  }
}

/**
 * A turn the server settled whose saved reply this client was refused: the
 * conversation is no longer readable. The refusal concerns the read, not the
 * turn, so `state` is the server's own verdict — a done turn is not shown as
 * failed (it would be sent again and run twice), and a failed one (a
 * verification failure keeps its reply) is not shown as done.
 */
export class TurnReplyRefusedError extends ApiRequestError {
  constructor(readonly refusal: Error, readonly runId: string, readonly state: 'done' | 'failed' = 'done') {
    const answered = refusal as Partial<ApiRequestError>
    super(refusal.message, answered.status ?? 0, answered.code, answered.payload, answered.requestId)
    this.name = 'TurnReplyRefusedError'
  }
}

/**
 * The saved reply of a turn the server has settled (done, or failed with a
 * reply it kept, as `state` says).
 *
 * The turn's state was already decided on the server; this is only the read
 * of what it wrote, so a failure here must not be reported as the turn
 * failing — a person shown a failed turn sends it again, and it runs twice.
 * A broken connection or a 5xx is read again, with the same waits as the
 * stream, until the reply arrives or the request is cancelled. A refusal is
 * thrown as `TurnReplyRefusedError`. `null` when the row is still absent after
 * a few reads, which the caller shows as a finished turn without its saved
 * reply.
 *
 * `read` is the caller's read of the conversation's messages, so it carries
 * the caller's own scope and cancellation.
 */
export async function readTurnReply(read: () => Promise<Message[]>, runId: string, signal?: AbortSignal, state: 'done' | 'failed' = 'done'): Promise<Message | null> {
  const options = { signal }
  let failures = 0
  let missing = 0
  while (true) {
    try {
      const messages = await read()
      if (options.signal?.aborted) throw new DOMException('Request aborted', 'AbortError')
      const reply = messages.find(message => message.role === 'assistant' && message.run_id === runId
        && message.metadata_json?.status !== 'waiting_for_review')
      if (reply) return reply
      missing += 1
      if (missing >= TURN_REPLY_MISSING_READS) return null
      failures = missing
    } catch (error) {
      if (options.signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) throw error
      if (!isTurnStreamInterruption(error)) {
        throw error instanceof Error && answeredStatus(error) !== null ? new TurnReplyRefusedError(error, runId, state) : error
      }
      failures += 1
    }
    await recoveryDelay(failures, options.signal)
  }
}

/** Verification can fail after the runtime has written a usable reply. */
export function turnMayHaveReply(turn: RunTurn): boolean {
  return turn.state !== 'failed' || turn.parts.some(part =>
    (part.type === 'diagnostic' && part.error_code === 'verification_failed')
    || (part.type === 'text' && !part.streamed && part.text.trim().length > 0))
}

export function submitChatTurn(
  agentId: string,
  body: Omit<OperationInput<'agent.chat.send'>, 'agent_id'>,
  options: RequestOptions,
) {
  return commandReceipt('agent.chat.send', { ...body, agent_id: agentId }, options.idempotencyKey ?? crypto.randomUUID(), options)
}

export async function postChatTurn(
  agentId: string,
  body: Omit<OperationInput<'agent.chat.send'>, 'agent_id'>,
  options: RequestOptions & {
    onAccepted?: (accepted: ChatTurnAccepted) => void
    onTurn?: (turn: RunTurn) => void
    onInterrupted?: (consecutive: number) => void
  } = {},
): Promise<ChatTurnOut> {
  // One keyed turn command, never retried automatically; the stream is a read.
  // The caller supplies the key of a submission whose outcome it did not
  // learn, so sending that submission again replays it instead of adding it.
  if (options.signal?.aborted) throw new DOMException('Request aborted', 'AbortError')
  const epoch = sessionEpoch()
  const { signal, ...commandOptions } = options
  const { space_id: _space, ...accepted } = await submitChatTurn(agentId, body, commandOptions)
  if (sessionEpoch() !== epoch) throw new DOMException('Account changed', 'AbortError')
  options.onAccepted?.(accepted)
  if (signal?.aborted) throw new DOMException('Request aborted', 'AbortError')
  // The Run outlives any one connection to it, so a dropped stream is
  // reopened rather than reported as the turn failing.
  const turn = await followTurn(accepted.run_id, {
    url: accepted.event_stream_url,
    spaceId: options.spaceId,
    signal: options.signal,
    onTurn: next => options.onTurn?.(next),
    onInterrupted: options.onInterrupted,
  })
  // The turn is over. Its durable form is the assistant message the Run
  // finalized into — the stream is what the person watched, the message is
  // what the conversation keeps.
  const failed = turn.state === 'failed'
  const failure = failed ? turn.parts.find(
    (part): part is DiagnosticTurnPart => part.type === 'diagnostic' && part.level === 'error') : undefined
  const completion = {
    schema_version: 'chat_turn_completion.v1' as const,
    session_id: accepted.session_id,
    run_id: accepted.run_id,
    ok: !failed,
    ...(failed ? {
      error: failure?.text ?? 'The assistant could not complete this turn.',
      error_code: failure?.error_code ?? 'run_failed',
    } : {}),
  }
  const assistant = turnMayHaveReply(turn) ? await readTurnReply(
    () => sessionsApi.messages(accepted.session_id, { spaceId: options.spaceId, signal }, { replyToRun: accepted.run_id }),
    accepted.run_id,
    options.signal,
    failed ? 'failed' : 'done',
  ) : null
  if (!assistant) {
    // Done on the server, with no saved reply found: still a finished turn.
    return {
      ...completion,
      assistant_message: null,
    }
  }
  const artifactRefs = Array.isArray(assistant.metadata_json?.artifact_refs)
    ? assistant.metadata_json.artifact_refs.filter((value): value is string => typeof value === 'string')
    : []
  const actionPreviews = Array.isArray(assistant.metadata_json?.action_previews)
    ? assistant.metadata_json.action_previews as ChatTurnOut['action_previews']
    : undefined
  const outputRef = TurnOutputRefSchema.safeParse(assistant.metadata_json?.output_ref)
  return {
    ...completion,
    reply: assistant.content,
    assistant_message: {
      schema_version: 'assistant_message.v1',
      id: assistant.id,
      session_id: accepted.session_id,
      run_id: accepted.run_id,
      content: assistant.content,
      ...(outputRef.success ? { output_ref: outputRef.data } : {}),
      ...(assistant.metadata_json?.gmail_result === true ? { gmail_result: true as const } : {}),
      artifact_refs: artifactRefs,
      tool_call_refs: actionPreviews?.flatMap(preview =>
        preview.tool_call_id ? [preview.tool_call_id] : []) ?? [],
      created_at: assistant.created_at,
    },
    ...(actionPreviews ? { action_previews: actionPreviews } : {}),
  }
}

// ── Sessions ──────────────────────────────────────────────────────────────
export const sessionsApi = {
  recent: async (page: { limit: number; offset: number; session_id?: string }, options: RequestOptions) => {
    const params = new URLSearchParams({ limit: String(page.limit), offset: String(page.offset) })
    if (page.session_id) params.set('session_id', page.session_id)
    return RecentConversationPageSchema.parse(await get<unknown>('/sessions/directory/recent?' + params, options))
  },
  list:       (params: Record<string, string> = {}, options?: RequestOptions) =>
    get<Page<Session>>('/sessions?' + new URLSearchParams(params), options),
  create:     async (data: { title?: string | null; project_id?: string | null; project_folder_id?: string | null; metadata?: Record<string, unknown> | null }, key: string = crypto.randomUUID(), options: RequestOptions = {}) => {
    const receipt = await commandReceipt('session.create', data, key, options)
    return get<Session>(`/sessions/${encodeURIComponent(receipt.session_id)}`, { spaceId: receipt.space_id })
  },
  get:        (id: string, options: RequestOptions = {})                          => get<Session>(`/sessions/${id}`, options),
  messages:   (id: string, options: RequestOptions = {}, view?: 'workspace_integration' | { replyToRun: string } | { limit: 1 }) => {
    const query = typeof view === 'object' ? new URLSearchParams('limit' in view ? { limit: String(view.limit) } : { reply_to_run: view.replyToRun })
      : new URLSearchParams(view ? { view } : {})
    return get<Message[]>(`/sessions/${encodeURIComponent(id)}/messages${query.size ? `?${query}` : ''}`, options)
  },
  addMessage: async (id: string, data: { content: string }, key: string = crypto.randomUUID(), options: RequestOptions = {}) => {
    const receipt = await commandReceipt('session.message.add', { ...data, session_id: id }, key, options)
    const messages = await get<Message[]>(`/sessions/${encodeURIComponent(receipt.session_id)}/messages`, { spaceId: receipt.space_id })
    const message = messages.find(item => item.id === receipt.message_id)
    if (!message) throw new Error('Message no longer available')
    return message
  },
  reflect:    async (id: string, key: string = crypto.randomUUID(), options: RequestOptions = {}): Promise<ReflectResult> => {
    const receipt = await commandReceipt('session.reflect', { session_id: id }, key, options)
    return { session_id: receipt.session_id, proposals_created: receipt.proposals_created }
  },
  executionContext: (id: string, options: RequestOptions = {}) => get<ConversationExecutionPreflightResponse>(`/sessions/${encodeURIComponent(id)}/execution-context`, options),
  // A read-only query: no key, nothing written.
  preflightExecution: async (id: string, body: ConversationExecutionPreflightRequest, options: RequestOptions = {}): Promise<ConversationExecutionPreflightResponse> => {
    const result = await queryOperation('conversation.execution.preflight', { ...body, session_id: id }, options)
    if (!('status' in result) || result.status !== 'succeeded') throw new Error('Preview did not complete')
    return result.data
  },
  initializeExecution: async (id: string, body: ConversationExecutionInitializeRequest, options: RequestOptions = {}): Promise<ConversationExecutionSummary> => {
    const receipt = await commandReceipt('conversation.execution.initialize', { ...body, session_id: id }, options.idempotencyKey ?? crypto.randomUUID(), options)
    return (await sessionsApi.executionContext(receipt.session_id, { ...options, spaceId: receipt.space_id })).summary
  },
  mutateExecutionAttachments: async (id: string, body: ConversationAttachmentMutation, options: RequestOptions = {}): Promise<ConversationAttachmentMutationResponse> => {
    const receipt = await commandReceipt('conversation.execution.attachment.mutate', { ...body, session_id: id }, options.idempotencyKey ?? crypto.randomUUID(), options)
    const context = await sessionsApi.executionContext(receipt.session_id, { ...options, spaceId: receipt.space_id })
    const attachment = context.summary.attachments.find(item => item.id === receipt.attachment_id)
    if (!attachment) throw new Error('Folder attachment no longer available')
    return { attachment, effective_after_run_id: receipt.effective_after_run_id }
  },
  remove:     async (id: string, key: string = crypto.randomUUID()) => { await commandReceipt('session.delete', { session_id: id }, key) },
}
