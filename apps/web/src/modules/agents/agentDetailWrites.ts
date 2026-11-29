import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { commandSavedReadFailed, writeBasisChanged, type BeforeReadBack } from '../../api/agents'
import { sessionEpoch } from '../../lib/sessionResidue'
import { errMsg } from '../../lib/utils'
import type { AgentOut, AgentRuntimeProfileOut } from '../../types/api'

/**
 * The one place the Agent detail page coordinates its writes.
 *
 * Each kind of write has a lane. A lane closes synchronously before its
 * command is sent and stays closed while it is in flight and, once it
 * committed, until a read that started after the commit confirms it. The
 * lane lives in the detail page, not in a tab, so remounting a tab neither
 * reopens it (no second command with a new idempotency key) nor forgets it.
 *
 * An entry is one visit to one Agent's detail. A → B → A is three entries:
 * whatever an earlier entry started (its callbacks, toasts, lane changes and
 * read backs) never lands in a later one, even for the same Agent. An entry
 * also ends when the page unmounts (leaving for another route) and when a
 * read proves access was withdrawn (`deny`). A command whose receipt arrives
 * after its entry ended sends no read back (the `beforeRead` its write is
 * handed answers `false`), so leaving the page stops the GET, not only its
 * toast.
 */
export type WriteLane = 'definition' | 'profile' | 'preferences' | 'status' | 'context'

/** What the committed command produced; a confirming read must show it. */
export type WriteTarget = {
  /** The definition version the command produced, when its own read back named it. */
  versionId?: string | null
  /** The current version the command was built on (any other current version is a later one). */
  previousVersionId?: string | null
  profileId?: string | null
  /** The model a quick switch wrote, shown while it is not read back. */
  model?: string | null
  /** A moved basis not read again: any later read that shows the lane confirms it. */
  stale?: boolean
}

export type LaneState = {
  /**
   * `writing`: sent and not settled yet. `unread`: committed, its read back
   * failed. `stale`: refused because the basis moved (nothing written) and the
   * reread failed, so the page still shows the old basis.
   */
  phase: 'writing' | 'unread' | 'stale'
  target: WriteTarget
  /** The clock at commit; `null` while the command has not answered. */
  committedAt: number | null
  id: number
}

/** `blocked`: the lane was closed, nothing sent. `left`: the entry ended; nothing reported. */
export type WriteOutcome = 'failed' | 'saved' | 'unread' | 'blocked' | 'left'

export type Entry = { session: number }

export type WriteRun<T> = {
  /** Sends the command; pass `beforeRead` to its API call, which asks it before the read back. */
  write: (beforeRead: BeforeReadBack) => Promise<T>
  /**
   * `conflict` is shown when the basis moved and the reread succeeded;
   * `conflictUnread` when it moved and the reread failed. Any other refusal
   * shows the server's own message.
   */
  messages: ConflictMessages & { saved?: string; unread?: string }
  /** What the write is for, known before it is sent (shown while it is in flight). */
  intent?: WriteTarget
  /** What the commit produced; `error` is the committed-but-unread error when its own read failed. */
  target?: (result: T | undefined, error: unknown) => WriteTarget
  /**
   * Reads after the commit. Resolves `true` when it confirmed the write by
   * itself; a read that confirms through `observe` meanwhile counts too.
   * `readAt` is the clock at which the command's own read back started (its
   * place among the entry's reads, for `publish`).
   */
  settle: (result: T | undefined, entry: Entry, readAt: number) => Promise<boolean | void>
  /** The basis moved (nothing written): read again; resolves `true` when that read showed it. */
  onConflict?: () => Promise<boolean>
}

/** What a write says when its `expected` basis moved. */
export type ConflictMessages = { conflict?: string; conflictUnread?: string }

/** A definition write (identity, guide, Tools, Schedule, restore) on the detail's definition lane. */
export type SaveDefinition = (write: (beforeRead: BeforeReadBack) => Promise<AgentOut | void>, messages: ConflictMessages & { saved: string; unread: string }) => Promise<WriteOutcome>
/** A Profile write (quick switch, Profile save or create) on the detail's Profile lane; `intent` names its Profile and model. */
export type SaveProfile = (
  write: (beforeRead: BeforeReadBack) => Promise<AgentRuntimeProfileOut | void>,
  messages: ConflictMessages & { saved: string; unread: string },
  intent: WriteTarget,
) => Promise<WriteOutcome>

type Lanes = Partial<Record<WriteLane, LaneState>>
/** The value a lane's last confirmed write or read produced, and the clock it landed at. */
type Confirmed = { value: unknown; at: number }
type Values = Partial<Record<WriteLane, Confirmed>>
type EntryState = { entry: Entry; lanes: Lanes; values: Values }

/** A refusal that says this viewer may no longer read the Agent (or never could). */
export function accessDenied(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status
  return status === 403 || status === 404
}

export type AgentDetailWrites = ReturnType<typeof useAgentDetailWrites>

export function useAgentDetailWrites(entryKey: string | null | undefined, onDenied?: (error: unknown) => void) {
  const current = useRef<{ key: unknown; entry: Entry }>({ key: entryKey, entry: { session: sessionEpoch() } })
  // A new key is a new entry within this same render, before any effect runs.
  if (current.current.key !== entryKey) current.current = { key: entryKey, entry: { session: sessionEpoch() } }
  const entry = current.current.entry
  // Unmounting (leaving the detail for another route) ends the entry too:
  // nothing still in flight reports, reads back or relocks after it.
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const denied = useRef(onDenied)
  denied.current = onDenied
  const clock = useRef(0)
  const stateRef = useRef<EntryState>({ entry, lanes: {}, values: {} })
  const [state, setState] = useState<EntryState>(stateRef.current)
  // Lanes and values belong to their entry: a new entry starts with every lane open.
  const shown = state.entry === entry ? state : { entry, lanes: {}, values: {} }
  const lanes = shown.lanes
  const values = shown.values

  const isCurrent = useCallback((candidate: Entry) => mounted.current && candidate.session === sessionEpoch() && current.current.entry === candidate, [])
  const currentEntry = useCallback(() => current.current.entry, [])
  const tick = useCallback(() => ++clock.current, [])
  const stateOf = useCallback((candidate: Entry): EntryState =>
    stateRef.current.entry === candidate ? stateRef.current : { entry: candidate, lanes: {}, values: {} }, [])
  const lanesOf = useCallback((candidate: Entry): Lanes => stateOf(candidate).lanes, [stateOf])
  const commit = useCallback((next: EntryState) => {
    stateRef.current = next
    setState(next)
  }, [])
  const put = useCallback((candidate: Entry, lane: WriteLane, value: LaneState | null) => {
    if (!isCurrent(candidate)) return
    const previous = stateOf(candidate)
    const next = { ...previous.lanes }
    if (value) next[lane] = value
    else delete next[lane]
    commit({ ...previous, lanes: next })
  }, [commit, isCurrent, stateOf])

  /**
   * The value a lane's write (or a read) confirmed, shared by every tab of the
   * entry: a tab remounted while a save was in flight shows what it saved,
   * not what it read before the save committed.
   */
  const publish = useCallback((candidate: Entry, lane: WriteLane, value: unknown, at: number) => {
    if (!isCurrent(candidate)) return
    const previous = stateOf(candidate)
    if ((previous.values[lane]?.at ?? 0) > at) return
    commit({ ...previous, values: { ...previous.values, [lane]: { value, at } } })
  }, [commit, isCurrent, stateOf])

  /**
   * Whether a read of `lane` that started after `at` (from `tick`) has
   * already landed for `candidate`, as of now: only a read of this still
   * current entry counts. A save whose own read back failed after such a
   * read showed the committed value is confirmed by it.
   */
  const confirmedSince = useCallback((candidate: Entry, lane: WriteLane, at: number): boolean =>
    isCurrent(candidate) && (stateOf(candidate).values[lane]?.at ?? 0) > at, [isCurrent, stateOf])

  /** The lane as it is now (not as of the last render), for a caller that has just awaited. */
  const held = useCallback((lane: WriteLane): LaneState | null => lanesOf(current.current.entry)[lane] ?? null, [lanesOf])

  /** Ends the entry at once: every lane, value, callback and toast of it is dropped. */
  const end = useCallback(() => {
    current.current = { key: current.current.key, entry: { session: sessionEpoch() } }
    commit({ entry: current.current.entry, lanes: {}, values: {} })
  }, [commit])

  /**
   * A read for `candidate` was refused (403/404): access was withdrawn. The
   * page that owns this coordinator drops what it read and ends the entry;
   * a refusal for an entry that already ended changes nothing.
   */
  const deny = useCallback((candidate: Entry, error: unknown) => {
    if (!isCurrent(candidate)) return
    end()
    denied.current?.(error)
  }, [end, isCurrent])

  /**
   * A read that started at `startedAt` (from `tick`) landed for `candidate`.
   * It confirms a committed write in `lane` only if it started after the
   * commit and shows the write's target.
   */
  const observe = useCallback((candidate: Entry, lane: WriteLane, startedAt: number, confirms: (target: WriteTarget) => boolean) => {
    const lock = lanesOf(candidate)[lane]
    if (lock && lock.committedAt !== null && startedAt > lock.committedAt && confirms(lock.target)) put(candidate, lane, null)
  }, [lanesOf, put])

  const run = useCallback(async <T,>(lane: WriteLane, spec: WriteRun<T>): Promise<WriteOutcome> => {
    const own = current.current.entry
    if (!isCurrent(own)) return "left"
    if (lanesOf(own)[lane]) return 'blocked'
    const id = tick()
    put(own, lane, { phase: 'writing', target: spec.intent ?? {}, committedAt: null, id })
    const release = () => { if (lanesOf(own)[lane]?.id === id) put(own, lane, null) }
    let result: T | undefined
    let committedError: unknown = null
    // The receipt arrived: an ended entry sends no read back; otherwise the
    // read back takes its place in the entry's read order now, as it starts.
    let readAt: number | null = null
    const beforeRead = () => {
      if (!isCurrent(own)) return false
      readAt = tick()
      return true
    }
    try {
      result = await spec.write(beforeRead)
    } catch (err) {
      if (!commandSavedReadFailed(err)) {
        if (!isCurrent(own)) return 'left'
        // Only a moved basis is "changed elsewhere"; another 409 is a rule
        // whose own message says what to do (e.g. choose another default first).
        if (!writeBasisChanged(err) || !spec.messages.conflict) {
          release()
          toast.error(errMsg(err))
          return 'failed'
        }
        // The lane stays closed while the reread is in flight: the page still
        // shows the old basis, and a write on it would only be refused again.
        // "Reloaded" is said only once a reread has actually shown the saved values.
        const reread = spec.onConflict ? await spec.onConflict().catch(() => false) : false
        if (!isCurrent(own)) return 'left'
        if (reread) release()
        // Still showing the old basis: the same lock turns stale in one step (it
        // never opens in between) and stays closed until a read that starts now shows the lane.
        else if (lanesOf(own)[lane]?.id === id) put(own, lane, { phase: 'stale', target: { stale: true }, committedAt: tick(), id })
        toast.error(reread ? spec.messages.conflict : spec.messages.conflictUnread ?? errMsg(err))
        return 'failed'
      }
      // Committed; only its own read back failed. The reads below decide,
      // unless that read was refused: then access was withdrawn.
      if (accessDenied(err)) {
        deny(own, err)
        return 'left'
      }
      committedError = err
    }
    if (!isCurrent(own)) return 'left'
    // A read that started after the receipt arrived can confirm the commit.
    const committedAt = readAt ?? tick()
    put(own, lane, { phase: 'writing', target: { ...spec.intent, ...spec.target?.(result, committedError) }, committedAt, id })
    const confirmed = await spec.settle(result, own, committedAt).then(value => value === true, () => false)
    if (!isCurrent(own)) return 'left'
    const lock = lanesOf(own)[lane]
    if (confirmed || !lock || lock.id !== id) {
      release()
      if (spec.messages.saved) toast.success(spec.messages.saved)
      return 'saved'
    }
    // Reported once as saved but not read back; the lane stays closed until a read confirms it.
    put(own, lane, { ...lock, phase: 'unread' })
    if (spec.messages.unread) toast.warning(spec.messages.unread)
    return 'unread'
  }, [deny, isCurrent, lanesOf, put, tick])

  return useMemo(() => ({
    entry,
    lanes,
    lane: (lane: WriteLane): LaneState | null => lanes[lane] ?? null,
    /** The lane's confirmed value as of this render, with the clock it landed at. */
    confirmed: (lane: WriteLane): Confirmed | null => values[lane] ?? null,
    currentEntry,
    isCurrent,
    held,
    confirmedSince,
    tick,
    observe,
    publish,
    run,
    end,
    deny,
  }), [entry, lanes, values, currentEntry, isCurrent, held, confirmedSince, tick, observe, publish, run, end, deny])
}

export const AgentDetailWritesContext = createContext<AgentDetailWrites | null>(null)

/**
 * The detail page's coordinator, or (rendered alone) one of the caller's own
 * keyed by `entryKey`, whose refusals call `onDenied` (inside the page, the
 * page's own handler drops what it read).
 */
export function useDetailWrites(entryKey: string | null | undefined, onDenied?: (error: unknown) => void): AgentDetailWrites {
  const local = useAgentDetailWrites(entryKey, onDenied)
  return useContext(AgentDetailWritesContext) ?? local
}
