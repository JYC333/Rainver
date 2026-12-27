import { expect, it } from 'vitest'
import { buildPriorities, dueDay } from '../overview/priorities'
import type { ProjectOverview, ProjectTaskGlance } from '../../../types/api'

const card = (id: string, fields: object = {}) => ({ id, title: id, status: 'in_progress', due_at: null, responsible: { kind: 'user', id: 'me', display_name: 'Me' }, ...fields }) as ProjectTaskGlance
const item = (id: string, fields: object = {}) => ({ id, area_kind: 'delivery', attention_class: 'gate', severity: 'normal', title: id, summary: null, href: '/x', ...fields }) as ProjectOverview['attention'][number]
const due = (day: string) => ({ due_at: `${day}T00:00:00.000Z`, due_date_only: true })

it('keeps every server item and adds only the viewer’s own open Tasks due today, once', () => {
  const attention = [
    item('doubt', { attention_class: 'uncertain' }), item('next', { attention_class: 'next_step' }), item('spend', { attention_class: 'remainder' }),
    item('decision'), item('task:late', { source_type: 'task', source_id: 'late', reason: 'overdue', ...due('2026-12-10') }), item('task:listed', { source_type: 'task', source_id: 'listed', reason: 'waiting_for_review', severity: 'high', active_run_count: 1 }),
  ]
  const cards = [
    card('listed', due('2026-12-13')), card('mine-today', due('2026-12-13')), card('mine-tomorrow', due('2026-12-14')),
    card('done-today', { ...due('2026-12-13'), status: 'done' }), card('other-today', { ...due('2026-12-13'), responsible: { kind: 'user', id: 'someone', display_name: 'Someone' } }),
    card('agent-today', { ...due('2026-12-13'), responsible: { kind: 'agent', id: 'me', display_name: 'Agent' } }),
  ]
  const rows = buildPriorities(attention, cards, 'me', '2026-12-13')
  expect(rows.map(row => [row.key, row.tone])).toEqual([
    ['task:late', 'urgent'], ['today:mine-today', 'schedule'], ['task:listed', 'decision'], ['decision', 'decision'], ['spend', 'decision'], ['next', 'neutral'], ['doubt', 'decision'],
  ])
  expect(rows.find(row => row.key === 'task:late')?.due).toBe('2026-12-10')
  expect(rows.filter(row => row.running).map(row => row.key)).toEqual(['task:listed'])
})

it('reads a date-only due as that date and a timed due where the viewer is', () => {
  expect(dueDay({ due_at: '2026-12-13T00:00:00.000Z', due_date_only: true })).toBe('2026-12-13')
  expect(dueDay({ due_at: new Date('2026-12-13T23:30:00').toISOString(), due_date_only: false })).toBe('2026-12-13')
  expect(dueDay({ due_at: null })).toBeNull()
})
