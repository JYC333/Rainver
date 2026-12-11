import type { CreatedConversationReceipt } from '../../api/rooms'

/**
 * The idempotency key of one new-conversation draft's setup request
 * (`room.conversation.create`).
 *
 * A draft becomes at most one conversation. When the server created it but
 * the browser never learned which (the receipt was lost, or the read of the
 * new conversation failed), asking again with the same key and the same
 * request makes the server's operation record answer with the conversation it
 * already created: nothing is created twice, and only the read runs again.
 * A different request from the same draft (another Room or Space) gets a new
 * key, and every draft has its own: one draft's setup never answers with
 * another's conversation.
 *
 * The server keeps that record for a limited time only (see
 * `DRAFT_SETUP_REPLAY_WINDOW_MS`). Once a key may have outlived it, the same
 * key could make a second conversation and a new one certainly would, so the
 * draft's setup is not asked again on its own: the person is told to check
 * the conversations already there, and only their explicit choice
 * (`forgetDraftSetupKey`) lets the draft ask anew.
 *
 * Once a key has been asked with and no answer showed that nothing was
 * created under it, asking with it again is a replay (`replay`): a refusal
 * of the replay (401/403/404/422) says only that this request was refused,
 * not that the earlier one made nothing — the server authorizes the replay
 * itself, and its record of the earlier answer may still hold a conversation
 * — so the key stays until a receipt, its replay window running out, or the
 * person's explicit choice to set the draft up anew.
 *
 * Once the server has answered which conversation it created, that receipt is
 * kept with the key (`confirmDraftSetupCreated`) as soon as the answer
 * arrives — before the conversation is read, and whatever becomes of the
 * draft meanwhile: the conversation exists, so
 * asking again from the draft only reads it — however long ago, and whatever
 * a read of it answered (refused, missing, failing) — and never asks to create
 * one, until the draft has become it or the person explicitly sets it up anew.
 *
 * Kept in sessionStorage beside the draft's text, so a reload of the same
 * draft still asks with its key; held in memory when storage refuses a write,
 * and then the memory record is the one read for that draft in this page.
 */
const PREFIX = 'rainver:room-draft-setup:'
/** The newest record per draft that storage refused to keep (`null`: forgotten). */
const memory = new Map<string, string | null>()

/**
 * How long after a key's first request asking again with it still replays
 * that request. The server deletes a finished operation record seven days
 * after it finished (`server/src/modules/systemActions/operations/retention.ts`),
 * and it finished after the first request was sent; the hour kept back covers
 * the retry's own transit and a clock that moved.
 */
export const DRAFT_SETUP_REPLAY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000 - 60 * 60 * 1000

interface StoredKey { fingerprint: string; key: string; at: number | null; created?: CreatedConversationReceipt }

function receipt(value: unknown): CreatedConversationReceipt | undefined {
  const candidate = value as Partial<CreatedConversationReceipt> | null | undefined
  return typeof candidate?.space_id === 'string' && typeof candidate.room_id === 'string' && typeof candidate.session_id === 'string'
    ? { space_id: candidate.space_id, room_id: candidate.room_id, session_id: candidate.session_id }
    : undefined
}

function parse(raw: string | null): StoredKey | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<StoredKey>
    if (typeof value.fingerprint !== 'string' || typeof value.key !== 'string') return null
    // A record without its first request's time cannot show it is still replayable.
    const created = receipt(value.created)
    return { fingerprint: value.fingerprint, key: value.key, at: typeof value.at === 'number' ? value.at : null, ...(created ? { created } : {}) }
  } catch { return null }
}

function read(draft: string): StoredKey | null {
  if (memory.has(draft)) return parse(memory.get(draft) ?? null)
  try { return parse(sessionStorage.getItem(PREFIX + draft)) } catch { return null }
}

function write(draft: string, value: StoredKey | null): void {
  const raw = value ? JSON.stringify(value) : null
  try {
    if (raw) sessionStorage.setItem(PREFIX + draft, raw)
    else sessionStorage.removeItem(PREFIX + draft)
    memory.delete(draft)
    return
  } catch { /* full, or private mode: this page keeps it */ }
  memory.set(draft, raw)
  // An older record left in storage must not answer for this draft after a reload either.
  try { sessionStorage.removeItem(PREFIX + draft) } catch { /* unavailable */ }
}

/**
 * The setup of `request` from `draft`: the conversation that request already
 * created (`created`, to be read again, never created), the key it already
 * used for that request while the server still replays it (`replay`: what
 * that earlier request did is not known), a new key for a
 * request not asked before, or `expired` — that request was asked, and asking
 * it again now could make another conversation.
 */
export type DraftSetupAttempt = { key: string; created?: CreatedConversationReceipt; replay?: true } | { expired: true }

export function draftSetupKey(draft: string, request: unknown, now = Date.now()): DraftSetupAttempt {
  const fingerprint = JSON.stringify(request)
  const stored = read(draft)
  if (stored?.fingerprint === fingerprint) {
    if (stored.created) return { key: stored.key, created: stored.created }
    const age = stored.at === null ? Number.NaN : now - stored.at
    return age >= 0 && age < DRAFT_SETUP_REPLAY_WINDOW_MS ? { key: stored.key, replay: true } : { expired: true }
  }
  const key = crypto.randomUUID()
  write(draft, { fingerprint, key, at: now })
  return { key }
}

/**
 * The server answered `key`'s setup with the conversation it created. Kept
 * only while `key` is still the draft's own (a setup asked anew since then is
 * not answered by an older one).
 */
export function confirmDraftSetupCreated(draft: string, key: string, created: CreatedConversationReceipt): void {
  const stored = read(draft)
  if (stored?.key !== key) return
  write(draft, { ...stored, created })
}

/**
 * The draft has become its conversation, its first request under the key
 * was refused outright (so nothing was ever created under it), or
 * the person chose to set it up anew after an expired setup: the next setup
 * from it is a new request.
 */
export function forgetDraftSetupKey(draft: string): void {
  write(draft, null)
}
