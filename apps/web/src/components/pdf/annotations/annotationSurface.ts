import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'
import type { EventBus, PDFViewer } from 'pdfjs-dist/web/pdf_viewer.mjs'
import type { PdfAnchor } from '@rainver/protocol'
import { storablePdfText } from '@rainver/reader-document'
import type { PdfPageBox, PdfRect } from '../pdfSurface'
import { selectArea, type AreaTrouble } from './areaSelection'
import { clampRect, nearestText, toPage, toWindow } from './geometry'
import { selectByDragging } from './dragSelection'
import { pageTexts, runBox } from './pageText'
import { regionImage } from './regionImage'
import { selectedText, type RefusedSelection, type TouchedPage } from './selection'

export interface PdfMark { id: string; color: string; selected: boolean; /** Drawn as a frame, not over text. */ area?: boolean; parts: readonly { page_index: number; rects: readonly PdfRect[] }[] }

/** What a host needs of the open document to mark places in it. Nothing here knows who may annotate or how it is saved. */
export interface AnnotationSurface {
  /** The selected text once it rests, or null without any; `refused` tells why there is none for text that is selected. It outlives the drawn page. */
  onSelection(listener: (selection: PdfAnchor | null, refused?: RefusedSelection) => void): () => void
  /** A click or tap on a page that selected nothing and hit none of the file's own links. */
  onPagePress(listener: (press: { page_index: number; x: number; y: number }) => void): () => void
  /** Where these places are in the window; null while none of them is drawn and in view. */
  rectOf(parts: PdfMark['parts']): DOMRect | null
  /** All marks of the document. Those before are gone. */
  setMarks(marks: readonly PdfMark[]): void
  /** The one area that the person marks next, by drawing, tapping two corners or the keyboard; null when `signal` or a later call ends that. `tell` hears why something the person did marked nothing, and null once something does. */
  selectArea(signal: AbortSignal, tell?: (trouble: AreaTrouble | null) => void): Promise<PdfAnchor | null>
  /** The page as a whole. */
  pageAnchor(pageIndex: number): Promise<PdfAnchor>
  /** Whether a page has any text that could be selected. */
  hasText(pageIndex: number): Promise<boolean>
  /** An area of a page as a PNG, drawn anew from the file. */
  areaImage(area: { page_index: number; rect: PdfRect }, mostBytes: number, signal: AbortSignal): Promise<Blob>
}

interface DrawnPage { div: HTMLElement; pdfPage?: PDFPageProxy; viewport: { rotation: number } }
type PageMark = { mark: PdfMark; rects: readonly PdfRect[] }

/** How long a selection rests before it counts, in milliseconds. */
const SETTLED = 100
const SVG = 'http://www.w3.org/2000/svg'

export function createAnnotationSurface({ pdf, viewer, bus, box, signal, version, pageBox, pageLabel }: {
  pdf: PDFDocumentProxy; viewer: PDFViewer; bus: EventBus; box: HTMLElement; signal: AbortSignal; version: string
  pageBox: (pageIndex: number) => Promise<PdfPageBox>; pageLabel: (pageIndex: number) => string | null
}): AnnotationSurface {
  const textOf = pageTexts(pdf)
  const shown = (pageIndex: number) => {
    const page = viewer.getPageView(pageIndex) as DrawnPage | undefined
    // The size at scale 1 with the page's own turn, that of the viewer and the file's unit in it.
    return page?.pdfPage && { page, view: page.pdfPage.getViewport({ scale: 1, rotation: page.viewport.rotation }), frame: page.div.getBoundingClientRect() }
  }

  /* Marks */
  let byPage = new Map<number, PageMark[]>()
  const drawn = new Map<number, { svg: SVGSVGElement; rotation: number; marks: PageMark[] | undefined }>()
  const draw = (pageIndex: number) => {
    const page = shown(pageIndex), wrapper = page?.page.div.querySelector('.canvasWrapper'), marks = byPage.get(pageIndex), old = drawn.get(pageIndex)
    if (!page || !wrapper) { drawn.delete(pageIndex); return }
    const { rotation } = page.page.viewport
    if (old && old.svg.parentNode === wrapper && old.rotation === rotation && same(old.marks, marks)) return
    old?.svg.remove(); drawn.delete(pageIndex)
    if (!marks) return
    const svg = document.createElementNS(SVG, 'svg'), group = document.createElementNS(SVG, 'g')
    svg.setAttribute('class', 'rainver-pdf-marks'); svg.setAttribute('aria-hidden', 'true')
    svg.setAttribute('viewBox', `0 0 ${page.view.width} ${page.view.height}`); svg.setAttribute('preserveAspectRatio', 'none')
    group.setAttribute('transform', `matrix(${page.view.transform.join(' ')})`)
    for (const { mark, rects } of marks) {
      // One shape for each annotation, so that it never darkens itself.
      const path = document.createElementNS(SVG, 'path')
      path.setAttribute('d', rects.map(([x1, y1, x2, y2]) => `M${x1} ${y1}H${x2}V${y2}H${x1}Z`).join(''))
      path.dataset.annotation = mark.id; path.dataset.color = mark.color
      if (mark.selected) path.dataset.selected = ''
      if (mark.area) path.dataset.area = ''
      group.append(path)
    }
    // Inside the wrapper pdf.js keeps it while it draws the page again for another zoom.
    svg.append(group); wrapper.append(svg); drawn.set(pageIndex, { svg, rotation, marks })
  }
  bus.on('pagerendered', ({ pageNumber }: { pageNumber: number }) => draw(pageNumber - 1), { signal })

  /* Selection */
  const listeners = new Set<Parameters<AnnotationSurface['onSelection']>[0]>(), presses = new Set<Parameters<AnnotationSurface['onPagePress']>[0]>()
  let timer = 0, run = 0, held = false, changed = false, last: PdfAnchor | RefusedSelection | null = null, layers: Element[] = []
  const tell = (found: typeof last, on: Element[]) => {
    if (found === last || (found && last && JSON.stringify(found) === JSON.stringify(last))) { layers = on; return }
    last = found; layers = on
    for (const listener of listeners) if (typeof found === 'string') listener(null, found); else listener(found)
  }
  // A page that is no longer drawn takes the browser's selection with it, but not what the person chose.
  const nothing = () => { if (!last || layers.every(layer => layer.isConnected)) tell(null, []) }
  const read = async () => {
    const mine = ++run, current = () => mine === run && !signal.aborted, ranges = rangesIn(box)
    if (!ranges.length) return nothing()
    // Where a page of it went, the browser's selection now ends beside its text: what is left is not what the person chose.
    if (layers.some(layer => !layer.isConnected) && ranges.some(range => !layerOf(range.startContainer) || !layerOf(range.endContainer))) return nothing()
    const touched = [...box.querySelectorAll('.textLayer')].filter(layer => ranges.some(range => range.intersectsNode(layer)))
    if (touched.length > 4) return tell('too_long', touched)
    const texts: Pick<TouchedPage, 'pageIndex' | 'layer' | 'text' | 'box'>[] = []
    try {
      for (const layer of touched) {
        const pageIndex = Number(layer.closest<HTMLElement>('.page')?.dataset.pageNumber) - 1
        texts.push({ pageIndex, layer, text: await textOf(pageIndex), box: await pageBox(pageIndex) })
      }
    } catch { if (current()) tell('unreadable', touched); return }
    if (!current()) return
    // Meanwhile the pages may have moved, been drawn for another zoom or gone.
    const now = rangesIn(box), pages = texts.flatMap(page => { const at = page.layer.isConnected ? shown(page.pageIndex) : undefined; return at ? [{ ...page, view: at.view, frame: at.frame }] : [] })
    // Without one of its pages it would be another selection.
    if (!now.length || pages.length < texts.length) return nothing()
    const found = selectedText(now, pages)
    if (!found || typeof found === 'string') return tell(found, touched)
    tell({
      format: 'pdf_anchor', schema_version: 1, target: 'text', quote: found.quote, text_source: { engine: 'pdfjs', version, normalizer: 'pdf_page_text_v1' },
      parts: found.parts.map(part => ({ ...part, page_box: pages.find(({ pageIndex }) => pageIndex === part.page_index)!.box, page_label: storedLabel(pageLabel(part.page_index)), near_offset: null })),
    }, pages.filter(({ pageIndex }) => found.parts.some(part => part.page_index === pageIndex)).map(({ layer }) => layer))
  }
  const settle = () => { window.clearTimeout(timer); if (held) changed = true; else timer = window.setTimeout(() => { void read() }, SETTLED) }
  document.addEventListener('selectionchange', settle, { signal })
  let pressed = { x: 0, y: 0 }
  box.addEventListener('pointerdown', event => {
    pressed = { x: event.clientX, y: event.clientY }
    // While a mouse still selects, nothing rests. A finger's handles tell nothing of themselves.
    held = event.pointerType !== 'touch' && event.button === 0
    if (held) { window.clearTimeout(timer); run++; changed = true }
    if (last && !rangesIn(box).length) tell(null, [])
  }, { capture: true, signal })
  const release = () => { if (!held) return; held = false; if (changed) { changed = false; settle() } }
  window.addEventListener('pointerup', release, { signal }); window.addEventListener('pointermove', event => { if (!(event.buttons & 1)) release() }, { signal }); window.addEventListener('pointercancel', release, { signal }); window.addEventListener('blur', release, { signal })
  box.addEventListener('click', event => {
    const page = (event.target as Element).closest<HTMLElement>('.page')
    if (!page || !presses.size || (event.target as Element).closest('a, button, input, select, textarea') || rangesIn(box).length) return
    if (Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > 4) return
    const page_index = Number(page.dataset.pageNumber) - 1, at = shown(page_index)
    if (!at) return
    const [x, y] = toPage(at.view, at.frame, event.clientX, event.clientY)
    for (const listener of presses) listener({ page_index, x, y })
  }, { signal })
  selectByDragging(box, signal)
  signal.addEventListener('abort', () => { window.clearTimeout(timer); listeners.clear(); presses.clear(); for (const { svg } of drawn.values()) svg.remove(); drawn.clear(); byPage.clear() }, { once: true })

  /* Whole pages and areas */
  const pageAnchor = async (page_index: number): Promise<PdfAnchor> => ({
    format: 'pdf_anchor', schema_version: 1, target: 'page', quote: null, text_source: null,
    parts: [{ page_index, page_label: storedLabel(pageLabel(page_index)), page_box: await pageBox(page_index), rects: [], text_range: null, near_offset: null }],
  })
  const areaAnchor = async (pageIndex: number, drawn: PdfRect): Promise<PdfAnchor> => {
    const whole = await pageAnchor(pageIndex), part = whole.parts[0]!, rect = clampRect(drawn, part.page_box.view as PdfRect)
    const text = await textOf(pageIndex).catch(() => null)
    const texts = text?.runs.map(run => ({ start: run.start, rect: runBox({ item: run.item, styles: text.styles }, 0, run.item.str.length, () => [0, 1]).rect })) ?? []
    return { ...whole, target: 'area', parts: [{ ...part, rects: [rect], near_offset: nearestText(rect, texts) }] }
  }
  let selecting: AbortController | null = null

  const listen = <Listener>(to: Set<Listener>, listener: Listener) => {
    if (signal.aborted) return () => {}
    to.add(listener)
    return () => { to.delete(listener) }
  }
  return {
    pageAnchor,
    hasText: async pageIndex => /\S/.test((await textOf(pageIndex)).text),
    areaImage: ({ page_index, rect }, mostBytes, until) => regionImage(pdf, page_index, rect, mostBytes, AbortSignal.any([signal, until])),
    async selectArea(until, tell) {
      selecting?.abort()
      const mine = selecting = new AbortController(), whole = AbortSignal.any([signal, until, mine.signal])
      const area = await selectArea({
        box, signal: whole, tell, shown, current: () => viewer.currentPageNumber - 1, onDrawn: (listener, during) => bus.on('pagerendered', listener, { signal: during }),
      })
      const anchor = area && await areaAnchor(area.pageIndex, area.rect)
      return whole.aborted ? null : anchor
    },
    onSelection: listener => listen(listeners, listener),
    onPagePress: listener => listen(presses, listener),
    rectOf(parts) {
      if (signal.aborted) return null
      const window = box.getBoundingClientRect()
      let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity]
      for (const { page_index, rects } of parts) {
        const at = shown(page_index)
        if (at) for (const rect of rects) {
          const seen = toWindow(at.view, at.frame, rect)
          if (seen.top >= window.bottom || seen.top + seen.height <= window.top) continue
          left = Math.min(left, seen.left); top = Math.min(top, seen.top); right = Math.max(right, seen.left + seen.width); bottom = Math.max(bottom, seen.top + seen.height)
        }
      }
      return left < right ? new DOMRect(left, top, right - left, bottom - top) : null
    },
    setMarks(marks) {
      if (signal.aborted) return
      const before = byPage
      byPage = new Map()
      for (const mark of marks) for (const { page_index, rects } of mark.parts) if (rects.length) byPage.set(page_index, [...byPage.get(page_index) ?? [], { mark, rects }])
      for (const pageIndex of new Set([...before.keys(), ...byPage.keys()])) if (viewer.getPageView(pageIndex)?.renderingState === 3) draw(pageIndex)
    },
  }
}

const same = (a: PageMark[] | undefined, b: PageMark[] | undefined) => a === b || (a?.length === b?.length && a!.every(({ mark, rects }, index) => {
  const other = b![index]!
  return rects === other.rects && mark.id === other.mark.id && mark.color === other.mark.color && mark.selected === other.mark.selected && mark.area === other.mark.area
}))
const storedLabel = (label: string | null) => label === null ? null : storablePdfText(storablePdfText(label).slice(0, 64))

const layerOf = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest('.textLayer') ?? null

/** The selected stretches, if the selection was made in the pages. */
function rangesIn(box: HTMLElement): Range[] {
  const selection = document.getSelection()
  if (!selection || selection.isCollapsed || !box.contains(selection.anchorNode) || !box.contains(selection.focusNode)) return []
  return Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index)).filter(range => !range.collapsed)
}
