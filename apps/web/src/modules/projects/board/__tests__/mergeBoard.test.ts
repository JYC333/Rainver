// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { applyCardMove, mergeBoard, replaceMovedCard } from '../mergeBoard'
import type { ProjectBoard, ProjectBoardCard } from '../../../../types/api'

/**
 * The Board re-reads every few seconds. Do not replace the state wholesale.
 * A new object for every card re-renders the entire grid when one card
 * moves, and when nothing moved at all.
 */
const card = (id: string, column: string, updated = '2026-09-08T00:00:00.000Z'): ProjectBoardCard => ({
  id,
  title: `Task ${id}`,
  status: column,
  priority: 'normal',
  risk_level: 'low',
  due_at: null,
  updated_at: updated,
  column_key: column,
  responsible: { kind: 'user', id: 'u1', label: 'Someone' },
  active_run_count: 0,
  latest_run_status: null,
  evaluation_recommendation: null,
  blocked_reason: null,
  completion: { ok: true, missing: [] },
} as unknown as ProjectBoardCard)

const board = (cards: ProjectBoardCard[]): ProjectBoard => ({
  columns_revision: 'fixture',
  project: { id: 'p1', name: 'Project' },
  columns: [
    { key: 'inbox', board_id: null, status_key: 'inbox', label: 'Inbox', wip_limit: null, count: cards.filter(c => c.column_key === 'inbox').length },
    { key: 'done', board_id: null, status_key: 'done', label: 'Done', wip_limit: null, count: cards.filter(c => c.column_key === 'done').length },
  ],
  cards,
  viewer_user_id: 'u1',
  viewer_can_write: true,
  filters: { all: cards.length, mine: cards.length, agent_held: 0, needs_me: 0 },
} as unknown as ProjectBoard)

describe('folding a Board read into the one already drawn', () => {
  it('returns the very same object when nothing changed, so no state is set', () => {
    const drawn = board([card('a', 'inbox'), card('b', 'inbox')])
    expect(mergeBoard(drawn, board([card('a', 'inbox'), card('b', 'inbox')]))).toBe(drawn)
  })

  it('keeps every untouched card as the object already rendered', () => {
    const drawn = board([card('a', 'inbox'), card('b', 'inbox')])
    const next = mergeBoard(drawn, board([card('a', 'inbox'), card('b', 'done', '2026-09-08T01:00:00.000Z')]))

    expect(next).not.toBe(drawn)
    expect(next.cards[0]).toBe(drawn.cards[0])
    expect(next.cards[1]).not.toBe(drawn.cards[1])
    expect(next.cards[1]?.column_key).toBe('done')
    expect(next.columns[0]).not.toBe(drawn.columns[0])
    expect(next.columns.map(column => column.count)).toEqual([1, 1])
    expect(mergeBoard(next, board([card('a', 'inbox'), card('b', 'done', '2026-09-08T01:00:00.000Z')]))).toBe(next)
  })

  it('keeps unchanged column and Board metadata references', () => {
    const drawn = board([card('a', 'inbox')])
    const next = board([card('a', 'inbox')])
    next.columns[0] = { ...next.columns[0]!, label: 'Renamed' }
    const merged = mergeBoard(drawn, next)

    expect(merged.columns[0]).toBe(next.columns[0])
    expect(merged.columns[1]).toBe(drawn.columns[1])
    expect(merged.project).toBe(drawn.project)
    expect(merged.filters).toBe(drawn.filters)
  })

  it('notices a card that was added and one that was removed', () => {
    const drawn = board([card('a', 'inbox')])
    const added = mergeBoard(drawn, board([card('a', 'inbox'), card('c', 'inbox')]))
    expect(added.cards).toHaveLength(2)
    expect(added.cards[0]).toBe(drawn.cards[0])

    const removed = mergeBoard(added, board([card('c', 'inbox')]))
    expect(removed.cards).toHaveLength(1)
    expect(removed.cards[0]).toBe(added.cards[1])
  })

  it('follows reordered cards while reusing their references', () => {
    const drawn = board([card('a', 'inbox'), card('b', 'inbox')])
    const merged = mergeBoard(drawn, board([card('b', 'inbox'), card('a', 'inbox')]))

    expect(merged.cards).not.toBe(drawn.cards)
    expect(merged.cards[0]).toBe(drawn.cards[1])
    expect(merged.cards[1]).toBe(drawn.cards[0])
  })

  it('takes the read whole on the first paint', () => {
    const first = board([card('a', 'inbox')])
    expect(mergeBoard(null, first)).toBe(first)
  })

  it('re-renders when only the viewer permissions changed', () => {
    const drawn = board([card('a', 'inbox')])
    const next = { ...board([card('a', 'inbox')]), viewer_can_write: false }
    expect(mergeBoard(drawn, next)).not.toBe(drawn)
  })
})

describe('drawing a drag where it was dropped', () => {
  it('moves only the dragged card and the two lane counts', () => {
    const drawn = board([card('a', 'inbox'), card('b', 'inbox')])
    const moved = applyCardMove(drawn, 'b', 'done')

    expect(moved.cards[0]).toBe(drawn.cards[0])
    expect(moved.cards[1]?.column_key).toBe('done')
    expect(moved.cards[1]?.status).toBe('done')
    expect(moved.columns.find(c => c.status_key === 'inbox')?.count).toBe(1)
    expect(moved.columns.find(c => c.status_key === 'done')?.count).toBe(1)
  })

  it('is its own inverse, so a refused move puts the card back', () => {
    const drawn = board([card('a', 'inbox'), card('b', 'inbox')])
    const moved = applyCardMove(drawn, 'b', 'done')
    const back = applyCardMove(moved, 'b', 'inbox')
    expect(back.cards[1]?.column_key).toBe('inbox')
    expect(back.columns.find(c => c.status_key === 'inbox')?.count).toBe(2)
    expect(back.columns.find(c => c.status_key === 'done')?.count).toBe(0)
  })

  it('preserves totals outside the loaded subset when moving and restoring a blocked card', () => {
    const blocked = { ...card('a', 'inbox'), status: 'blocked' }
    const drawn = board([blocked])
    drawn.columns[0]!.count = 12
    drawn.filters = { all: 12, mine: 8, needs_me: 4, agent_held: 2 }
    const moved = applyCardMove(drawn, 'a', 'done')
    expect(moved.filters).toEqual({ ...drawn.filters, needs_me: 3 })
    expect(moved.columns.map(column => column.count)).toEqual([11, 1])
    expect(replaceMovedCard(moved, blocked)).toEqual(drawn)
  })

  it('changes nothing for a drop back onto the lane the card is in', () => {
    const drawn = board([card('a', 'inbox')])
    expect(applyCardMove(drawn, 'a', 'inbox')).toBe(drawn)
  })

  it('changes nothing for a card the Board does not have', () => {
    const drawn = board([card('a', 'inbox')])
    expect(applyCardMove(drawn, 'missing', 'done')).toBe(drawn)
  })
})
