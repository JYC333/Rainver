import { describe, expect, it } from 'vitest'
import { middleBox, nudged } from '../annotations/areaSelection'
import { clampRect, lineRects, marksAt, nearestText, textBox, toPage, toWindow, type TextBox } from '../annotations/geometry'
import { regionFrame } from '../annotations/regionImage'
import type { PdfRect } from '../pdfSurface'

const page: PdfRect = [0, 0, 600, 800]
const run = (x1: number, y1: number, x2: number, y2: number, across = true): TextBox => ({ rect: [x1, y1, x2, y2], across })

describe('the place of text', () => {
  it.each([
    ['upright', [10, 0, 0, 10, 50, 100], [50, 98, 90, 108], true],
    ['turned a quarter', [0, 10, -10, 0, 50, 100], [42, 100, 52, 140], false],
    ['upside down', [-10, 0, 0, -10, 50, 100], [10, 92, 50, 102], true],
    ['slanted letters, on the line\'s own box', [10, 0, 3, 10, 50, 100], [50, 98, 90, 108], true],
    ['mirrored, standing on the other side of its line', [10, 0, 0, -10, 50, 100], [50, 92, 90, 102], true],
  ] as const)('%s', (_name, transform, rect, across) => {
    const box = textBox(transform, 0, 40, -2, 8)
    box.rect.forEach((value, index) => expect(value).toBeCloseTo(rect[index]!, 9)); expect(box.across).toBe(across)
  })
})

describe('one rectangle for each line', () => {
  it('joins the runs of a line, with raised ones, and not those of the next column', () => {
    expect(lineRects([run(50, 100, 90, 110), run(93, 100, 120, 110), run(120, 105, 126, 112), run(200, 100, 240, 110)], page)).toEqual([[50, 100, 126, 112], [200, 100, 240, 110]])
    // A gap of 1.2 heights is still one line.
    expect(lineRects([run(50, 100, 90, 110), run(102, 100, 120, 110)], page)).toHaveLength(1)
    expect(lineRects([run(50, 100, 90, 110), run(102.1, 100, 120, 110)], page)).toHaveLength(2)
  })

  it('joins text that runs up the page along its own direction', () => {
    expect(lineRects([run(100, 50, 110, 90, false), run(100, 95, 110, 120, false), run(114, 50, 124, 90, false)], page)).toEqual([[100, 50, 110, 120], [114, 50, 124, 90]])
  })

  it('parts lines that lie over each other in the middle, whichever comes first', () => {
    expect(lineRects([run(50, 100, 200, 112), run(50, 90, 200, 102)], page)).toEqual([[50, 101, 200, 112], [50, 90, 200, 101]])
    expect(lineRects([run(50, 90, 200, 102), run(50, 100, 200, 112)], page)).toEqual([[50, 90, 200, 101], [50, 101, 200, 112]])
    expect(lineRects([run(50, 100, 100, 112), run(300, 90, 400, 102)], page)).toEqual([[50, 100, 100, 112], [300, 90, 400, 102]])
  })

  it('stays inside the page and leaves out what has no size there', () => {
    expect(lineRects([run(-5, 100, 620, 110.12345), run(700, 100, 720, 110), run(50, 80, 50, 90)], page)).toEqual([[0, 100, 600, 110.123]])
    expect(clampRect([10, 10, 20, 20], [15, 0, 18, 12])).toEqual([15, 10, 18, 12])
  })
})

it('of marks that lie over each other the smallest is hit first', () => {
  const mark = (id: string, ...rects: PdfRect[]) => ({ id, parts: [{ page_index: 2, rects }] })
  const marks = [mark('large', [0, 0, 100, 100]), mark('small', [40, 40, 60, 60]), mark('elsewhere', [200, 200, 210, 210]), { id: 'other page', parts: [{ page_index: 3, rects: [[0, 0, 100, 100] satisfies PdfRect] }] }]
  expect(marksAt(marks, 2, 50, 50).map(({ id }) => id)).toEqual(['small', 'large'])
  expect(marksAt(marks, 2, 10, 60).map(({ id }) => id)).toEqual(['large'])
  expect(marksAt(marks, 2, 150, 60)).toEqual([])
})

describe('between the page and the window', () => {
  // As pdf.js turns a page: the crop box [100, 50, 500, 700], at scale 1.
  const views = {
    0: { width: 400, height: 650, convertToPdfPoint: (x: number, y: number) => [100 + x, 700 - y], convertToViewportPoint: (x: number, y: number) => [x - 100, 700 - y] },
    90: { width: 650, height: 400, convertToPdfPoint: (x: number, y: number) => [100 + y, 50 + x], convertToViewportPoint: (x: number, y: number) => [y - 50, x - 100] },
    180: { width: 400, height: 650, convertToPdfPoint: (x: number, y: number) => [500 - x, 50 + y], convertToViewportPoint: (x: number, y: number) => [500 - x, y - 50] },
    270: { width: 650, height: 400, convertToPdfPoint: (x: number, y: number) => [500 - y, 700 - x], convertToViewportPoint: (x: number, y: number) => [700 - y, 500 - x] },
  }
  it.each([0, 90, 180, 270] as const)('goes both ways when turned by %i, at any size the browser gives the page', rotate => {
    const view = views[rotate]
    for (const size of [0.7, 96 / 72, 2.4]) {
      const frame = { left: 13, top: -40, width: Math.round(view.width * size), height: Math.round(view.height * size) }
      const { left, top, width, height } = toWindow(view, frame, [200, 300, 260, 312])
      expect([width / frame.width * view.width, height / frame.height * view.height].map(Math.round)).toEqual(rotate % 180 ? [12, 60] : [60, 12])
      const [a, b] = [toPage(view, frame, left, top), toPage(view, frame, left + width, top + height)]
      ;[Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])].forEach((value, index) => expect(value).toBeCloseTo([200, 300, 260, 312][index]!, 6))
    }
  })
})

describe('an area', () => {
  it('lies beside the text closest to it, and beside the first of several', () => {
    const texts = [{ rect: [50, 700, 290, 710], start: 0 }, { rect: [50, 300, 290, 310], start: 90 }, { rect: [320, 300, 560, 310], start: 400 }] as { rect: [number, number, number, number]; start: number }[]
    expect(nearestText([330, 320, 500, 500], texts)).toBe(400)
    expect(nearestText([60, 290, 500, 500], [...texts].reverse())).toBe(90)
    expect(nearestText([0, 0, 10, 10], [])).toBeNull()
  })

  it('is placed by the keyboard in the middle of what is seen of the page, and stays on it', () => {
    const page = { width: 600, height: 800 }, window = { left: 0, top: 0, width: 600, height: 300 }
    // Seen from 400 to 700.
    expect(middleBox(page, { left: 0, top: -400, width: 600, height: 800 }, window)).toEqual([150, 500, 450, 600])
    // Hardly any of it is left there.
    expect(middleBox(page, { left: 0, top: -798, width: 600, height: 800 }, window)).toEqual([150, 790, 450, 800])
    expect(nudged([10, 10, 60, 60], -20, 5, false, page)).toEqual([0, 15, 50, 65])
    expect(nudged([550, 10, 590, 60], 20, 0, false, page)).toEqual([560, 10, 600, 60])
    expect(nudged([10, 10, 60, 60], -100, 1000, true, page)).toEqual([10, 10, 20, 800])
  })
})

describe('the picture of an area', () => {
  const page = { width: 612, height: 792 }
  const pixels = ({ width, height, scale }: ReturnType<typeof regionFrame>) => [Math.round(width * scale), Math.round(height * scale)]
  it('is as sharp as is of use to a model, and no larger than a phone draws', () => {
    expect(pixels(regionFrame(page, { left: 0, top: 0, ...page }))).toEqual([1212, 1568])
    expect(regionFrame(page, { left: 50, top: 60, width: 100, height: 80 }).scale).toBeCloseTo(300 / 72)
    const wide = regionFrame({ width: 4000, height: 4000 }, { left: 0, top: 0, width: 4000, height: 4000 })
    expect(wide.scale * 4000).toBeLessThanOrEqual(1568)
  })
  it('shows a tiny area with what is around it, inside the page', () => {
    expect(pixels(regionFrame(page, { left: 300, top: 300, width: 10, height: 10 }))).toEqual([200, 200])
    expect(regionFrame(page, { left: 602, top: 0, width: 10, height: 10 })).toMatchObject({ left: 564, top: 0, width: 48, height: 48 })
  })
})
