import { useEffect, useRef } from 'react'
import { useParams } from 'react-router-dom'
import { projectsApi, ApiRequestError } from '../api/client'
import { registerInMemoryResidue, sessionEpoch } from '../lib/sessionResidue'

interface Reader {
  changed: () => void
  initial?: () => void
}
interface Entry {
  readers: Set<Reader>
  ready: boolean
  close: () => void
}
const entries = new Map<string, Entry>()
registerInMemoryResidue(() => { for (const entry of entries.values()) entry.close(); entries.clear() })

function begin(reader: Reader) {
  const initial = reader.initial
  reader.initial = undefined
  initial?.()
}

/** Listen before the initial snapshot, so a ready handshake covers the gap
 * between subscribing and the first read. Reconnects still invalidate readers. */
function open(project: string, space: string | undefined): Entry {
  let closed = false, denied = false, failures = 0
  let controller: AbortController | undefined
  let retry: ReturnType<typeof setTimeout> | undefined, flush: ReturnType<typeof setTimeout> | undefined
  const pending = new Set<Reader>()
  const entry: Entry = { readers: new Set(), ready: false, close }
  function invalidate() {
    if (closed || document.visibilityState !== 'visible') return
    for (const reader of entry.readers) {
      if (reader.initial) begin(reader)
      else pending.add(reader)
    }
    if (!flush && pending.size) flush = setTimeout(() => {
      flush = undefined
      for (const reader of pending) if (entry.readers.has(reader)) reader.changed()
      pending.clear()
    }, 150)
  }
  async function connect() {
    if (closed || denied || document.visibilityState !== 'visible') return
    controller?.abort()
    const current = new AbortController()
    controller = current
    try {
      await projectsApi.streamUpdates(project, frame => {
        if (closed || current.signal.aborted) return
        failures = 0
        entry.ready = true
        invalidate()
        if (frame.type === 'denied') { denied = true; current.abort() }
      }, { spaceId: space, signal: current.signal })
    } catch (error) {
      if (closed || current.signal.aborted) return
      if (error instanceof ApiRequestError && [401, 403, 404, 409].includes(error.status)) {
        denied = true; entry.ready = true; invalidate(); return
      }
      entry.ready = false
      for (const reader of entry.readers) begin(reader)
      const delay = Math.min(60000, 1000 * 2 ** Math.min(failures++, 6))
      retry = setTimeout(() => { retry = undefined; void connect() }, delay * (0.75 + Math.random() * 0.5))
    }
  }
  function foreground() {
    if (document.visibilityState !== 'visible') {
      controller?.abort(); clearTimeout(retry); clearTimeout(flush)
      retry = undefined; flush = undefined; entry.ready = false; pending.clear()
      return
    }
    invalidate()
    if (!controller || controller.signal.aborted) void connect()
  }
  function close() {
    closed = true; controller?.abort(); clearTimeout(retry); clearTimeout(flush)
    document.removeEventListener('visibilitychange', foreground)
    window.removeEventListener('focus', invalidate)
  }
  document.addEventListener('visibilitychange', foreground)
  window.addEventListener('focus', invalidate)
  void connect()
  return entry
}

/** `sourceSpaceId`: a surface showing another Space's Project (Agent Work) listens in that Space, not the route's. */
export function useProjectLiveRefresh(projectId: string, refresh: () => void | Promise<void>, enabled = true,
  initial?: () => void | Promise<void>, initialGeneration = 0, sourceSpaceId?: string) {
  const routeSpaceId = useParams<{ spaceId: string }>().spaceId, epoch = sessionEpoch()
  const spaceId = sourceSpaceId ?? routeSpaceId
  const latest = useRef({ refresh, initial })
  latest.current = { refresh, initial }
  const initialize = Boolean(initial)
  useEffect(() => {
    if (!enabled || !projectId) return
    let alive = true, running = false, owed = false
    const read = async (first = false) => {
      if (!alive) return
      if (running) { owed = true; return }
      running = true
      do {
        owed = false
        try { await (first ? latest.current.initial : latest.current.refresh)?.() } catch { /* The surface owns its errors. */ }
        first = false
      } while (alive && owed)
      running = false
    }
    const key = JSON.stringify([epoch, spaceId, projectId])
    let entry = entries.get(key)
    if (!entry) { entry = open(projectId, spaceId); entries.set(key, entry) }
    const reader: Reader = { changed: () => { void read() }, initial: initialize ? () => { void read(true) } : undefined }
    entry.readers.add(reader)
    // If the stream is slow or unavailable, render from REST. A late ready
    // then performs one catch-up, preserving updates during the gap.
    const fallback = initialize && !entry.ready ? setTimeout(() => begin(reader), 250) : undefined
    if (entry.ready) begin(reader)
    return () => {
      alive = false; clearTimeout(fallback); entry.readers.delete(reader)
      if (!entry.readers.size) { entry.close(); if (entries.get(key) === entry) entries.delete(key) }
    }
  }, [projectId, spaceId, epoch, enabled, initialize, initialGeneration])
}
