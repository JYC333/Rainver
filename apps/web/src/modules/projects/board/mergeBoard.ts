import { PERSON_ONLY_TASK_STATUSES } from '@rainver/protocol'
import type { ProjectBoard, ProjectBoardCard } from '../../../types/api'

export type BoardFilter = keyof ProjectBoard['filters']

export function matchesBoardFilter(card: ProjectBoardCard, filter: BoardFilter, viewerId: string): boolean {
  const mine = card.responsible.kind === 'user' && card.responsible.id === viewerId
  switch (filter) {
    case 'all': return true
    case 'mine': return mine
    case 'agent_held': return card.responsible.kind === 'agent'
    case 'needs_me': return mine && PERSON_ONLY_TASK_STATUSES.some(status => status === card.status)
  }
}

/**
 * Folds a freshly read Board into the one already drawn, keeping the object
 * identity of everything that did not change.
 *
 * The Board re-reads every few seconds. Do not replace the state wholesale.
 * A new object for every card makes the whole grid reconcile and re-render
 * when one card moved, and usually when nothing did. Identity is what lets
 * `memo` tell those apart, so this is the piece that makes a memoised lane
 * worth anything.
 *
 * Returns the previous Board unchanged when the read is identical, so a quiet
 * poll sets no state at all and renders nothing.
 */
export function mergeBoard(previous: ProjectBoard | null, next: ProjectBoard): ProjectBoard {
  if (!previous) return next
  const cards = mergeByKey(previous.cards, next.cards, card => card.id)
  const columns = mergeByKey(previous.columns, next.columns, column => column.key)
  const project = same(previous.project, next.project) ? previous.project : next.project
  const filters = same(previous.filters, next.filters) ? previous.filters : next.filters
  const rest =
    project === previous.project &&
    filters === previous.filters &&
    previous.viewer_user_id === next.viewer_user_id &&
    previous.viewer_can_write === next.viewer_can_write &&
    previous.columns_revision === next.columns_revision
  if (rest && cards === previous.cards && columns === previous.columns) return previous
  return {
    ...next,
    project,
    filters,
    cards,
    columns,
  }
}

/** Order comes from the read. Unchanged entries keep their rendered identity. */
function mergeByKey<T>(previous: T[], next: T[], keyOf: (item: T) => string): T[] {
  const byKey = new Map(previous.map(item => [keyOf(item), item]))
  let changed = previous.length !== next.length
  const merged = next.map((item, index) => {
    const before = byKey.get(keyOf(item))
    const value = before !== undefined && same(before, item) ? before : item
    if (previous[index] !== value) changed = true
    return value
  })
  return changed ? merged : previous
}

/**
 * Value equality over the DTO. These are plain JSON the server built in a
 * stable key order. Comparing their serialized values covers nested fields.
 */
function same(left: unknown, right: unknown): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right)
}

/**
 * Moves one card between lanes locally, so a drag lands where it was dropped
 * instead of waiting out a round trip. Do not re-read the Board through the
 * loading path: that replaces the page with a skeleton and the card jumps.
 * Update the two lane totals and any change in Needs me membership together.
 * The read that follows reconciles through `mergeBoard`, so anything the
 * server decided differently still arrives.
 */
export function applyCardMove(board: ProjectBoard, cardId: string, toStatus: string): ProjectBoard {
  const moving = board.cards.find(card => card.id === cardId)
  if (!moving || moving.column_key === toStatus) return board
  const target = board.columns.find(column => column.key === toStatus)
  if (!target?.status_key) return board
  const status = moving.status === 'blocked' && target.status_key === 'in_progress' ? 'blocked' : target.status_key
  return replaceMovedCard(board, {
    ...moving, column_key: toStatus, status,
    completed_at: status === 'done'
      ? moving.status === 'done' ? moving.completed_at : new Date().toISOString()
      : null,
  })
}

/** Apply or undo one move without recounting other cards or predicting a new responsible actor. */
export function replaceMovedCard(board: ProjectBoard, next: ProjectBoardCard): ProjectBoard {
  const previous = board.cards.find(card => card.id === next.id)
  if (!previous || previous.column_key === next.column_key) return board
  // Responsibility stays as last read until refresh. Only Needs me also depends on status.
  const needsMe = (card: ProjectBoardCard) => Number(matchesBoardFilter(card, 'needs_me', board.viewer_user_id))
  const delta = needsMe(next) - needsMe(previous)
  return {
    ...board,
    cards: board.cards.map(card => card.id === next.id ? next : card),
    filters: delta ? { ...board.filters, needs_me: board.filters.needs_me + delta } : board.filters,
    columns: board.columns.map(column => {
      if (column.key === previous.column_key) return { ...column, count: column.count - 1 }
      if (column.key === next.column_key) return { ...column, count: column.count + 1 }
      return column
    }),
  }
}
