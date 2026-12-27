// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { KeyboardCoordinateGetter } from '@dnd-kit/core'
import { laneKeyboardCoordinates } from '../laneKeyboardCoordinates'

const rect = (left: number) => ({ left, top: 0, width: 200, height: 400, right: left + 200, bottom: 400 })
const lanes = new Map([['a', rect(0)], ['b', rect(220)], ['c', rect(440)]])

function press(code: string, left: number) {
  const preventDefault = vi.fn()
  const context = {
    active: { id: 'column:c' }, collisionRect: rect(left), droppableRects: lanes,
    droppableContainers: { getEnabled: () => [...lanes.keys()].map(id => ({ id })) },
  }
  const args = { active: 'column:c', currentCoordinates: { x: left, y: 0 }, context }
  const moved = laneKeyboardCoordinates({ code, preventDefault } as unknown as KeyboardEvent, args as unknown as Parameters<KeyboardCoordinateGetter>[1])
  return { moved, prevented: preventDefault.mock.calls.length > 0 }
}

describe('laneKeyboardCoordinates', () => {
  it('moves by one lane and keeps the browser from scrolling the Board with the same key', () => {
    expect(press('ArrowLeft', 440)).toEqual({ moved: { x: 220, y: 0 }, prevented: true })
    expect(press('ArrowRight', 0)).toEqual({ moved: { x: 220, y: 0 }, prevented: true })
  })

  it('stays at the last lane without scrolling past it, and leaves other keys alone', () => {
    expect(press('ArrowRight', 440)).toEqual({ moved: undefined, prevented: true })
    expect(press('ArrowDown', 440)).toEqual({ moved: undefined, prevented: false })
  })
})
