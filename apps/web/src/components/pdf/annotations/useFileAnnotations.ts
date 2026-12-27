import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { READER_FILE_ANNOTATION_PAGE, type ReaderFileAnnotation, type ReaderFileAnnotationPage } from '@rainver/protocol'
import { readerFilesApi } from '../../../api/client'
import type { ReaderAnnotationsStatus } from '../../reader/readerModel'
import { isReaderAccessError } from '../../reader/useReaderAnnotations'

/** Pages asked for first, around the one that opens. */
const BEFORE = 2, AFTER = 4

const NONE: readonly EarlierVersion[] = []

const inOrder = (a: ReaderFileAnnotation, b: ReaderFileAnnotation) =>
  a.parts[0]!.page_index - b.parts[0]!.page_index || a.order[0] - b.order[0] || a.order[1] - b.order[1] || (a.id < b.id ? -1 : 1)

export type EarlierVersion = NonNullable<ReaderFileAnnotationPage['summary']>['other_versions'][number]
interface Held {
  version: string; items: ReadonlyMap<string, ReaderFileAnnotation>; canShare: boolean; loaded: boolean; error?: unknown
  /** Whether the file has a newer version than this one. */
  outdated: boolean
  /** Those before this one that have annotations of their own, the newest first. */
  earlier: readonly EarlierVersion[]
}

/**
 * The annotations of one version that the person may read, in page order: those around the opening page first, then the
 * rest, one request at a time. A list that is read again replaces the one before; what was made or removed here meanwhile
 * stands against it. A refusal of the version is the host's to answer, which then passes no version any more.
 */
export function useFileAnnotations({ version, spaceId, opening, onRefused }: {
  version: string | null
  spaceId: string | null
  /** The page that opens, counted from 1; null until it is known. */
  opening: number | null
  onRefused: () => void
}) {
  const [held, setHeld] = useState<Held | null>(null)
  const [attempt, setAttempt] = useState(0)
  /** What was told or removed here one at a time, and when, counted over these and the loads alike. */
  const clock = useRef(0), local = useRef(new Map<string, { at: number; removed: boolean }>())
  const latest = useRef({ version, opening, onRefused })
  latest.current = { version, opening, onRefused }

  const change = useCallback((of: string, next: (held: Held) => Held) => {
    if (latest.current.version !== of) return
    setHeld(current => next(current?.version === of ? current : { version: of, items: new Map(), canShare: false, loaded: false, outdated: false, earlier: NONE }))
  }, [])
  /** Takes a list in that was asked for at `began`. With `whole` it is all there is: whatever else was held is gone, but for what came here since. */
  const merge = useCallback((of: string, found: readonly ReaderFileAnnotation[], began: number, more: Partial<Held>, whole?: ReadonlySet<string>) => change(of, before => {
    const items = new Map(before.items), since = (id: string) => { const one = local.current.get(id); return one && one.at > began ? one : undefined }
    for (const item of found) if (!since(item.id)?.removed && item.revision >= (items.get(item.id)?.revision ?? 0)) items.set(item.id, item)
    if (whole) for (const id of items.keys()) if (!whole.has(id) && !since(id)) items.delete(id)
    return { ...before, ...more, items }
  }), [change])

  const ready = version !== null && opening !== null
  useEffect(() => { local.current.clear() }, [version])
  useEffect(() => {
    if (!ready || !version) return
    const controller = new AbortController(), { signal } = controller, limit = READER_FILE_ANNOTATION_PAGE.max, options = { signal, spaceId: spaceId ?? undefined }
    void (async () => {
      change(version, before => ({ ...before, loaded: false, error: undefined }))
      const page = latest.current.opening!, began = ++clock.current
      const first = await readerFilesApi.annotations(version, { pages: { from: Math.max(1, page - BEFORE), to: page + AFTER }, limit }, options)
      if (signal.aborted) return
      const more = first.items.length < (first.summary?.total ?? 0)
      merge(version, first.items, began, {
        canShare: first.document.can_share, loaded: !more, outdated: !first.document.is_latest,
        earlier: (first.summary?.other_versions ?? []).filter(({ ordinal }) => ordinal < first.document.ordinal).sort((a, b) => b.ordinal - a.ordinal),
      }, more ? undefined : new Set(first.items.map(({ id }) => id)))
      // Read from the start again, so these alone tell what there is.
      const whole = new Set<string>()
      for (let cursor: string | null | undefined = more ? undefined : null; cursor !== null;) {
        const next = await readerFilesApi.annotations(version, { limit, cursor }, options)
        if (signal.aborted) return
        cursor = next.next_cursor
        for (const { id } of next.items) whole.add(id)
        merge(version, next.items, began, { loaded: cursor === null }, cursor === null ? whole : undefined)
      }
    })().catch(error => {
      if (signal.aborted) return
      if (isReaderAccessError(error)) latest.current.onRefused()
      else change(version, before => ({ ...before, error }))
    })
    return () => controller.abort()
  }, [version, spaceId, ready, attempt, change, merge])

  const current = held?.version === version ? held : null
  const reload = useCallback(() => setAttempt(value => value + 1), [])
  const items = useMemo(() => [...current?.items.values() ?? []].sort(inOrder), [current?.items])
  const status = useMemo<ReaderAnnotationsStatus | undefined>(() =>
    current?.error !== undefined ? { state: 'error', error: current.error, retry: reload } : version && !current?.loaded ? { state: 'loading' } : undefined, [current, version, reload])
  return {
    items, status, canShare: current?.canShare ?? false, outdated: current?.outdated ?? false, earlier: current?.earlier ?? NONE, reload,
    /** Adds or replaces one the server has just told. */
    put: useCallback((of: string, item: ReaderFileAnnotation) => {
      if (latest.current.version !== of) return
      local.current.set(item.id, { at: ++clock.current, removed: false })
      merge(of, [item], clock.current, {})
    }, [merge]),
    drop: useCallback((of: string, id: string) => {
      if (latest.current.version !== of) return
      local.current.set(id, { at: ++clock.current, removed: true })
      change(of, before => {
        const items = new Map(before.items)
        items.delete(id)
        return { ...before, items }
      })
    }, [change]),
  }
}
