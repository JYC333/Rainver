import { useCallback, useEffect, useRef, useState } from 'react'
import type { AgentAttentionReadState, AgentWorkItem, RunTurn } from '@rainver/protocol'
import { AgentAttentionReadStateSchema } from '@rainver/protocol'
import { agentAttentionApi, ApiRequestError } from '../../api/client'
import { useConversationScope } from '../conversation/ConversationScope'
import { failureKind } from './useAgentWorkList'
import { readingSubjectKey, sameReadingRevision, turnShows } from './readingSubjectKey'
import { useOptionalAttention } from './AgentAttentionProvider'

const stateKey = (state: AgentAttentionReadState) => readingSubjectKey(state.subject)
const EMPTY_SUBJECTS: AgentAttentionReadState[] = []
const subjectKey = (state: AgentAttentionReadState) => JSON.stringify(state.subject)
/** One exact reading state: a later decision about the same version, such as a manual unread, is another one. */
const readingKey = ({ subject, state_version }: AgentAttentionReadState) =>
  JSON.stringify([readingSubjectKey(subject), subject.revision, subject.kind === 'run_result' ? subject.attempt_id : null, state_version])

/**
 * What this open reads under one access, from when the work was read with it. Another access has its own: subjects and
 * versions as given to it, and no place in line behind what the last one was still waiting for. Only what the person has
 * read by then, version for version, stays read.
 */
interface Opening {
  readonly scope: ReturnType<typeof useConversationScope>
  /** The current state of each subject, as far as this open knows. */
  readonly states: Map<string, AgentAttentionReadState>
  /** What was asked to have read: once each. */
  readonly attempted: Set<string>
  /** What of it was. */
  readonly read: Set<string>
  readonly displayed: Set<string>
  queue: Promise<void>
  /** A version was not the server's any more: nothing further is confirmed. */
  conflicted: boolean
}
/** What an opening is asked for and shows; the same subjects until a page adds more. */
type Held = { readonly opening: Opening; readonly subjects: readonly AgentAttentionReadState[] }

/** Further subjects of a page, in the version first given: a background refresh may precede the transcript's own, and does not read a newer one. */
function extended(held: Held, more: readonly AgentAttentionReadState[]): Held {
  const added = more.filter(next => !held.subjects.some(old => stateKey(old) === stateKey(next)))
  return added.length ? { ...held, subjects: [...held.subjects, ...added] } : held
}

/**
 * One explicit open, one immutable display revision; never acknowledge a parent
 * wholesale. The messages of an embedded conversation are not confirmed here:
 * that surface reports its views like every other surface (`useAttentionViewing`),
 * and the server resolves what they read. This hook confirms the exact result or
 * reply a Run's Turn showed on this page, and the decisions and authorizations
 * it rendered, and remembers which messages were shown so a manual unread
 * targets them.
 *
 * All of it stands on the work as read under the present access (`shown`, from `useWorkPages`). Until then a Run or a
 * decision that is on the screen already confirms nothing; `confirm` and the reports built on it are new functions with
 * each opening, so whatever shows something reports it again, against what that access was given.
 */
export function useWorkReading(item: AgentWorkItem, shown: boolean, onConflict: () => void, onUnread: () => void, onState: (state: AgentAttentionReadState) => void, onReadError: (cause: unknown) => void, additionalSubjects: AgentAttentionReadState[] = EMPTY_SUBJECTS) {
  const scope = useConversationScope()
  const views = useOptionalAttention()?.views
  const [last, setLast] = useState<Held | null>(null)
  let held = last
  if (shown) {
    const before = last?.opening
    const read = before?.scope.actionUserId === scope.actionUserId ? before?.read : undefined
    held = extended(last && before?.scope === scope ? last : { subjects: item.read_states, opening: {
      scope, states: new Map(item.read_states.map(state => [stateKey(state), state])), attempted: new Set(read), read: new Set(read), displayed: new Set(),
      queue: Promise.resolve(), conflicted: false,
    } }, additionalSubjects)
    if (held !== last) setLast(held)
  }
  const present = shown ? held : null
  /** Of the whole open: a manual unread stands whatever access follows, and nothing is read after it is closed. */
  const paused = useRef(false)
  const pausedView = useRef<{ spaceId: string; sessionId: string } | null>(null)
  // This open's own conversation surfaces; a manual unread pauses only them.
  const [viewingGroup] = useState(() => ({}))
  /** What an opening asked to have read, less what was refused, and what went wrong; another opening starts with neither. */
  const [outcome, setOutcome] = useState<{ opening?: Opening; confirming: ReadonlySet<string>; error: string | null }>({ confirming: new Set(), error: null })
  const { confirming, error } = outcome.opening === held?.opening ? outcome : { confirming: null, error: null }
  const note = useCallback((opening: Opening, change: (confirming: ReadonlySet<string>) => ReadonlySet<string>, error?: string) => {
    setOutcome(current => {
      // An opening before the one noted last has nothing more to say.
      if (opening.scope.signal?.aborted && current.opening !== opening) return current
      const own = current.opening === opening ? current : { confirming: new Set<string>(), error: null }
      return { opening, confirming: change(own.confirming), error: error ?? own.error }
    })
  }, [])
  /** Where a manual unread is under way. */
  const [marking, setMarking] = useState<Opening | null>(null)
  useEffect(() => { paused.current = false; return () => {
    paused.current = true
    if (pausedView.current) views?.release(viewingGroup, pausedView.current.spaceId, pausedView.current.sessionId)
  } }, [views, viewingGroup])
  const write = useCallback(async (opening: Opening, state: AgentAttentionReadState, action: 'read' | 'unread') => {
    const { scope, states } = opening
    try {
      const next = await agentAttentionApi.setReadState({ identity: item.identity, space_id: item.space_id,
        subject: state.subject, state_version: state.state_version, action }, scope)
      if (scope.signal?.aborted) return false
      states.set(stateKey(next), next)
      onState(next)
      return true
    } catch (cause) {
      if (scope.signal?.aborted) return false
      if (cause instanceof ApiRequestError && cause.status === 409) {
        const current = AgentAttentionReadStateSchema.safeParse((cause.payload?.error as {metadata?:{current?:unknown}}|undefined)?.metadata?.current ?? cause.payload?.current)
        if (current.success) { states.set(stateKey(current.data), current.data); onState(current.data) }
        // Nothing is in conflict: this very version is read already, as a request that ended unanswered can have left it.
        if (action === 'read' && current.success && !current.data.unread && sameReadingRevision(current.data.subject, state.subject)) return true
        opening.conflicted = true
        note(opening, same, 'conflict')
        onConflict()
      } else {
        const kind = failureKind(cause)
        note(opening, same, kind)
        if (kind === 'denied') onReadError(cause)
      }
      return false
    }
  }, [item.identity, item.space_id, note, onConflict, onState, onReadError])
  const confirm = useCallback((predicate: (state: AgentAttentionReadState) => boolean, acknowledge = true) => {
    if (!present) return
    const { opening, subjects } = present
    const over = () => paused.current || opening.conflicted || Boolean(opening.scope.signal?.aborted)
    if (opening.scope.signal?.aborted || document.visibilityState === 'hidden') return
    for (const state of subjects.filter(predicate)) {
      const key = subjectKey(state)
      opening.displayed.add(stateKey(state))
      if (!opening.states.has(stateKey(state))) opening.states.set(stateKey(state), state)
      if (!acknowledge || over() || opening.attempted.has(key) || !state.unread) continue
      opening.attempted.add(key)
      const reading = readingKey(state)
      note(opening, current => new Set(current).add(reading))
      opening.queue = opening.queue.then(async () => {
        if (!over() && await write(opening, opening.states.get(stateKey(state)) ?? state, 'read')) opening.read.add(key)
        else note(opening, current => new Set([...current].filter(asked => asked !== reading)))
      })
    }
  }, [present, note, write])
  const messagesDisplayed = useCallback((ids: string[]) => {
    confirm(state => state.subject.kind === 'message' && ids.includes(state.subject.message_id), false)
  }, [confirm])
  /** This Run's Turn is on the screen now. */
  const turnDisplayed = useCallback((runId: string, turn: RunTurn) => { confirm(state => turnShows(runId, turn, state.subject)) }, [confirm])
  /** The decision controls of a paused Run are on the screen, with these pending authorizations. */
  const decisionDisplayed = useCallback((runId: string, authorizationIds: string[]) => {
    confirm(({ subject }) => subject.kind === 'run_decision' ? subject.run_id === runId
      : subject.kind === 'authorization' && authorizationIds.includes(subject.authorization_request_id))
  }, [confirm])
  const isConfirming = useCallback((state: AgentAttentionReadState) => Boolean(confirming?.has(readingKey(state))), [confirming])
  const markUnread = useCallback(async () => {
    if (!present) return
    const { opening } = present
    const { states } = opening
    const ended = () => Boolean(opening.scope.signal?.aborted)
    paused.current = true // Suspend immediately, before an older read response lands.
    setMarking(opening)
    const done = () => setMarking(current => current === opening ? null : current)
    // Stop new reports synchronously. An already-issued report must finish
    // before this decision, otherwise it could consume the manual unread.
    const session = item.operations.find(operation => operation.kind === 'open_session')
    if (session && views) pausedView.current = { spaceId: item.space_id, sessionId: session.session_id }
    const pendingViews = session && views ? views.pause(viewingGroup, item.space_id, session.session_id) : Promise.resolve([])
    // Attach rejection handling before waiting for the separate Run-read queue.
    const viewed = pendingViews.then(reads => ({ reads }), cause => ({ cause }))
    await opening.queue
    const reported = await viewed
    if (ended()) { done(); return }
    if ('cause' in reported) {
      const kind = failureKind(reported.cause)
      note(opening, same, kind); done()
      if (kind === 'denied') onReadError(reported.cause)
      return
    }
    for (const state of reported.reads) {
      const current = states.get(stateKey(state))
      if (current && sameReadingRevision(current.subject, state.subject) && current.state_version < state.state_version) states.set(stateKey(state), state)
    }
    const targets = [...states.values()].filter(state => opening.displayed.has(stateKey(state)))
    // Manual unread is also available for a summary-only subject; it never claims reading it.
    const results = []
    for (const state of targets.length ? targets : item.read_states.slice(0, 1)) {
      // Conversation views write outside this hook's read queue. An explicit
      // unread can use their already reauthorized version, while automatic
      // confirmation and the source revision remain frozen for this open.
      const refreshed = [...item.read_states, ...additionalSubjects].find(next => sameReadingRevision(next.subject, state.subject))
      results.push(await write(opening, refreshed && refreshed.state_version > state.state_version ? refreshed : state, 'unread'))
    }
    done()
    if (!ended() && results.length && results.every(Boolean)) onUnread()
  }, [present, item.read_states, item.operations, item.space_id, additionalSubjects, note, onUnread, onReadError, views, viewingGroup, write])
  /** `busy`: a manual unread is under way, or has to wait for the present access. */
  return { messagesDisplayed, turnDisplayed, decisionDisplayed, confirm, isConfirming, markUnread, error, busy: !present || marking === present.opening, viewingGroup }
}

const same = <Value,>(value: Value) => value
