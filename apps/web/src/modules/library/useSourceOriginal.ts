import { useCallback, useEffect, useState } from 'react'
import type { ReaderPdfOriginal } from '@rainver/protocol'
import { readerApi } from '../../api/client'
import { isReaderAccessError } from '../../components/reader/useReaderAnnotations'
import { sessionEpoch } from '../../lib/sessionResidue'
import { isNotFoundError } from '../../lib/utils'

const POLL_MS = 3000

/** The PDF original of a Source item, or of one named version, and whether its text or a fetch is still on its way
 * (read again until it settles). `null` data after loading: none could be read. `error` beside data: no PDF was there and
 * reading again failed, so whether there is one now is unknown. Mount it under a key that changes with
 * the account and Space. */
export function useSourceOriginal(spaceId: string | null, itemId: string, snapshotId: string | null) {
  const scope = JSON.stringify([spaceId, itemId, snapshotId])
  const [result, setResult] = useState<{ scope: string; data: ReaderPdfOriginal | null; error: unknown } | null>(null)
  const [revision, setRevision] = useState(0)
  const reload = useCallback(() => setRevision(value => value + 1), [])
  /** Asks anew, as on first load: until it answers there is no answer, neither the last one nor its failure. */
  const restart = useCallback(() => { setResult(null); setRevision(value => value + 1) }, [])
  const shown = result?.scope === scope ? result : null
  const pending = shown?.data?.text === 'pending' || shown?.data?.fetch === 'pending'
  useEffect(() => {
    if (!spaceId || !itemId) return
    const controller = new AbortController(), epoch = sessionEpoch()
    readerApi.original(itemId, snapshotId, { spaceId, signal: controller.signal }).then(data => {
      if (!controller.signal.aborted && epoch === sessionEpoch()) setResult({ scope, data, error: null })
    }, error => {
      if (controller.signal.aborted || epoch !== sessionEpoch()) return
      const refused = isReaderAccessError(error) || isNotFoundError(error)
      // A read again that merely failed keeps the last answer and its watch; a refusal does not. A PDF in hand stays
      // good, but "no PDF yet" may be over by now, so that failure is told (the first one, until a read succeeds).
      setResult(previous => previous?.scope === scope && previous.data && !refused
        ? { ...previous, error: previous.data.original ? null : previous.error ?? error } : { scope, data: null, error })
    })
    return () => controller.abort()
  }, [scope, revision]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!pending) return
    const timer = window.setTimeout(reload, POLL_MS)
    return () => window.clearTimeout(timer)
  }, [pending, result, reload])
  return { data: shown?.data ?? null, error: shown?.error ?? null, loading: !shown, reload, restart }
}

/** A saved link that names a PDF, so its original is offered before anything was fetched. */
export function namesPdf(uri: string | null | undefined): boolean {
  if (!uri) return false
  try {
    const url = new URL(uri)
    return /\.pdf$/i.test(url.pathname) || (/(?:^|\.)arxiv\.org$/i.test(url.hostname) && url.pathname.startsWith('/pdf/'))
  } catch { return false }
}
