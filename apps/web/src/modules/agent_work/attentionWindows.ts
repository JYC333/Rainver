import { AgentAttentionGroupSchema, type AgentAttentionPage, type AgentAttentionQueryInput, type AgentWorkItem } from '@rainver/protocol'
import { latestFirst, latestOf, readingOf } from './conversationFacts'

const GROUPS = AgentAttentionGroupSchema.options
/** `outline`: works without their content, for a reader of a whole window that shows none (`ATTENTION_OUTLINE_HEADER`). */
export type WindowQuery = AgentAttentionQueryInput & { outline?: boolean }

export const sameCounts = (one: AgentAttentionPage, other: AgentAttentionPage) => GROUPS.every(group => one.counts[group] === other.counts[group])
const countGroups = (items: readonly AgentWorkItem[]) => {
  const counts: AgentAttentionPage['counts'] = { needs_you: 0, recently_finished: 0, working: 0, waiting: 0, idle: 0 }
  for (const item of items) counts[item.group]++
  return counts
}
/** A page that counts nothing but the works it lists: of those beyond them it says neither which they are nor whose. */
export const countingListed = (page: AgentAttentionPage): AgentAttentionPage => ({ ...page, counts: countGroups(page.items) })
/** A page without anything of some Spaces; the same object when it names none of them. */
export function withoutSpaces(page: AgentAttentionPage, isOut: (spaceId: string) => boolean): AgentAttentionPage {
  const items = page.items.filter(item => !isOut(item.space_id))
  if (items.length === page.items.length) return page
  return countingListed({ ...page, items, ...(page.conversations ? { conversations: page.conversations.filter(status => !isOut(status.space_id)) } : {}) })
}
/** The server's list order: group by group, the latest activity first. Works it orders by their key alone are not told apart here. */
export const isListedBefore = (item: AgentWorkItem, other: AgentWorkItem) =>
  (GROUPS.indexOf(item.group) - GROUPS.indexOf(other.group) || Date.parse(other.last_activity_at) - Date.parse(item.last_activity_at)) < 0
/**
 * A newer first page over a list that was read earlier and reaches past it.
 * As far as that page goes it is exact, so a work missing from that stretch has
 * moved or left; beyond it the list stays as it was read.
 */
export function laidOver(first: AgentAttentionPage, list: AgentAttentionPage): AgentAttentionPage {
  const last = first.next_cursor ? first.items[first.items.length - 1] : undefined
  if (!last) return first
  const known = new Set(first.items.map(item => item.work_key))
  const rest = list.items.filter(item => !known.has(item.work_key) && !isListedBefore(item, last))
  return rest.length ? { ...first, items: [...first.items, ...rest], next_cursor: list.next_cursor } : first
}

/** The latest reading of every work any window of this tab holds. `whole` leaves outlines out: they never stand in for a work's content. */
export type NewestWorks = { any: ReadonlyMap<string, AgentWorkItem>; whole: ReadonlyMap<string, AgentWorkItem> }
export function newestWorks(windows: Iterable<readonly AgentWorkItem[]>): NewestWorks {
  const any = new Map<string, AgentWorkItem>(), whole = new Map<string, AgentWorkItem>()
  for (const items of windows) for (const item of items) {
    any.set(item.work_key, latestOf(any.get(item.work_key) ?? item, item))
    if (!readingOf(item).outline) whole.set(item.work_key, latestOf(whole.get(item.work_key) ?? item, item))
  }
  return { any, whole }
}

/**
 * A window with what later pages of this tab have told of its works since it
 * was read, so one work never stands in two places at once. `personal` is the
 * latest page of the viewer's own current works, which are part of every
 * current window they match: a complete one answers any narrower window of
 * the viewer's own, and a work that is new in it joins a window that held all
 * there was. What only the server can place is left for the window's own read.
 * `apart`: works whose move does not move the counts (`shownPage`).
 */
export function broughtUpToDate(page: AgentAttentionPage, query: WindowQuery, newest: NewestWorks, personal: AgentAttentionPage | null, apart?: ReadonlySet<string>): AgentAttentionPage {
  const later = personal && query.view !== 'history' && Date.parse(personal.as_of) > Date.parse(page.as_of) ? personal : null
  const matching = (later?.items ?? []).filter(item => (!query.space_id || item.space_id === query.space_id) && (!query.project_id || item.project_id === query.project_id))
  const answered = Boolean(later && !later.next_cursor && query.scope !== 'all_visible')
  const base = later && answered ? { ...later, items: matching, counts: countGroups(matching) } : page
  const works = query.outline ? newest.any : newest.whole, counts = { ...base.counts }
  let moved = answered
  const items = base.items.map(item => {
    const next = latestOf(item, works.get(item.work_key))
    if (next === item) return item
    moved = true
    if (!apart?.has(item.work_key)) { counts[item.group] = Math.max(0, counts[item.group] - 1); counts[next.group]++ }
    return next
  })
  // A group filter hides which works it left out, so whether one is new here only its own read says.
  if (later && !answered && !page.next_cursor && !query.group) {
    const held = new Set(page.items.map(item => item.work_key))
    for (const item of matching) if (!held.has(item.work_key)) { moved = true; counts[item.group]++; items.push(item) }
  }
  return moved ? { ...base, items: latestFirst(query.group ? items.filter(item => item.group === query.group) : items), counts } : page
}
