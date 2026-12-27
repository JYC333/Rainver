import { useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { _spaceId } from '../api/transport'
import { watchProject } from '../lib/projectUpdates'
import { registerInMemoryResidue, sessionEpoch } from '../lib/sessionResidue'

/**
 * What an initial read begins under. A change brings a new one immediately, before coalescing refreshes, so a second
 * reader can reject an obsolete read. `heard` turns true with the first handshake, which tells of no change: a read
 * begun before it is good to show, but may have missed one.
 */
export interface ReadVersion { heard: boolean }

interface Reader {
  /** The Room conversation whose own changes it also reads for. */
  conversation?: string
  /** Whether it also reads now and then while nothing is heard. */
  paced: () => boolean
  changed: (project: boolean) => void
  initial?: () => void
  heard?: (live: boolean) => void
}
interface Entry {
  version: ReadVersion
  readers: Set<Reader>
  /** Until then an initial read waits for the handshake; not at all once none is under way. */
  patience: number
  ready: boolean
  live: boolean
  close: () => void
}
const entries = new Map<string, Entry>()
registerInMemoryResidue(() => { for (const entry of entries.values()) entry.close(); entries.clear() })

/** If the stream is slow or unavailable, render from REST. A late ready then performs one catch-up, preserving updates during the gap. */
const HANDSHAKE_MS = 250
/** Changes that arrive together are read once. */
const FLUSH_MS = 150
/** Back in front of the person: one read once the changes are heard again, or without them after this long. */
const RETURN_MS = 1000

function begin(reader: Reader) {
  const initial = reader.initial
  reader.initial = undefined
  initial?.()
}

/** Listen before the initial snapshot, so a ready handshake covers the gap
 * between subscribing and the first read. Reconnects still invalidate readers. */
function open(space: string, project: string): Entry {
  let closed = false
  let flush: ReturnType<typeof setTimeout> | undefined, flushAt = Infinity
  /** Whether the Project itself changed, for each reader that reads again. */
  const pending = new Map<Reader, boolean>()
  const entry: Entry = { version: { heard: false }, readers: new Set(), patience: Date.now() + HANDSHAKE_MS, ready: false, live: false, close }
  function settle() { clearTimeout(flush); flush = undefined; flushAt = Infinity }
  function invalidate(within = FLUSH_MS, whole = true, conversations: readonly string[] = []) {
    entry.version = { heard: entry.live }
    readAgain(within, whole, conversations)
  }
  function readAgain(within = FLUSH_MS, whole = true, conversations: readonly string[] = [], unheard = false) {
    if (closed || document.visibilityState !== 'visible') return
    for (const reader of entry.readers) {
      if (unheard && !reader.paced()) continue
      if (reader.initial) begin(reader)
      else if (whole || reader.conversation && conversations.includes(reader.conversation)) pending.set(reader, whole || pending.get(reader) === true)
    }
    if (!pending.size || flushAt <= Date.now() + within) return
    settle()
    flushAt = Date.now() + within
    flush = setTimeout(() => {
      settle()
      const due = [...pending]
      pending.clear()
      for (const [reader, projectChanged] of due) if (entry.readers.has(reader)) reader.changed(projectChanged)
    }, within)
  }
  function hear(live: boolean) {
    entry.live = live
    for (const reader of entry.readers) reader.heard?.(live)
  }
  const stop = watchProject(space, project, {
    live: () => {
      entry.ready = true; hear(true)
      if (entry.version.heard) { invalidate(); return }
      entry.version.heard = true
      readAgain()
    },
    changed: (whole, conversations) => invalidate(FLUSH_MS, whole, conversations),
    lost: () => { entry.ready = false; entry.patience = 0; hear(false); for (const reader of entry.readers) begin(reader) },
    unheard: () => { entry.version = { heard: false }; readAgain(FLUSH_MS, true, [], true) },
    denied: () => { entry.ready = true; hear(false); invalidate() },
  })
  function returned() {
    if (document.visibilityState !== 'visible') { settle(); pending.clear() }
    else invalidate(entry.live ? FLUSH_MS : RETURN_MS)
  }
  function close() {
    closed = true; stop(); settle()
    document.removeEventListener('visibilitychange', returned)
    window.removeEventListener('focus', returned)
  }
  document.addEventListener('visibilitychange', returned)
  window.addEventListener('focus', returned)
  return entry
}

/** `heard`: reads for changes it hears, not on the clock. For a surface that shows a refusal, which would only be refused again and again. */
type Enabled = boolean | 'heard'
type Reading = {
  projectId: string
  sourceSpaceId?: string
  conversationId?: string | null
  refresh: (project: boolean) => void | Promise<void>
  enabled: Enabled
  initial?: (version: ReadVersion) => void | Promise<void>
  initialGeneration: unknown
  heard?: (live: boolean) => void
}
function useProjectReader({ projectId, sourceSpaceId, conversationId, refresh, enabled, initial, initialGeneration, heard }: Reading): void {
  const routeSpaceId = useParams<{ spaceId: string }>().spaceId, epoch = sessionEpoch()
  const spaceId = sourceSpaceId ?? routeSpaceId ?? _spaceId
  const latest = useRef({ refresh, initial, paced: true })
  latest.current = { refresh, initial, paced: enabled !== 'heard' }
  const initialize = Boolean(initial), reads = Boolean(enabled)
  useEffect(() => {
    if (!reads || !projectId) return
    const key = JSON.stringify([epoch, spaceId, projectId])
    const entry = entries.get(key) ?? open(spaceId, projectId)
    entries.set(key, entry)
    let alive = true, running = false, owed = false, projectChanged = false
    const read = async (project: boolean, first = false) => {
      if (!alive) return
      projectChanged ||= project
      if (running) { owed = true; return }
      running = true
      do {
        const whole = projectChanged
        owed = projectChanged = false
        try { await (first ? latest.current.initial?.(entry.version) : latest.current.refresh(whole)) } catch { /* The surface owns its errors. */ }
        first = false
      } while (alive && owed)
      running = false
    }
    const reader: Reader = {
      conversation: conversationId ?? undefined,
      paced: () => latest.current.paced,
      changed: project => { void read(project) },
      initial: initialize ? () => { void read(true, true) } : undefined,
      heard,
    }
    entry.readers.add(reader)
    heard?.(entry.live)
    const wait = entry.ready ? 0 : entry.patience - Date.now()
    const fallback = initialize && wait > 0 ? setTimeout(() => begin(reader), wait) : undefined
    if (wait <= 0) begin(reader)
    return () => {
      alive = false; clearTimeout(fallback); entry.readers.delete(reader); heard?.(false)
      if (!entry.readers.size) { entry.close(); if (entries.get(key) === entry) entries.delete(key) }
    }
  }, [projectId, spaceId, conversationId, epoch, reads, initialize, initialGeneration, heard])
}

/**
 * Reads again when the Project changes, and about once a minute while its
 * changes are not heard (`ProjectUpdates`). `sourceSpaceId`: a surface showing
 * another Space's Project (Agent Work) listens in that Space, not the route's.
 */
export function useProjectLiveRefresh(projectId: string, refresh: () => void | Promise<void>, enabled: Enabled = true,
  initial?: (version: ReadVersion) => void | Promise<void>, initialGeneration: unknown = 0, sourceSpaceId?: string): void {
  useProjectReader({ projectId, refresh, enabled, initial, initialGeneration, sourceSpaceId })
}

/**
 * The same for one Room conversation: `refresh(false)` when only its messages,
 * queue, discussions or title moved, `refresh(true)` when its Project did.
 * Returns whether both are heard at the moment; while they are not, the
 * surface depends on its own periodic read.
 */
export function useConversationLiveRefresh(conversationId: string | null, projectId: string, refresh: (project: boolean) => void | Promise<void>, enabled: boolean,
  initial: ((version: ReadVersion) => void | Promise<void>) | undefined, initialGeneration: unknown, sourceSpaceId?: string): boolean {
  const [live, setLive] = useState(false)
  useProjectReader({ projectId, conversationId, refresh, enabled, initial, initialGeneration, sourceSpaceId, heard: setLive })
  return live
}
