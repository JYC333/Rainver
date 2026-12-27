import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { readerFilesApi } from '../../api/client'
import { sessionEpoch } from '../../lib/sessionResidue'
import { isReaderAccessError } from '../reader/useReaderAnnotations'
import { POSITION_DWELL_MS, POSITION_IDLE_MS, type PositionSync, type RestoreState } from '../reader/useReaderPosition'
import type { PdfPlace, PdfSurface } from './pdfSurface'

interface Report { place: PdfPlace; at: string }
/** `asked` is the page of the last jump. `from` is where the pages stood when the person began to move them, null when nobody could tell, undefined while they have not. */
interface Way { surface: PdfSurface; version: string | null; spaceId: string | null; asked: number | null; from: PdfPlace | null | undefined; went: boolean; place: PdfPlace | null }
interface Saved { version: string; spaceId: string | null; place: PdfPlace | null; /** The page of an earlier version that they read to, without a place in this one. */ earlier: number | null; failed?: boolean }

const samePlace = (one: PdfPlace, other: PdfPlace) => one.page_index === other.page_index && one.x === other.x && one.y === other.y
const reportOf = (place: PdfPlace): Report => ({ place, at: new Date().toISOString() })
type Jump = Parameters<PdfSurface['goTo']>[0]
const MOVES = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const

/**
 * The person's own place in one version of a PDF, by the rules of every reading position (useReaderPosition): brought
 * back when the document opens, saved while they read and when they leave, and never before it is decided where they
 * start. A place that an address named goes first and is saved once they have got there, stayed and read. A version that
 * is refused is not written to again.
 *
 * A saved place is never replaced by one that the person did not reach. They reached what pdf.js reported after they
 * moved the pages, or what it reported on the page that a jump asked for. `told` alone decides that, for each report, and
 * nothing else is saved or remembered. These are all the ways in which the pages come to stand somewhere:
 *
 *  | What happens                                  | May be saved                                                        |
 *  | --------------------------------------------- | ------------------------------------------------------------------- |
 *  | it opens without a link                       | nothing, until the person moves the pages                           |
 *  | it opens at a linked page or annotation       | the report of that page; of another one, as before it settles, not  |
 *  | the saved place is brought back               | nothing: it is saved already, and the reports of it are not theirs  |
 *  | a jump arrives (link, panel, "back")          | the report of the page it asked for                                 |
 *  | a jump does not (hidden, interrupted, failed) | nothing, until that page is reported after all                      |
 *  | the person moves the pages                    | every report that is another place than where they began            |
 *  | another version, or another Space             | nothing of before: both start again, as when it opens               |
 *  | an upload turns out to be this version        | what the person reached while it was on its way                     |
 *  | the document closes or the page is left       | what was reached last; no report, nothing                           |
 *
 * After a link the first save waits until they have stayed there. What is saved belongs to one version in one Space.
 */
export function usePdfPosition({ version, spaceId, surface, area, linked, onRefused }: {
  version: string | null
  spaceId: string | null
  surface: PdfSurface | null
  /** What the person moves the pages with is in here. */
  area: RefObject<HTMLElement | null>
  /** What the address names: the index of a page, which the viewer opens at, or an annotation, which `visit` goes to; undefined until that is known. */
  linked: number | 'annotation' | false | undefined
  onRefused: () => void
}) {
  const [saved, setSaved] = useState<Saved | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [restore, setRestore] = useState<RestoreState | 'earlier'>('loading')
  const [sync, setSync] = useState<PositionSync>('idle')
  const known = saved?.version === version && saved.spaceId === spaceId ? saved : null
  const refuse = useRef(onRefused)
  refuse.current = onRefused
  /** The place that the person reached last, for a document that is opened again. */
  const last = useRef<{ version: string; spaceId: string | null; place: PdfPlace } | null>(null)
  /** How the person got to where the open pages stand, and the place they reached. While the file is on its way it has no version. */
  const way = useRef<Way | null>(null)
  /** The open document for which it was decided where the person starts. In another Space or version it is no longer where it opened. */
  const started = useRef<PdfSurface | null>(null)
  const run = useRef<{ decide: (linked: number | 'annotation' | false, known: Saved | null) => void; retry: () => void; go: (place: Jump) => void; visit: (place: Jump) => void; revoke: () => void } | null>(null)

  useEffect(() => {
    if (!version) return
    const controller = new AbortController(), { signal } = controller
    setSaved(null); setRestore('loading'); setSync('idle')
    readerFilesApi.position(version, { signal, spaceId: spaceId ?? undefined }).then(({ position, earlier }) => {
      if (!signal.aborted) setSaved({ version, spaceId, place: position?.current ?? null, earlier: earlier?.page_index || null })
    }, error => {
      if (signal.aborted) return
      if (isReaderAccessError(error)) refuse.current(); else setSaved({ version, spaceId, place: null, earlier: null, failed: true })
    })
    return () => controller.abort()
  }, [version, spaceId, attempt])

  useEffect(() => {
    if (!surface) return
    const box = area.current
    const before = way.current, begun = before && before.version === null && before.surface === surface && before.spaceId === spaceId ? before.place : null
    const mine: Way = way.current = { surface, version, spaceId, asked: null, from: undefined, went: false, place: null }
    const onMove = () => { if (mine.from === undefined) mine.from = surface.place() }
    for (const name of MOVES) box?.addEventListener(name, onMove, { passive: true, capture: true })
    const still = () => { for (const name of MOVES) box?.removeEventListener(name, onMove, { capture: true }) }
    let keep = (_reached: PdfPlace) => {}
    /** What pdf.js reports. The only place that decides whether the person reached it. */
    const told = (place: PdfPlace) => {
      // Laying out the page again where a press or a key found it is no move.
      if (mine.from === null) mine.from = place
      else if (mine.from && !samePlace(place, mine.from)) mine.went = true
      if (!mine.went && place.page_index !== mine.asked) return
      mine.place = place; keep(place)
    }
    const off = surface.onPlace(told)
    if (!version) return () => { off(); still() }
    const epoch = sessionEpoch(), again = last.current?.version === version && last.current.spaceId === spaceId ? last.current.place : null
    let alive = true, phase: 'undecided' | 'visiting' | 'keeping' = 'undecided', named: number | 'annotation' | false | undefined, revoked = false, idle = 0, dwell = 0, writes = 0
    let latest: Report | null = null, failed: { report: Report; dwelled: boolean } | null = null, sent: { at: string; dwelled: boolean } | null = null

    const send = async (report: Report, dwelled: boolean, keepalive = false) => {
      const { page_index, x, y } = report.place, at = [page_index, Math.round(x), Math.round(y)].join()
      if (sent?.at === at && (sent.dwelled || !dwelled) || revoked || epoch !== sessionEpoch()) return
      sent = { at, dwelled }
      const write = ++writes
      if (alive) setSync('saving')
      try {
        const accepted = await readerFilesApi.savePosition(version, { current: report.place, dwelled, client_at: report.at }, { spaceId: spaceId ?? undefined, keepalive })
        if (alive && write === writes) { failed = null; setSync(accepted ? 'saved' : 'superseded') }
      } catch (error) {
        if (isReaderAccessError(error)) revoked = true
        if (!alive) return
        if (revoked) return refuse.current()
        if (write === writes) { sent = null; failed = { report, dwelled }; setSync('error') }
      }
    }
    /** Called whenever the pages have moved: resting saves the place, staying counts it as read. */
    const rest = () => {
      window.clearTimeout(idle); window.clearTimeout(dwell)
      idle = window.setTimeout(() => {
        if (phase === 'keeping' && latest) void send(latest, false)
        dwell = window.setTimeout(() => { phase = 'keeping'; if (latest) void send(latest = reportOf(latest.place), true) }, POSITION_DWELL_MS - POSITION_IDLE_MS)
      }, POSITION_IDLE_MS)
    }
    keep = place => {
      last.current = { version, spaceId, place }; latest = reportOf(place)
      if (phase !== 'undecided') rest()
    }
    const leave = () => { if (phase === 'keeping' && latest) void send(latest, false, true) }
    const hidden = () => { if (document.visibilityState === 'hidden') leave() }
    window.addEventListener('pagehide', leave); document.addEventListener('visibilitychange', hidden)

    /** From here on the page that is asked for counts, and no longer where the person moved to before. */
    const ask = (page: number) => { mine.asked = Math.max(0, Math.min(page, surface.pageCount - 1)); mine.went = false; mine.from = undefined }
    /** `goTo` reports where it got to before it is over, and nothing when it got nowhere. */
    const go = (place: Jump) => { ask(place.page_index); void surface.goTo(place) }
    /** To what the address names, which is saved once they have stayed there. */
    const visit = (place: Jump) => {
      if (phase === 'keeping' && latest) void send(latest, false)
      window.clearTimeout(idle); window.clearTimeout(dwell)
      phase = 'visiting'; go(place)
    }
    run.current = {
      visit, go,
      revoke: () => { revoked = true; window.clearTimeout(idle); window.clearTimeout(dwell) },
      retry: () => { if (failed) void send(failed.report, failed.dwelled) },
      decide(linked, found) {
        const other = linked !== named, page = named !== undefined
        named = linked
        // The address names another page of the open document.
        if (phase !== 'undecided') { if (other && page && typeof linked === 'number') visit({ page_index: linked }); return }
        const opened = started.current !== surface, moved = mine.from !== undefined
        if (again || begun) { phase = 'keeping'; if (again) void surface.goTo(again); else keep(begun!); setRestore('none') }
        else if (linked === 'annotation') { phase = 'visiting'; if (latest) rest(); setRestore('none') }
        else if (linked !== false) {
          const at = surface.place()
          phase = 'visiting'
          // Whoever has begun to read is not taken away.
          if (opened && moved) { if (latest) rest() }
          // The viewer opens there by itself, but only a report tells that it did.
          else if (opened && at?.page_index === linked) { ask(linked); told(at) }
          else visit({ page_index: linked })
          setRestore('none')
        }
        else if (!found || found.failed) { if (found) setRestore('error') }
        else {
          phase = 'keeping'
          const away = moved || latest !== null
          if (found.place && !away) void surface.goTo(found.place)
          else if (latest) rest()
          setRestore(!found.place ? found.earlier ? 'earlier' : 'none' : away ? 'skipped' : 'restored')
        }
        if (phase !== 'undecided') started.current = surface
      },
    }
    return () => {
      leave()
      alive = false; run.current = null
      off(); window.clearTimeout(idle); window.clearTimeout(dwell)
      still()
      window.removeEventListener('pagehide', leave); document.removeEventListener('visibilitychange', hidden)
    }
  }, [surface, version, spaceId, area])
  useEffect(() => { if (linked !== undefined) run.current?.decide(linked, known) }, [surface, version, spaceId, linked, known])

  return {
    /** The saved page, counted from 1; null until it is known. */
    page: known ? (known.place?.page_index ?? 0) + 1 : null,
    restore: version ? restore : 'unavailable' as const, sync: version ? sync : 'denied' as const,
    /** The page to offer from an earlier version, counted from 1. Its pages may lie elsewhere here, so nobody is taken there. */
    earlierPage: known?.earlier ? known.earlier + 1 : null,
    returnToOpened: useCallback(() => {
      const to = known?.place ?? (known?.earlier ? { page_index: known.earlier } : null)
      if (to) { run.current?.go(to); setRestore('restored') }
    }, [known]),
    /** Goes where the person asks to in the panel, which is a place of theirs once they are there. */
    go: useCallback((place: Jump) => run.current?.go(place), []),
    /** Goes to what the address names. */
    visit: useCallback((place: Jump) => run.current?.visit(place), []),
    /** The version is refused. Nothing more is written to it, not even on leaving. */
    revoke: useCallback(() => run.current?.revoke(), []),
    retryLoad: useCallback(() => setAttempt(value => value + 1), []),
    retrySync: useCallback(async () => run.current?.retry(), []),
  }
}
