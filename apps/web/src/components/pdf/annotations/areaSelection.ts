import type { Frame, PageView } from './geometry'
import type { PdfRect } from '../pdfSurface'

/** Two opposite corners on a page as it is shown, in points from its top left corner. */
type Box = [x1: number, y1: number, x2: number, y2: number]
interface Shown { page: { div: HTMLElement }; view: PageView; frame: Frame }
/** Why nothing was marked: two corners or a box too close together, a page that is not drawn yet, or a box whose page is far away by now. */
export type AreaTrouble = 'too_small' | 'not_ready' | 'left_behind'
export interface SelectedArea { pageIndex: number; rect: PdfRect }

/** The shortest side of an area, in points, and the shortest way that counts as drawing one, in CSS pixels. */
const LEAST = 10, DRAWN = 8
/** How long after a press its click can still come, in milliseconds. */
const AFTER = 300
/** How far an arrow key moves or resizes the box, in points. */
const STEP = 5

const ordered = ([ax, ay, bx, by]: Box): Box => [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)]
const largeEnough = ([x1, y1, x2, y2]: Box) => x2 - x1 >= LEAST && y2 - y1 >= LEAST
const between = (least: number, value: number, most: number) => Math.max(least, Math.min(value, most))

/** The box in the middle of the part of a page that is in view. */
export function middleBox({ width, height }: Pick<PageView, 'width' | 'height'>, frame: Frame, window: Frame): Box {
  const along = (start: number, size: number, from: number, room: number, whole: number, share: number): [number, number] => {
    // Not laid out yet, so nothing tells which part of it is in view.
    if (!(size > 0)) { from = start; room = size = 1 }
    const first = between(0, (from - start) * whole / size, whole), last = between(0, (from + room - start) * whole / size, whole)
    const half = Math.max(LEAST, (last - first) * share) / 2, middle = between(half, (first + last) / 2, whole - half)
    return [middle - half, middle + half]
  }
  const [x1, x2] = along(frame.left, frame.width, window.left, window.width, width, 1 / 2), [y1, y2] = along(frame.top, frame.height, window.top, window.height, height, 1 / 3)
  return [x1, y1, x2, y2]
}

/** Moves the box, or its lower right corner, and keeps it on the page and large enough. */
export function nudged([x1, y1, x2, y2]: Box, dx: number, dy: number, resize: boolean, { width, height }: Pick<PageView, 'width' | 'height'>): Box {
  if (resize) return [x1, y1, between(x1 + LEAST, x2 + dx, width), between(y1 + LEAST, y2 + dy, height)]
  const right = between(-x1, dx, width - x2), down = between(-y1, dy, height - y2)
  return [x1 + right, y1 + down, x2 + right, y2 + down]
}

/**
 * Lets a person mark one area of a page: by drawing it, by a tap on two opposite corners, or with the keyboard. Until then no
 * press reaches the pages, so nothing is selected, no link opens and a finger does not scroll. Null when `signal` ends it first.
 */
export function selectArea({ box, signal, tell = () => {}, shown, current, onDrawn }: {
  box: HTMLElement; signal: AbortSignal
  tell?: (trouble: AreaTrouble | null) => void
  shown: (pageIndex: number) => Shown | undefined | null
  current: () => number
  /** Tells of each page that is drawn again, which can lose what lay on it. */
  onDrawn: (listener: () => void, signal: AbortSignal) => void
}): Promise<SelectedArea | null> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(null); return }
    const ended = new AbortController(), during = { signal: AbortSignal.any([signal, ended.signal]), capture: true }
    const frame = document.createElement('div')
    frame.className = 'rainver-pdf-area'
    /** What is drawn: a box, or its first corner alone. */
    let draft: { pageIndex: number; box: Box; placed?: boolean } | null = null
    let drag: { pointer: number; pageIndex: number; x: number; y: number; from: [number, number]; moved: boolean } | null = null

    const draw = (next: typeof draft) => {
      draft = next
      const at = next && shown(next.pageIndex)
      if (!next || !at) { frame.remove(); return }
      const [x1, y1, x2, y2] = ordered(next.box), { width, height } = at.view
      frame.toggleAttribute('data-corner', x1 === x2 && y1 === y2)
      Object.assign(frame.style, { left: `${x1 / width * 100}%`, top: `${y1 / height * 100}%`, width: `${(x2 - x1) / width * 100}%`, height: `${(y2 - y1) / height * 100}%` })
      // pdf.js keeps the wrapper while it draws the page for another zoom.
      const on = at.page.div.querySelector('.canvasWrapper') ?? at.page.div
      if (frame.parentNode !== on) on.append(frame)
    }
    const finish = (found: SelectedArea | null) => { ended.abort(); frame.remove(); box.removeAttribute('data-selecting-area'); resolve(found) }
    const take = ({ pageIndex, box: drawn }: NonNullable<typeof draft>) => {
      const at = shown(pageIndex), corners = ordered(drawn)
      if (!at || !largeEnough(corners)) return false
      const [ax, ay] = at.view.convertToPdfPoint(corners[0], corners[1]) as [number, number], [bx, by] = at.view.convertToPdfPoint(corners[2], corners[3]) as [number, number]
      finish({ pageIndex, rect: ordered([ax, ay, bx, by]) })
      return true
    }
    /** A point of the window on a page, kept within it. */
    const place = (pageIndex: number, { clientX, clientY }: PointerEvent): [number, number] | null => {
      const at = shown(pageIndex)
      return at && at.frame.width > 0 && at.frame.height > 0 ? [between(0, (clientX - at.frame.left) * at.view.width / at.frame.width, at.view.width), between(0, (clientY - at.frame.top) * at.view.height / at.frame.height, at.view.height)] : null
    }
    const pageOf = (event: Event) => {
      const page = event.target instanceof Element && box.contains(event.target) ? event.target.closest<HTMLElement>('.page') : null
      return page && Number(page.dataset.pageNumber) - 1
    }

    window.addEventListener('pointerdown', event => {
      const pageIndex = pageOf(event)
      if (pageIndex === null) return
      event.stopPropagation()
      if (drag || !event.isPrimary || event.button !== 0) return
      // The press itself is kept from the page, and with it the keyboard, which may be on a button by now.
      box.focus({ preventScroll: true })
      const from = place(pageIndex, event)
      if (from) drag = { pointer: event.pointerId, pageIndex, x: event.clientX, y: event.clientY, from, moved: false }; else tell('not_ready')
    }, during)
    window.addEventListener('pointermove', event => {
      if (event.pointerId !== drag?.pointer) return
      // The button was released where no event told so.
      if (event.pointerType === 'mouse' && !(event.buttons & 1)) { drag = null; draw(null); return }
      drag.moved ||= Math.hypot(event.clientX - drag.x, event.clientY - drag.y) >= DRAWN
      const to = drag.moved && place(drag.pageIndex, event)
      if (to) draw({ pageIndex: drag.pageIndex, box: [...drag.from, ...to] })
    }, during)
    window.addEventListener('pointerup', event => {
      if (event.pointerId !== drag?.pointer) return
      const { pageIndex, moved, from } = drag, to = place(pageIndex, event)
      drag = null
      // The click of this press comes after it, when the area may be done.
      swallow(AbortSignal.timeout(AFTER))
      if (moved) { if (!to || !take({ pageIndex, box: [...from, ...to] })) { draw(null); tell(to ? 'too_small' : 'not_ready') } return }
      const corner = draft && !draft.placed && draft.pageIndex === pageIndex ? draft.box : null
      // Too close to the first corner for an area, it is the first corner itself: the dot moves there.
      if (corner && take({ pageIndex, box: [corner[0], corner[1], ...from] })) return
      draw({ pageIndex, box: [...from, ...from] })
      tell(corner ? 'too_small' : null)
    }, during)
    window.addEventListener('pointercancel', event => { if (event.pointerId === drag?.pointer) { drag = null; draw(null) } }, during)
    const swallow = (signal: AbortSignal) => {
      for (const name of ['mousedown', 'click', 'contextmenu'] as const) window.addEventListener(name, event => { if (pageOf(event) !== null) { event.preventDefault(); event.stopPropagation() } }, { signal, capture: true })
    }
    swallow(during.signal)

    window.addEventListener('keydown', event => {
      // With the keyboard nowhere, as when a button that had it is gone, it is the pages' too. On another control it is that one's.
      if (!(event.target instanceof Node) || !(box.contains(event.target) || event.target === document.body) || event.ctrlKey || event.metaKey || event.altKey || drag) return
      const [dx, dy] = { ArrowLeft: [-STEP, 0], ArrowRight: [STEP, 0], ArrowUp: [0, -STEP], ArrowDown: [0, STEP] }[event.key] ?? []
      if (event.key === 'Enter') {
        event.preventDefault(); event.stopPropagation()
        if (event.repeat) return
        // The box went away with a page that is far away by now, so a new one comes where the person is.
        if (draft?.placed && frame.isConnected) { if (!take(draft)) tell('not_ready'); return }
        const pageIndex = current(), at = shown(pageIndex)
        if (at) draw({ pageIndex, box: middleBox(at.view, at.frame, box.getBoundingClientRect()), placed: true })
        tell(at ? null : 'not_ready')
      } else if (dx !== undefined && dy !== undefined && draft?.placed) {
        const at = shown(draft.pageIndex)
        // The arrows scroll again, and Enter places a new box where the person is.
        if (!at) { draw(null); tell('left_behind'); return }
        event.preventDefault(); event.stopPropagation()
        draw({ ...draft, box: nudged(draft.box, dx, dy, event.shiftKey, at.view) })
        frame.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
    }, during)
    onDrawn(() => { if (draft && !frame.isConnected) draw(draft) }, during.signal)
    signal.addEventListener('abort', () => finish(null), { once: true, signal: ended.signal })
    box.setAttribute('data-selecting-area', '')
    // The keys go to the pages from here on.
    box.focus({ preventScroll: true })
  })
}
