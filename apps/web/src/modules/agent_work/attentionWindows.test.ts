import { describe, expect, it } from 'vitest'
import type { AgentAttentionPage, AgentWorkItem } from '@rainver/protocol'
import { broughtUpToDate, countingListed, laidOver, newestWorks, withoutSpaces, type WindowQuery } from './attentionWindows'
import { wasRead } from './conversationFacts'
import { page, work } from './fixtures.test-support'

const second = (value: number) => new Date(Date.UTC(2026, 11, 22, 0, 0, value)).toISOString()
/** A work as read in second `at`; the later one of a list was active earlier. */
const row = (key: string, group: AgentWorkItem['group'] = 'idle', overrides: Partial<AgentWorkItem> = {}) => work({ work_key: key, identity: { kind: 'task', source_id: key }, group, space_id: 'space', project_id: null,
  last_activity_at: second(60 - key.charCodeAt(0) % 32), ...overrides })
function readAt(at: number, items: AgentWorkItem[], overrides: Partial<AgentAttentionPage> = {}, outline = false) {
  const read = items.map(item => ({ ...item }))
  for (const item of read) wasRead(item, { asOf: Date.parse(second(at)), order: at, outline })
  const counts = { needs_you: 0, recently_finished: 0, working: 0, waiting: 0, idle: 0 }
  for (const item of read) counts[item.group]++
  return page(read, { as_of: second(at), counts, ...overrides })
}
const picture = ({ items, counts }: AgentAttentionPage) => `${items.map(item => `${item.work_key}:${item.group}`).join(' ')} | ${Object.entries(counts).filter(([, count]) => count).map(([group, count]) => `${group} ${count}`).join(', ')}`
const shown = (window: AgentAttentionPage, query: WindowQuery, personal: AgentAttentionPage | null) =>
  broughtUpToDate(window, query, newestWorks([window.items, personal?.items ?? []]), personal)

it('replaces exactly the stretch a newer first page covers', () => {
  const list = readAt(1, [row('a', 'needs_you'), row('b'), row('c'), row('d'), row('e')])
  // `b` left the stretch up to `c`; what follows was not read again.
  expect(laidOver(readAt(2, [row('a'), row('c')], { next_cursor: 'more' }), list).items.map(item => item.work_key)).toEqual(['a', 'c', 'd', 'e'])
  const whole = readAt(2, [row('a')])
  expect(laidOver(whole, list)).toBe(whole)
})

describe('a window beside a later page of the viewer’s own works', () => {
  const personal = readAt(5, [row('a', 'recently_finished'), row('n', 'working')])

  it('is that page, where it asks for part of it', () => {
    const elsewhere = readAt(5, [row('a', 'recently_finished'), row('n', 'working', { space_id: 'other' })])
    expect(picture(shown(readAt(1, [row('a', 'working'), row('z')]), { space_id: 'space' }, elsewhere))).toBe('a:recently_finished | recently_finished 1')
  })

  it('shows its works in their newest reading and what is new, beside those of other people', () => {
    expect(picture(shown(readAt(1, [row('a', 'working'), row('z')]), { scope: 'all_visible' }, personal))).toBe('a:recently_finished n:working z:idle | recently_finished 1, working 1, idle 1')
  })

  it('says nothing of a place only the server knows', () => {
    // More rows follow, or a filter hides which ones were left out: a new work is not put there.
    expect(picture(shown(readAt(1, [row('a', 'working')], { next_cursor: 'more' }), { scope: 'all_visible' }, personal))).toBe('a:recently_finished | recently_finished 1')
    expect(picture(shown(readAt(1, [row('a', 'working')]), { scope: 'all_visible', group: 'working' }, personal))).toBe(' | recently_finished 1')
  })

  it('stays as it is when the other page is older, or it shows history', () => {
    const later = readAt(9, [row('a', 'working')]), history = readAt(1, [row('z')])
    expect(shown(later, { scope: 'all_visible' }, personal)).toBe(later)
    expect(shown(history, { view: 'history' }, personal)).toBe(history)
  })
})

it('never puts an outline in the place of a work’s content', () => {
  const window = readAt(1, [row('a', 'working')]), outline = readAt(5, [row('a', 'idle')], {}, true)
  const works = newestWorks([window.items, outline.items])
  expect(broughtUpToDate(window, {}, works, null)).toBe(window)
  expect(picture(broughtUpToDate(window, { outline: true }, works, null))).toBe('a:idle | idle 1')
})

it('leaves nothing of a Space in a page, nor in what it counts', () => {
  const status = (space_id: string) => ({ space_id, session_id: 'chat', activity: 'executing' as const, needs_you: false, unread: false })
  const window = readAt(1, [row('a', 'working'), row('b', 'needs_you', { space_id: 'gone' })], { conversations: [status('space'), status('gone')], next_cursor: 'more', counts: { needs_you: 3, recently_finished: 0, working: 4, waiting: 0, idle: 0 } })
  const kept = withoutSpaces(window, space => space === 'gone')
  expect(picture(kept)).toBe('a:working | working 1')
  expect(kept.conversations).toEqual([status('space')])
  // One that names none of it stays as the server counted it, until told that the works beyond it may be of that Space.
  expect(withoutSpaces(window, space => space === 'other')).toBe(window)
  expect(picture(countingListed(window))).toBe('a:working b:needs_you | needs_you 1, working 1')
})
