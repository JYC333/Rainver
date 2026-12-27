import { letterStops, pointIn, runElements, shownAt } from './textLayer'

/** A run of text and its box in the text layer, so that scrolling changes nothing of it. */
interface Line { element: HTMLElement; left: number; top: number; right: number; bottom: number }

const off = (from: number, to: number, at: number) => Math.max(from - at, 0, at - to)

/** Whether a run is read from left to right in the window, or from right to left. */
function upright(layer: Element, element: HTMLElement) {
  const turned = Number((layer as HTMLElement).dataset.mainRotation ?? 0) + (parseFloat(element.style.getPropertyValue('--rotate')) || 0)
  return Math.abs(turned - Math.round(turned / 360) * 360) < 1
}

function linesIn(layer: Element): Line[] {
  const origin = layer.getBoundingClientRect()
  return runElements(layer).filter(element => upright(layer, element)).map(element => {
    const { left, top, right, bottom } = element.getBoundingClientRect()
    return { element, left: left - origin.left, top: top - origin.top, right: right - origin.left, bottom: bottom - origin.top }
  }).filter(({ left, top, right, bottom }) => right > left && bottom > top)
}

/** How much nearer the column where a selection began counts, in CSS pixels, so that the middle of a gutter belongs to it. */
const HOME = 8

/** The line that a person means at a point: the nearest one, or rather the one at this height in the same column. */
function lineAt(lines: readonly Line[], x: number, y: number, home?: Line): Line | undefined {
  const nearest = (found: readonly Line[]) => {
    let best: Line | undefined, least = Infinity
    for (const line of found) {
      const far = Math.hypot(off(line.left, line.right, x), off(line.top, line.bottom, y)) - (home && line.left < home.right && line.right > home.left ? HOME : 0)
      if (far < least) [best, least] = [line, far]
    }
    return best
  }
  const near = nearest(lines)
  if (!near || !off(near.top, near.bottom, y)) return near
  return nearest(lines.filter(({ left, top, right, bottom }) => !off(top, bottom, y) && left < near.right && right > near.left)) ?? near
}

/** The place between two letters of a line that is nearest to `x`, which is in the window as `left` and `right` are. */
function placeIn(element: HTMLElement, left: number, right: number, x: number): [Node, number] {
  const stops = letterStops(element.textContent!), length = stops.at(-1)!, leftward = element.dir === 'rtl'
  if (x <= left || x >= right) return pointIn(element, x <= left === leftward ? length : 0)
  let low = 0, high = stops.length - 1
  while (low < high) {
    const middle = (low + high) >> 1, letter = shownAt(element, stops[middle]!, stops[middle + 1]!), centre = (letter.left + letter.right) / 2
    if (leftward ? centre > x : centre < x) low = middle + 1; else high = middle
  }
  return pointIn(element, stops[low]!)
}

/**
 * Follows a mouse that selects text. A browser takes the next element of the file wherever the mouse is on none, beside a line
 * or between two words: that is often another column, or leaves out the line meant. Touch, the keyboard, a second click
 * and text that is not upright stay the browser's.
 */
export function selectByDragging(box: HTMLElement, signal: AbortSignal) {
  // Some browsers name no kind for a mouse.
  let mouse = true
  box.addEventListener('pointerdown', event => { mouse = event.pointerType !== 'touch' && event.pointerType !== 'pen' }, { capture: true, signal })
  // The ring that shows where the keyboard is waits for a key.
  for (const over of ['keydown', 'blur'] as const) box.addEventListener(over, () => { delete box.dataset.pressed }, { signal })
  box.addEventListener('mousedown', event => {
    const target = event.target as HTMLElement, layer = target.closest<HTMLElement>('.textLayer'), selection = document.getSelection()
    if (!layer || !selection || !mouse || event.button !== 0 || event.detail > 1 || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
    const pressed = target.closest<HTMLElement>('.textLayer span:not(.markedContent):not(.highlight)')
    if (pressed && !upright(layer, pressed)) return
    const known = new Map<Element, { width: number; height: number; turn: string | undefined; lines: Line[] }>()
    let home: Line | undefined
    const linesOf = (layer: Element, { width, height }: DOMRect) => {
      const before = known.get(layer), turn = (layer as HTMLElement).dataset.mainRotation
      if (before?.width === width && before.height === height && before.turn === turn) return before.lines
      // Drawn for another zoom or turned, its lines lie elsewhere.
      const lines = linesIn(layer)
      known.set(layer, { width, height, turn, lines })
      if (home) home = lines.find(line => line.element === home!.element) ?? home
      return lines
    }
    const placeAt = (x: number, y: number): [Node, number] | null => {
      const [page] = [...box.querySelectorAll('.textLayer')].map(element => ({ element, rect: element.getBoundingClientRect() })).filter(({ rect }) => rect.height > 0)
        .sort((a, b) => off(a.rect.top, a.rect.bottom, y) - off(b.rect.top, b.rect.bottom, y))
      if (!page) return null
      const lines = linesOf(page.element, page.rect), { left, top } = page.rect, line = lineAt(lines, x - left, y - top, home)
      home ??= line
      return line ? placeIn(line.element, line.left + left, line.right + left, x) : null
    }
    let [x, y] = [event.clientX, event.clientY], frame = 0
    const from = placeAt(x, y)
    if (!from) return
    event.preventDefault()
    // The press is no longer the browser's, which would have put the keyboard into the pages.
    box.dataset.pressed = ''; box.focus({ preventScroll: true })
    selection.setBaseAndExtent(...from, ...from)
    const extend = () => { const to = from[0].isConnected ? placeAt(x, y) : null; if (to) selection.setBaseAndExtent(...from, ...to) }
    const ended = new AbortController(), during = { signal: AbortSignal.any([signal, ended.signal]) }
    const follow = () => {
      frame = 0; extend()
      // Held above or below the window, the pages go on.
      const { top, bottom } = box.getBoundingClientRect(), beyond = y < top ? y - top : y > bottom ? y - bottom : 0
      if (beyond) { box.scrollTop += Math.max(-40, Math.min(40, beyond / 3)); frame = requestAnimationFrame(follow) }
    }
    window.addEventListener('mousemove', move => {
      // The button was released where no event told so.
      if (!(move.buttons & 1)) return ended.abort()
      ;[x, y] = [move.clientX, move.clientY]
      frame ||= requestAnimationFrame(follow)
    }, during)
    window.addEventListener('mouseup', up => {
      if (up.button !== 0) return
      if (up.clientX !== event.clientX || up.clientY !== event.clientY) { [x, y] = [up.clientX, up.clientY]; extend() }
      ended.abort()
    }, { ...during, capture: true })
    window.addEventListener('blur', () => ended.abort(), during)
    during.signal.addEventListener('abort', () => cancelAnimationFrame(frame), { once: true })
  }, { signal })
}
