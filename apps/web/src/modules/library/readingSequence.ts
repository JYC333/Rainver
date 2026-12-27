import type { ReadingItem, ReadingQuery } from '@rainver/protocol'

/**
 * The Reading list a person opened a document from, kept for this tab so the
 * Reader can offer the previous and next item and the list can come back to
 * where they were. It holds only what the server listed for them (ids, keys,
 * an opaque cursor), never article text. Both records are scoped to the
 * user who opened the list and cleared on logout.
 *
 * The Reader re-checks every document it opens; an entry here grants nothing.
 */
const KEY = 'rainver:reading-sequence'
const RETURN_KEY = 'rainver:reading-return'
/** Entries kept per list: enough for a session of reading, small in storage. */
const MAX_ENTRIES = 300

export interface SequenceEntry { source_item_id: string; key: string; reader_origin: ReadingItem['reader_origin']; full: boolean; topic_change_id: string | null; unread: boolean; /** Named when the list is over all Spaces. */ space_id?: string }

export interface ReadingSequence {
  userId: string
  /** The list's Space, or `ALL_SPACES`. */
  spaceId: string
  projectId: string | null
  /** The list's own address (validated by readingReturnTo when used). */
  returnTo: string
  query: Pick<ReadingQuery, 'view' | 'q' | 'topic' | 'topic_selection' | 'sort'>
  entries: SequenceEntry[]
  next_cursor: string | null
  entryOffset?: number
  tailTruncated?: boolean
}

export function sequenceEntry(item: ReadingItem & { space_id?: string }): SequenceEntry {
  return {
    ...(item.space_id ? { space_id: item.space_id } : {}),
    source_item_id: item.source_item_id, key: item.key, reader_origin: item.reader_origin, full: item.access_level === 'full',
    topic_change_id: item.topic_change?.id ?? null, unread: item.read_status !== 'read' && item.read_status !== 'discussed',
  }
}

/**
 * One row of a list on this device. The server's `key` groups a material within one Space, so the same link in two
 * Spaces can have the same one: over all Spaces the Space is part of the row's identity.
 */
export function readingRowKey(row: { key: string; space_id?: string }): string {
  return row.space_id ? `${row.space_id}~${row.key}` : row.key
}

function read<T>(key: string): T | null {
  try { return JSON.parse(window.sessionStorage.getItem(key) ?? 'null') as T | null } catch { return null }
}
function write(key: string, value: unknown): void {
  try { window.sessionStorage.setItem(key, JSON.stringify(value)) } catch { /* full or private mode: no sequence */ }
}

export function saveReadingSequence(sequence: ReadingSequence, anchorKey?: string): ReadingSequence {
  const anchor = sequence.entries.findIndex(entry => readingRowKey(entry) === anchorKey)
  let previous = anchor - 1
  while (previous >= 0 && anchor - previous < MAX_ENTRIES && !sequence.entries[previous].full) previous--
  const start = Math.min(Math.max(0, previous >= 0 && anchor - previous < MAX_ENTRIES ? previous : anchor), Math.max(0, sequence.entries.length - MAX_ENTRIES))
  const end = start + MAX_ENTRIES
  // The cursor belongs to the end of the loaded list. Using it after
  // trimming that end would skip every omitted row.
  const kept = {
    ...sequence,
    entries: sequence.entries.slice(start, end),
    entryOffset: (sequence.entryOffset ?? 0) + start,
    next_cursor: end < sequence.entries.length ? null : sequence.next_cursor,
    tailTruncated: sequence.tailTruncated || end < sequence.entries.length,
  }
  write(KEY, kept)
  return kept
}

/**
 * Which list row a Reader shows: the item and, for a topic update, the change
 * (the Reader's `change` parameter). The same item can be listed once as
 * material and again for each update, so the item alone does not name a row.
 */
export interface SequencePlace { itemId: string; changeId: string | null }
const isPlace = (entry: SequenceEntry, place: SequencePlace) => entry.source_item_id === place.itemId && (entry.topic_change_id ?? null) === place.changeId

/** The user's sequence for this Space and list address, if the row is in it. */
export function readingSequenceFor(userId: string, spaceId: string, returnTo: string, place: SequencePlace): ReadingSequence | null {
  const sequence = read<ReadingSequence>(KEY)
  if (!userId || !sequence || sequence.userId !== userId || sequence.spaceId !== spaceId || sequence.returnTo !== returnTo || !Array.isArray(sequence.entries)) return null
  return sequence.entries.some(entry => isPlace(entry, place)) ? sequence : null
}

/** The neighbours of a row that can be opened (summary-only entries are skipped). */
export function neighbours(sequence: ReadingSequence, place: SequencePlace): { previous: SequenceEntry | null; next: SequenceEntry | null; index: number } {
  const { entries } = sequence
  const index = entries.findIndex(entry => isPlace(entry, place))
  if (index < 0) return { previous: null, next: null, index }
  let previous: SequenceEntry | null = null
  for (let i = index - 1; i >= 0; i--) {
    if (!entries[i].full) continue
    previous = entries[i]
    break
  }
  let next: SequenceEntry | null = null
  for (let i = index + 1; i < entries.length; i++) {
    if (!entries[i].full) continue
    next = entries[i]
    break
  }
  return { previous, next, index }
}

/** Where the list was left: the row opened from it (`readingRowKey`) and how many rows were loaded. */
export interface ReadingReturnState { userId: string; spaceId: string; returnTo: string; key: string; loaded: number; at?: number }
/** A return later than this is a new visit to the list, not a way back. */
const RETURN_TTL_MS = 30 * 60_000

export function saveReadingReturn(state: ReadingReturnState): void { write(RETURN_KEY, { ...state, at: Date.now() }) }

export function isReadingReturnFresh(state: ReadingReturnState): boolean {
  return typeof state.at === 'number' && Date.now() - state.at < RETURN_TTL_MS
}

export function readingReturnFor(userId: string, spaceId: string, returnTo: string): ReadingReturnState | null {
  const state = read<ReadingReturnState>(RETURN_KEY)
  if (!userId || !state || state.userId !== userId || state.spaceId !== spaceId || state.returnTo !== returnTo || typeof state.key !== 'string') return null
  return isReadingReturnFresh(state) ? state : null
}

export function clearReadingReturn(): void {
  try { window.sessionStorage.removeItem(RETURN_KEY) } catch { /* private mode */ }
}
