import { ConversationMessageInputSchema, type ConversationInputPart } from '@rainver/protocol'

const CONVERSATION_DRAFT_VERSION = 1
const CONVERSATION_DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const DRAFT_PREFIX = 'rainver:conversation-draft:v1:'

/** A Room draft's route, when the person chose one other than its mentions' default. */
export type ConversationDraftRouteChoice = 'direct' | 'agent_coordination'

interface ConversationDraft {
  version: typeof CONVERSATION_DRAFT_VERSION
  destination: string
  text: string
  pasted_text?: string
  literal?: boolean
  typed_end?: number
  input_parts: ConversationInputPart[]
  route_choice?: ConversationDraftRouteChoice
  edit_id?: string
  saved_at: string
}

function routeChoiceOf(value: unknown): ConversationDraftRouteChoice | undefined {
  return value === 'direct' || value === 'agent_coordination' ? value : undefined
}

function storageKey(destination: string): string {
  return `${DRAFT_PREFIX}${encodeURIComponent(destination)}`
}

/**
 * Drafts contain only server-issued ids and logical references. The browser
 * must never persist image bytes, snapshots, tokens, or Host paths here.
 */
export function readConversationDraft(destination: string, storage: Storage | null = safeSessionStorage()): ConversationDraft | null {
  if (!storage || !destination.trim()) return null
  try {
    const raw = storage.getItem(storageKey(destination))
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    if (record.version !== CONVERSATION_DRAFT_VERSION || record.destination !== destination) return null
    if (typeof record.text !== 'string' || typeof record.saved_at !== 'string' || !Array.isArray(record.input_parts)) return null
    const savedAt = Date.parse(record.saved_at)
    const age = Date.now() - savedAt
    if (!Number.isFinite(savedAt) || age > CONVERSATION_DRAFT_MAX_AGE_MS || age < -5 * 60 * 1000) return null
    const pastedText = typeof record.pasted_text === 'string' ? record.pasted_text : ''
    const input = ConversationMessageInputSchema.safeParse({ text: record.text.trim() || (pastedText.trim() ? 'pasted text' : ''), input_parts: record.input_parts })
    // An empty draft is not useful. Parsing through the send contract rejects
    // unknown part kinds before they reach a send. Do not restore a draft the
    // contract refuses.
    if (!input.success) return null
    return {
      version: CONVERSATION_DRAFT_VERSION,
      destination,
      text: record.text.trim(),
      ...(typeof record.literal === 'boolean' && { literal: record.literal }),
      ...(typeof record.typed_end === 'number' && Number.isInteger(record.typed_end)
        && record.typed_end >= 0 && record.typed_end <= record.text.trim().length && { typed_end: record.typed_end }),
      ...(pastedText ? { pasted_text: pastedText } : {}),
      input_parts: input.data.input_parts,
      ...(routeChoiceOf(record.route_choice) ? { route_choice: routeChoiceOf(record.route_choice) } : {}),
      ...(typeof record.edit_id === 'string' ? { edit_id: record.edit_id } : {}),
      saved_at: record.saved_at,
    }
  } catch {
    return null
  }
}

export function writeConversationDraft(
  draft: Omit<ConversationDraft, 'version' | 'saved_at'>,
  storage: Storage | null = safeSessionStorage(),
): boolean {
  if (!storage || !draft.destination.trim()) return false
  if (!draft.text.trim() && !draft.pasted_text?.trim() && draft.input_parts.length === 0) {
    clearConversationDraft(draft.destination, storage)
    return false
  }
  // Text that cannot be sent as written (over the length cap, too many
  // attachments) is still what the person is working on: leave the last
  // sendable draft in place rather than deleting it.
  const input = ConversationMessageInputSchema.safeParse({ text: draft.text.trim() || (draft.pasted_text?.trim() ? 'pasted text' : ''), input_parts: draft.input_parts })
  if (!input.success) return false
  try {
    storage.setItem(storageKey(draft.destination), JSON.stringify({
      version: CONVERSATION_DRAFT_VERSION,
      destination: draft.destination,
      text: draft.text.trim(),
      ...(draft.literal !== undefined && { literal: draft.literal }),
      ...(draft.typed_end !== undefined && { typed_end: draft.typed_end }),
      ...(draft.pasted_text ? { pasted_text: draft.pasted_text } : {}),
      input_parts: input.data.input_parts,
      ...(routeChoiceOf(draft.route_choice) ? { route_choice: draft.route_choice } : {}),
      ...(draft.edit_id ? { edit_id: draft.edit_id } : {}),
      saved_at: new Date().toISOString(),
    } satisfies ConversationDraft))
    return true
  } catch {
    // sessionStorage may be unavailable or full. Draft persistence is a
    // convenience and must never make sending fail.
    return false
  }
}

export function clearConversationDraft(destination: string, storage: Storage | null = safeSessionStorage()): void {
  if (!storage || !destination.trim()) return
  try {
    storage.removeItem(storageKey(destination))
  } catch {
    // See writeConversationDraft: storage failures are non-fatal.
  }
}

function safeSessionStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage
  } catch {
    return null
  }
}

/**
 * What to search for when re-validating a restored file reference: the file
 * name, since `GET /sessions/:id/input-files` takes a `q` of at most 200
 * characters while a `relative_path` may run to 4096. The caller then matches
 * the full path against the candidates.
 */
export function draftFileSearchQuery(relativePath: string): string {
  const name = relativePath.split('/').filter(Boolean).pop() ?? relativePath
  return name.slice(0, 200)
}
