import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { regionImage } from '../annotations/regionImage'

const MOST = 5_242_880
let canvases: HTMLCanvasElement[], sizes: [number, number][], heavy: boolean, drawing: { promise: Promise<void>; cancel: () => void }
const pdf = (width = 600, height = 800) => ({ getPage: async () => ({
  getViewport: () => ({ width, height, convertToViewportPoint: (x: number, y: number) => [x, height - y] }),
  render: ({ canvas }: { canvas: HTMLCanvasElement }) => { canvases.push(canvas); sizes.push([canvas.width, canvas.height]); return drawing },
}) }) as unknown as PDFDocumentProxy

beforeEach(() => {
  canvases = []; sizes = []; heavy = false; drawing = { promise: Promise.resolve(), cancel: vi.fn() }
  HTMLCanvasElement.prototype.toBlob = done => done(new Blob([new Uint8Array(heavy ? 100 : 5)]))
})
afterEach(() => { delete (HTMLCanvasElement.prototype as Partial<HTMLCanvasElement>).toBlob; expect(canvases.every(({ width, height }) => !width && !height)).toBe(true) })

describe('the picture of an area', () => {
  it('has no more pixels than a phone draws, and no side of none', async () => {
    await regionImage(pdf(4000, 4000), 0, [0, 0, 3999.7, 3999.3], 10, new AbortController().signal)
    await regionImage(pdf(4000, 0.5), 0, [0, 0, 4000, 0.5], 10, new AbortController().signal)
    for (const [width, height] of sizes) { expect(width * height).toBeLessThanOrEqual(MOST); expect(Math.min(width, height)).toBeGreaterThanOrEqual(1) }
  })

  it('is tried smaller a few times and then given up', async () => {
    heavy = true
    await expect(regionImage(pdf(), 0, [0, 0, 600, 800], 10, new AbortController().signal)).rejects.toThrow()
    expect(sizes).toHaveLength(6)
  })

  it('is let go with its signal, and leaves no canvas behind when drawing fails', async () => {
    const ends = new AbortController(); let fail!: (error: Error) => void
    drawing = { promise: new Promise((_, reject) => { fail = reject }), cancel: () => fail(new Error('cancelled')) }
    const image = regionImage(pdf(), 0, [0, 0, 600, 800], 10, ends.signal)
    await vi.waitFor(() => expect(canvases).toHaveLength(1))
    ends.abort()
    await expect(image).rejects.toThrow('cancelled')
  })
})
