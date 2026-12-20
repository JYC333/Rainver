import type { ProjectBoard, ProjectOverview } from '../../../types/api'
import type { WorkTone } from './WorkList'

type Attention = ProjectOverview['attention'][number]
type Card = ProjectBoard['cards'][number]

export type Priority =
  | { key: string; kind: 'attention'; tone: WorkTone; item: Attention; due: string | null; running: boolean }
  | { key: string; kind: 'task'; tone: 'schedule'; card: Card; due: string; running: boolean }

const SEVERITY: Record<string, number> = { critical: 0, high: 1, normal: 2, low: 3 }
/** A gate waits for an answer, a spend offers more, a suggestion proposes, a doubt informs (ADR 0017 §4). */
const CLASS: Record<Attention['attention_class'], number> = { gate: 0, remainder: 1, next_step: 2, uncertain: 3 }
const CLOSED = ['done', 'cancelled']

/** The Task's due calendar day: a date-only due is that date everywhere, a time is read where the viewer is. */
export function dueDay(card: Pick<Card, 'due_at' | 'due_date_only'>): string | null {
  if (!card.due_at) return null
  if (card.due_date_only) return card.due_at.slice(0, 10)
  const date = new Date(card.due_at)
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
}

function attentionTone(item: Attention): WorkTone {
  if (item.severity === 'critical' || item.reason === 'overdue' || item.reason === 'blocked' || item.source_type === 'operational_alert') return 'urgent'
  return item.attention_class === 'next_step' ? 'neutral' : 'decision'
}

/**
 * What to do first. The server decides what needs this person; every one of
 * its items is here, so the overview and the navigation badge cannot disagree.
 * The only addition is the viewer's own open Tasks due today, which is a date
 * and not a judgement, and never a second row for a Task the server listed.
 */
export function buildPriorities(attention: Attention[], cards: Card[], viewer: string | null, today: string): Priority[] {
  const listed = new Set(attention.filter(item => item.source_type === 'task').map(item => item.source_id))
  const rows: Priority[] = attention.map(item => {
    const card = item.source_type === 'task' ? cards.find(candidate => candidate.id === item.source_id) : undefined
    return { key: item.id, kind: 'attention', tone: attentionTone(item), item, due: card ? dueDay(card) : null, running: Boolean(card?.active_run_count) }
  })
  for (const card of cards) {
    if (card.responsible.kind !== 'user' || card.responsible.id !== viewer || CLOSED.includes(card.status) || listed.has(card.id) || dueDay(card) !== today) continue
    rows.push({ key: `today:${card.id}`, kind: 'task', tone: 'schedule', card, due: today, running: card.active_run_count > 0 })
  }
  const band = (row: Priority) => row.tone === 'urgent' ? 0 : row.kind === 'task' ? 1 : 2 + CLASS[row.item.attention_class]
  const severity = (row: Priority) => row.kind === 'attention' ? SEVERITY[row.item.severity ?? 'normal'] ?? 2 : 2
  return rows.map((row, index) => ({ row, index })).sort((a, b) => band(a.row) - band(b.row) || severity(a.row) - severity(b.row) || a.index - b.index).map(({ row }) => row)
}
