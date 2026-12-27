import { createEvent, fireEvent } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { zoomGestures } from '../zoomGestures'

// The pages really zoomed, and the fingers, are in pdf-reader.browser.mjs. This is the arithmetic around pdf.js, which keeps whole hundredths.
type Asked = { scaleFactor: number; origin?: number[]; pan?: number[] }
const viewer = { currentScale: 1, panBy: vi.fn(), updateScale: vi.fn(({ scaleFactor }: Asked) => { viewer.currentScale = Math.min(25, Math.max(0.1, Math.round(viewer.currentScale * scaleFactor * 100) / 100)) }) }
let area: HTMLElement, box: HTMLElement, tools: HTMLElement, touch: { isPinchingDisabled(): boolean; onPinching(middle: number[], before: number, now: number, dx: number, dy: number): void }, end: AbortController

beforeEach(() => {
  area = document.createElement('section'); tools = document.createElement('div'); box = document.createElement('div'); area.append(tools, box)
  box.getBoundingClientRect = () => new DOMRect(100, 50, 800, 600)
  viewer.currentScale = 1; viewer.updateScale.mockClear(); end = new AbortController()
  zoomGestures({ pdfjs: { TouchManager: class { constructor(options: typeof touch) { touch = options } } } as never, viewer: viewer as never, area, box, signal: end.signal })
})
/** Tells whether the browser was kept from its own answer. */
const wheel = (deltaY: number, how: WheelEventInit = { ctrlKey: true }, on: Element = box) => {
  const event = createEvent.wheel(on, { deltaY, clientX: 300, clientY: 250, ...how })
  fireEvent(on, event)
  return event.defaultPrevented
}

it('zooms by the wheel only with Ctrl or Command, around the pointer or, over the controls, around the corner', () => {
  expect(wheel(-100, {})).toBe(false)
  expect(viewer.updateScale).not.toHaveBeenCalled()
  expect([wheel(-100), wheel(-100, { metaKey: true }, tools)]).toEqual([true, true])
  expect(viewer.updateScale.mock.calls.map(([asked]) => asked.origin)).toEqual([[200, 200], undefined])
  end.abort()
  expect(wheel(-100)).toBe(false)
})

it('takes a notch for the same small step whatever number a browser gives it, and back again', () => {
  for (const notch of [48, 100, 1200]) { wheel(-notch); expect(viewer.currentScale).toBe(1.11); wheel(notch); expect(viewer.currentScale).toBe(1) }
  // Sideways it is no zoom, and not the browser's either.
  viewer.updateScale.mockClear(); expect(wheel(0)).toBe(true); expect(viewer.updateScale).not.toHaveBeenCalled()
})

it('adds up a slow pinch, of which no part alone makes a hundredth', () => {
  for (let n = 0; n < 40; n++) wheel(-0.4)
  expect(viewer.currentScale).toBeCloseTo(Math.exp(0.16), 2)
})

it('goes on from where the scale is: at its end, or set by the buttons', () => {
  viewer.currentScale = 24
  for (let n = 0; n < 9; n++) wheel(-100)
  expect(viewer.currentScale).toBe(25)
  wheel(100); expect(viewer.currentScale).toBeCloseTo(22.62, 2)
  viewer.currentScale = 2; wheel(100); expect(viewer.currentScale).toBe(1.81)
})

it('zooms by two fingers around their middle, but not while an area is marked', () => {
  touch.onPinching([500, 350], 100, 150, 4, -6)
  expect(viewer.updateScale).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ scaleFactor: 1.5, origin: [400, 300], pan: [4, -6] }))
  expect(touch.isPinchingDisabled()).toBe(false)
  box.setAttribute('data-selecting-area', '')
  expect(touch.isPinchingDisabled()).toBe(true)
})
