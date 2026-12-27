import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { middleBox, selectArea, type SelectedArea } from '../annotations/areaSelection'

const FRAME = { left: 0, top: 0, width: 600, height: 800 }
const view = { width: 600, height: 800, convertToPdfPoint: (x: number, y: number) => [x, 800 - y] }

let box: HTMLElement, pages: HTMLElement[], page: number, frames: (typeof FRAME | null)[], told: (string | null)[], ends: AbortController, found: Promise<SelectedArea | null>
const press = (on: Element, clientX: number, clientY: number) => {
  for (const type of ['pointerdown', 'pointerup']) on.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY, button: 0 }), { pointerId: 1, isPrimary: true, pointerType: 'touch' }))
}
const key = (name: string) => box.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }))
const drawn = () => box.querySelector<HTMLElement>('.rainver-pdf-area')

beforeEach(() => {
  box = document.createElement('div'); box.tabIndex = 0
  pages = [1, 2].map(number => { const each = document.createElement('div'); each.className = 'page'; each.dataset.pageNumber = String(number); each.append(Object.assign(document.createElement('div'), { className: 'canvasWrapper' })); box.append(each); return each })
  document.body.append(box); page = 0; frames = [FRAME, FRAME]; told = []; ends = new AbortController()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: () => {} })
  box.getBoundingClientRect = () => FRAME as DOMRect
  found = selectArea({ box, signal: ends.signal, tell: trouble => told.push(trouble), shown: index => frames[index] && { page: { div: pages[index]! }, view: view as never, frame: frames[index] as never }, current: () => page, onDrawn: () => {} })
})
afterEach(() => { ends.abort(); document.body.innerHTML = '' })

describe('marking an area', () => {
  it('starts anew at a second tap that is too close to the first for an area', async () => {
    press(pages[0]!, 100, 100); press(pages[0]!, 104, 103)
    expect(drawn()?.style.left).toBe(`${104 / 600 * 100}%`)
    expect(told).toEqual([null, 'too_small'])
    press(pages[0]!, 204, 203)
    expect(await found).toEqual({ pageIndex: 0, rect: [104, 597, 204, 697] })
  })

  it('places a new box where the person is when the page of the first one was let go', async () => {
    key('Enter')
    expect(pages[0]!.contains(drawn())).toBe(true)
    pages[0]!.replaceChildren(); page = 1
    key('Enter')
    expect(pages[1]!.contains(drawn())).toBe(true)
    key('Enter')
    expect((await found)?.pageIndex).toBe(1)
  })

  it('gives the keyboard back to the pages at a press on one', () => {
    const cancel = document.createElement('button'); document.body.append(cancel); cancel.focus()
    press(pages[0]!, 100, 100)
    expect(document.activeElement).toBe(box)
  })

  it('says why nothing is marked where a page is not there yet or not any more', () => {
    frames[0] = null; key('Enter')
    expect(told.at(-1)).toBe('not_ready')
    frames[0] = { ...FRAME, width: 0, height: 0 }; press(pages[0]!, 100, 100)
    expect(told.at(-1)).toBe('not_ready'); expect(drawn()).toBeNull()
    frames[0] = FRAME; key('Enter')
    expect(told.at(-1)).toBeNull()
    frames[0] = null; key('ArrowLeft')
    expect(told.at(-1)).toBe('left_behind'); expect(drawn()).toBeNull()
  })

  it('takes the keys while nothing else has the keyboard, and leaves another control its own', () => {
    const cancel = document.createElement('button'); document.body.append(cancel); cancel.focus()
    cancel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(drawn()).toBeNull()
    cancel.remove(); document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(drawn()).not.toBeNull()
  })

  it('knows the middle of a page that is not laid out yet', () => {
    expect(middleBox({ width: 600, height: 800 }, { left: 0, top: 0, width: 0, height: 0 }, FRAME).every(Number.isFinite)).toBe(true)
  })
})
