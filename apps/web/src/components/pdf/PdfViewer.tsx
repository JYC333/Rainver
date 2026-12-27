import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode, type RefObject } from 'react'
import { ChevronLeft, ChevronRight, Download, Link2, ListTree, MoveHorizontal, Search, X, ZoomIn, ZoomOut } from 'lucide-react'
import { toast } from 'sonner'
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist'
import type { EventBus, PDFLinkService, PDFViewer as PdfjsViewer } from 'pdfjs-dist/web/pdf_viewer.mjs'
import type { FileSource } from '../../api/fileContent'
import { useAppTranslation } from '../../i18n'
import { registerInMemoryResidue, sessionEpoch } from '../../lib/sessionResidue'
import { errMsg } from '../../lib/utils'
import { SafeExternalLink } from '../SafeExternalLink'
import { copyText } from '../reader/readerClipboard'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Skeleton } from '../ui/skeleton'
import { loadPdfEngine } from './pdfEngine'
import { failureOf, openFeed, type PdfFailure, type PdfFeed } from './pdfFeed'
import { createSurface, type PdfSurface } from './pdfSurface'
import { zoomGestures } from './zoomGestures'

type OutlineItem = Awaited<ReturnType<PDFDocumentProxy['getOutline']>>[number]

export interface PdfViewerProps {
  /** Identifies the open document; another key opens another one. A file keeps its key when only its address changes. */
  documentKey: string
  label: string
  /** The file, read in parts. Another source under the same key takes over from the next part on. */
  source: FileSource
  /** The page to open at, from a page link. */
  page?: number
  /** The page to open at without one, once the host knows it: a file that opens later begins there. */
  startPage?: number
  /** Words to look for as soon as it is open, from a search that found them in the text. */
  find?: string
  /** An address that opens this same version at a page. */
  pageLink?: (page: number) => string
  /** Given only where the person may export the file. */
  onDownload?: () => void
  /** The open document for what a host builds around it, or null as soon as it is no longer open. */
  onSurface?: (surface: PdfSurface | null) => void
  /** What a host builds around it as one with it, such as a panel: a wheel that zooms does so for the pages in all of it. */
  whole?: RefObject<HTMLElement | null>
  actions?: ReactNode
}

const FIT = 'page-width'
/** A page as asked for by a link or a person: pdf.js throws on anything but a whole page within the file. */
const wholePage = (page: number, pages: number) => Number.isFinite(page) ? Math.max(1, Math.min(Math.trunc(page), pages)) : 1

/** Rainver's PDF reader: pdf.js draws the pages, this component is everything around them. A sign-out or account
 * change drops the open file with the rest of the session. */
export function PdfViewer(props: PdfViewerProps) {
  const epoch = useSyncExternalStore(registerInMemoryResidue, sessionEpoch)
  return <OpenPdf key={`${epoch}:${props.documentKey}`} {...props} />
}

function OpenPdf({ label, source, page: linkedPage, startPage, find, pageLink, onDownload, onSurface, whole, actions }: PdfViewerProps) {
  const { t } = useAppTranslation()
  const own = useRef<HTMLElement>(null), container = useRef<HTMLDivElement>(null)
  const live = useRef<{ viewer: PdfjsViewer; bus: EventBus; links: PDFLinkService; pdf: PDFDocumentProxy } | null>(null)
  const feed = useRef<PdfFeed | null>(null)
  const latest = useRef({ source, linkedPage, startPage, onSurface, outlined: false, pageLabel: (page: number) => t('pdf_viewer.page_label', { page }) })
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<'loading' | 'ready' | PdfFailure>('loading')
  const [detail, setDetail] = useState('')
  const [password, setPassword] = useState<{ wrong: boolean; submit: (value: string) => void } | null>(null)
  const [pages, setPages] = useState(0)
  const [page, setPage] = useState(1)
  const [scale, setScale] = useState({ percent: 100, fit: true })
  const [outline, setOutline] = useState<OutlineItem[]>([])
  const [outlineOpen, setOutlineOpen] = useState(false)
  const [findOpen, setFindOpen] = useState(Boolean(find))
  const [matches, setMatches] = useState({ current: 0, total: 0, searching: false })
  const [textless, setTextless] = useState(false)
  const [stalled, setStalled] = useState(false)
  latest.current = { source, linkedPage, startPage, onSurface, outlined: outline.length > 0, pageLabel: page => t('pdf_viewer.page_label', { page }) }

  useEffect(() => {
    const controller = new AbortController(), { signal } = controller
    let task: PDFDocumentLoadingTask | undefined, viewer: PdfjsViewer | undefined, observer: ResizeObserver | undefined
    let shownToHost = false
    // The host hears first that the document is gone; then what draws and reads it ends.
    const close = () => {
      if (signal.aborted) return
      if (shownToHost) latest.current.onSurface?.(null)
      controller.abort(); observer?.disconnect(); live.current = null; feed.current = null
      viewer?.setDocument(null as never); viewer?.cleanup()
      void task?.destroy()
    }
    const fail = (error: unknown) => {
      if (signal.aborted) return
      close()
      setPassword(null); setStalled(false); setOutlineOpen(false); setFindOpen(false); setPages(0); setPage(1)
      setDetail(errMsg(error)); setState(failureOf(error))
    }
    setState('loading'); setPassword(null); setOutline([]); setTextless(false); setStalled(false)
    void (async () => {
      const engine = await loadPdfEngine()
      if (signal.aborted) return
      const { pdfjs, assets } = engine
      let open = false
      const reading = await openFeed(pdfjs, () => latest.current.source, signal, {
        ended: fail, stalled: error => { if (open) setStalled(true); else fail(error) },
      })
      const box = container.current
      if (signal.aborted || !box) return
      feed.current = reading
      const { EventBus, LinkTarget, PDFFindController, PDFLinkService, PDFViewer: Viewer } = engine.viewer
      task = pdfjs.getDocument({
        // Only what is looked at is read, in the smallest parts pdf.js uses.
        range: reading.transport, disableAutoFetch: true, disableStream: true, rangeChunkSize: 65_536,
        cMapUrl: `${assets}cmaps/`, cMapPacked: true, standardFontDataUrl: `${assets}standard_fonts/`,
        wasmUrl: `${assets}wasm/`, iccUrl: `${assets}iccs/`,
        // Names the font that stands for one the file does not carry, so that a selection can be measured in it.
        fontExtraProperties: true,
      })
      task.onPassword = (submit: (value: string) => void, reason: number) => {
        if (!signal.aborted) setPassword({ wrong: reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD, submit })
      }
      const pdf = await task.promise
      if (signal.aborted) return
      setPassword(null)

      const bus = new EventBus()
      const links = new PDFLinkService({ eventBus: bus, externalLinkTarget: LinkTarget.BLANK, externalLinkRel: 'noopener noreferrer' })
      const find = new PDFFindController({ eventBus: bus, linkService: links })
      // pdf.js asks its translator only to name each page here; the app's own language answers.
      const l10n = {
        getLanguage: () => 'en-us', getDirection: () => 'ltr', get: async () => '', translateOnce: async () => {}, pause: () => {}, resume: () => {}, destroy: async () => {},
        translate: async (root: HTMLElement) => {
          for (const element of [root, ...root.querySelectorAll<HTMLElement>('[data-page-number]')]) {
            const number = Number(element.dataset.pageNumber)
            if (number) element.setAttribute('aria-label', latest.current.pageLabel(number))
          }
        },
      }
      viewer = new Viewer({
        container: box, viewer: box.firstElementChild as HTMLDivElement, eventBus: bus, linkService: links, findController: find,
        l10n: l10n as never, annotationMode: pdfjs.AnnotationMode.ENABLE, annotationEditorMode: pdfjs.AnnotationEditorType.DISABLE,
        imageResourcesPath: `${assets}images/`, abortSignal: signal,
      } as never)
      links.setViewer(viewer)
      live.current = { viewer, bus, links, pdf }

      const shown = viewer
      const matched = (event: { matchesCount?: { current: number; total: number } }) => event.matchesCount ?? { current: 0, total: 0 }
      bus.on('pagesinit', () => {
        shown.currentScaleValue = box.clientWidth > 900 ? 'auto' : FIT
        const wanted = latest.current.linkedPage ?? latest.current.startPage
        if (wanted) shown.currentPageNumber = wholePage(wanted, pdf.numPages)
        open = true
        setPage(shown.currentPageNumber); setState('ready')
        zoomGestures({ pdfjs, viewer: shown, area: (whole ?? own).current!, box, signal })
        if (!latest.current.onSurface) return
        shownToHost = true
        latest.current.onSurface(createSurface({
          pdf, viewer: shown, bus, box, signal, version: pdfjs.version, openFind: () => setFindOpen(true),
          toggleOutline: () => { if (latest.current.outlined) setOutlineOpen(current => !current) },
        }))
      })
      bus.on('pagechanging', (event: { pageNumber: number }) => setPage(event.pageNumber))
      bus.on('scalechanging', (event: { scale: number; presetValue?: string }) => setScale({ percent: Math.round(event.scale * 100), fit: event.presetValue === FIT }))
      bus.on('updatefindmatchescount', (event: object) => setMatches(current => ({ ...current, ...matched(event) })))
      bus.on('updatefindcontrolstate', (event: { state: number; matchesCount?: { current: number; total: number } }) => setMatches({ ...matched(event), searching: event.state === 3 }))
      setPages(pdf.numPages)
      links.setDocument(pdf); viewer.setDocument(pdf)
      // A preset follows its box: a rotated phone, a resized window, the outline opening.
      let width = box.clientWidth
      observer = new ResizeObserver(() => {
        if (!box.clientWidth || box.clientWidth === width) return
        width = box.clientWidth
        const preset = shown.currentScaleValue
        if (preset === FIT || preset === 'auto') shown.currentScaleValue = preset
      })
      observer.observe(box)

      void pdf.getOutline().then(items => { if (!signal.aborted) setOutline(items ?? []) }, () => {})
      void (async () => {
        for (let number = 1; number <= Math.min(pdf.numPages, 5); number++) {
          const { items } = await (await pdf.getPage(number)).getTextContent()
          if (signal.aborted || items.some(item => 'str' in item && item.str.trim())) return
        }
        if (!signal.aborted) setTextless(true)
      })().catch(() => {})
    })().catch(fail)
    return close
  }, [attempt])

  // A page link opened on the version already shown only moves.
  useEffect(() => { if (state === 'ready' && linkedPage) goTo(linkedPage) }, [linkedPage]) // eslint-disable-line react-hooks/exhaustive-deps

  const search = useCallback((query: string, again: boolean, findPrevious = false) => {
    live.current?.bus.dispatch('find', { source: null, type: again ? 'again' : '', query, caseSensitive: false, entireWord: false,
      highlightAll: true, findPrevious, matchDiacritics: false })
  }, [])
  const closeFind = useCallback(() => {
    live.current?.bus.dispatch('findbarclose', { source: null }); setFindOpen(false); setMatches({ current: 0, total: 0, searching: false }); container.current?.focus()
  }, [])
  const ready = state === 'ready'
  useEffect(() => {
    if (!ready) return
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f' && !document.querySelector('[role="dialog"]')) {
        event.preventDefault(); setFindOpen(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [ready])

  function goTo(number: number) {
    const viewer = live.current?.viewer
    if (viewer) viewer.currentPageNumber = wholePage(number, viewer.pagesCount)
  }
  const zoom = (step: 1 | -1) => { if (step > 0) live.current?.viewer.increaseScale(); else live.current?.viewer.decreaseScale() }
  async function copyLink() {
    const link = new URL(pageLink!(page), window.location.origin).href
    if (await copyText(link)) toast.success(t('pdf_viewer.link_copied', { page })); else toast.error(t('pdf_viewer.link_not_copied'))
  }
  const tool = (name: string, icon: ReactNode, onClick: () => void, options: { disabled?: boolean; pressed?: boolean } = {}) =>
    <Button variant="ghost" size="icon-sm" className={pressed} title={t(name)} aria-label={t(name)} aria-pressed={options.pressed}
      disabled={!ready || options.disabled} onClick={onClick}>{icon}</Button>

  return <section ref={own} aria-label={label} className="rainver-pdf flex h-full min-h-0 min-w-0 flex-col bg-background">
    <div role="toolbar" aria-label={t('pdf_viewer.tools')} className="reader-tools flex shrink-0 flex-wrap items-center gap-0.5 border-b border-border px-2 py-1">
      {outline.length > 0 && tool('pdf_viewer.outline', <ListTree className="size-4" />, () => setOutlineOpen(open => !open), { pressed: outlineOpen })}
      {tool('pdf_viewer.previous_page', <ChevronLeft className="size-4" />, () => goTo(page - 1), { disabled: page <= 1 })}
      <PageInput page={page} pages={pages} disabled={!ready} onGo={goTo} />
      {tool('pdf_viewer.next_page', <ChevronRight className="size-4" />, () => goTo(page + 1), { disabled: page >= pages })}
      <div className="flex items-center gap-0.5 max-md:contents">
        {tool('pdf_viewer.zoom_out', <ZoomOut className="size-4" />, () => zoom(-1))}
        <span className="min-w-11 max-sm:hidden text-center text-xs tabular-nums text-muted-foreground" aria-live="polite" aria-label={t('pdf_viewer.zoom', { percent: scale.percent })}>{scale.percent}%</span>
        {tool('pdf_viewer.zoom_in', <ZoomIn className="size-4" />, () => zoom(1))}
        {tool('pdf_viewer.fit_width', <MoveHorizontal className="size-4" />, () => { if (live.current) live.current.viewer.currentScaleValue = FIT }, { pressed: scale.fit })}
      </div>
      {tool('pdf_viewer.find', <Search className="size-4" />, () => findOpen ? closeFind() : setFindOpen(true), { pressed: findOpen })}
      <div className="flex-1" />
      {pageLink && tool('pdf_viewer.copy_link', <Link2 className="size-4" />, () => void copyLink())}
      {onDownload && <Button variant="ghost" size="icon-sm" className={pressed} title={t('pdf_viewer.download')} aria-label={t('pdf_viewer.download')} onClick={onDownload}><Download className="size-4" /></Button>}
      {actions}
    </div>
    {stalled && ready && <div role="alert" className="reading-touch flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-1.5 text-sm">
      <p className="min-w-0 flex-1">{t('pdf_viewer.stalled')}</p>
      <Button variant="outline" size="sm" onClick={() => { setStalled(false); feed.current?.loadAgain() }}>{t('pdf_viewer.load_again')}</Button>
    </div>}
    {findOpen && ready && <PdfFindBar initial={find} matches={matches} textless={textless} onSearch={search} onClose={closeFind} />}
    <div className="relative flex min-h-0 flex-1">
      {outlineOpen && ready && <nav aria-label={t('pdf_viewer.outline')} className="reading-touch absolute inset-y-0 left-0 z-10 w-72 max-w-[85%] shrink-0 overflow-y-auto border-r border-border bg-card p-2 md:static">
        <Outline items={outline} onOpen={item => {
          void live.current?.links.goToDestination(item.dest as never)
          if (container.current && container.current.offsetParent && window.matchMedia('(max-width: 767px)').matches) setOutlineOpen(false)
        }} />
      </nav>}
      <div className="relative min-w-0 flex-1 bg-muted">
        {/* pdf.js requires an absolutely positioned scroller; it stays mounted in every state so the file can attach. */}
        <div ref={container} tabIndex={0} role="region" aria-label={t('pdf_viewer.pages')} className={`absolute inset-0 touch-pan-x touch-pan-y overflow-auto ${ready ? '' : 'invisible'}`}><div className="pdfViewer" /></div>
        {password ? <PasswordForm wrong={password.wrong} onSubmit={value => { setPassword(null); password.submit(value) }} />
          : state === 'loading' ? <div role="status" className="mx-auto flex h-full max-w-2xl flex-col gap-3 p-6"><span className="text-sm text-muted-foreground">{t('pdf_viewer.loading')}</span><Skeleton className="min-h-0 w-full flex-1" /></div>
          : !ready && <div role="alert" className="reading-touch mx-auto max-w-lg space-y-2 p-6 text-sm">
            <p className="font-medium">{t(`pdf_viewer.${state}`)}</p>
            <p className="text-muted-foreground">{t(`pdf_viewer.${state}_hint`)}</p>
            {state === 'failed' && <p className="break-words text-muted-foreground">{detail}</p>}
            {(state === 'failed' || state === 'changed') && <Button variant="outline" size="sm" onClick={() => setAttempt(value => value + 1)}>{t(state === 'failed' ? 'pdf_viewer.retry' : 'pdf_viewer.password_open')}</Button>}
          </div>}
      </div>
    </div>
  </section>
}

const pressed = 'aria-pressed:bg-accent aria-pressed:text-accent-foreground'

function PageInput({ page, pages, disabled, onGo }: { page: number; pages: number; disabled: boolean; onGo: (page: number) => void }) {
  const { t } = useAppTranslation()
  const [draft, setDraft] = useState<string | null>(null)
  const go = (event?: FormEvent) => {
    event?.preventDefault()
    if (draft?.trim()) onGo(Number(draft))
    setDraft(null)
  }
  return <form className="flex items-center gap-1 text-sm tabular-nums" onSubmit={go}>
    <Input inputMode="numeric" aria-label={t('pdf_viewer.go_to_page')} className="h-7 w-12 px-1 text-center" disabled={disabled}
      value={draft ?? String(page)} onFocus={event => event.target.select()} onChange={event => setDraft(event.target.value.replace(/\D/g, ''))} onBlur={() => go()} />
    <span className="whitespace-nowrap text-muted-foreground">/ {pages || '–'}</span>
  </form>
}

function PdfFindBar({ initial = '', matches, textless, onSearch, onClose }: {
  initial?: string; matches: { current: number; total: number; searching: boolean }; textless: boolean
  onSearch: (query: string, again: boolean, previous?: boolean) => void; onClose: () => void
}) {
  const { t } = useAppTranslation()
  const [query, setQuery] = useState(initial), first = useRef({ initial, onSearch })
  useEffect(() => { if (first.current.initial) first.current.onSearch(first.current.initial, false) }, [])
  const none = Boolean(query.trim()) && !matches.searching && !matches.total
  return <div role="search" aria-label={t('pdf_viewer.find')} className="reader-find-bar shrink-0 space-y-1 border-b border-border px-2 py-1">
    <div className="flex items-center gap-1">
      <Input autoFocus maxLength={200} className="h-8 min-w-0 flex-1" aria-label={t('pdf_viewer.find')} placeholder={t('pdf_viewer.find')} value={query}
        onChange={event => { setQuery(event.target.value); onSearch(event.target.value, false) }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Enter') { event.preventDefault(); onSearch(query, true, event.shiftKey) }
          else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose() }
        }} />
      <span className="min-w-14 text-center text-xs tabular-nums text-muted-foreground" aria-live="polite">
        {!query.trim() ? '' : matches.total ? t('pdf_viewer.find_count', { current: matches.current, count: matches.total }) : none ? t('pdf_viewer.find_none') : ''}
      </span>
      <Button variant="ghost" size="icon-sm" className={pressed} disabled={!matches.total} aria-label={t('pdf_viewer.find_previous')} onClick={() => onSearch(query, true, true)}><ChevronLeft className="size-4 rotate-90" /></Button>
      <Button variant="ghost" size="icon-sm" className={pressed} disabled={!matches.total} aria-label={t('pdf_viewer.find_next')} onClick={() => onSearch(query, true)}><ChevronRight className="size-4 rotate-90" /></Button>
      <Button variant="ghost" size="icon-sm" className={pressed} aria-label={t('pdf_viewer.find_close')} onClick={onClose}><X className="size-4" /></Button>
    </div>
    {textless && <p role="status" className="px-1 pb-1 text-xs text-muted-foreground">{t('pdf_viewer.scanned')}</p>}
  </div>
}

function Outline({ items, onOpen }: { items: OutlineItem[]; onOpen: (item: OutlineItem) => void }) {
  return <ul className="space-y-0.5 [&_ul]:pl-3">{items.map((item, index) => <li key={index}>
    {item.url ? <SafeExternalLink href={item.url} className="block rounded-md px-2 py-1.5 text-sm hover:bg-muted">{item.title}</SafeExternalLink>
      : <button type="button" disabled={!item.dest} onClick={() => onOpen(item)} className="block w-full break-words rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted">{item.title}</button>}
    {item.items.length > 0 && <Outline items={item.items} onOpen={onOpen} />}
  </li>)}</ul>
}

function PasswordForm({ wrong, onSubmit }: { wrong: boolean; onSubmit: (value: string) => void }) {
  const { t } = useAppTranslation()
  const [value, setValue] = useState(''), id = useId()
  return <form className="reading-touch mx-auto max-w-sm space-y-3 p-6" onSubmit={event => { event.preventDefault(); if (value) onSubmit(value) }}>
    <label htmlFor={id} className="block text-sm font-medium">{t('pdf_viewer.password')}</label>
    <Input id={id} autoFocus type="password" autoComplete="off" value={value} onChange={event => setValue(event.target.value)} />
    {wrong && <p role="alert" className="text-sm text-destructive">{t('pdf_viewer.password_wrong')}</p>}
    <Button size="sm" disabled={!value}>{t('pdf_viewer.password_open')}</Button>
  </form>
}
