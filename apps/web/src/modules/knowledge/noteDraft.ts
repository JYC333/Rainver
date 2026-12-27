import { isRichTextDocument } from '../../components/editor/document'
import type { RichTextDocument } from '../../components/editor'

export interface NoteEdit {
  editId: string
  baseVersion: number
  schemaVersion?: 1 | 2
  title: string
  document: RichTextDocument
}

export interface NoteDraft extends NoteEdit {
  conflicted?: boolean
  rejected?: 'rejected' | 'attachmentUnavailable'
  // Keep the exact request for an in-flight save while the user keeps typing.
  pending?: NoteEdit & { committedVersion?: number }
}

export function noteDraftKey(accountId: string | undefined, spaceId: string | null | undefined, noteId: string) {
  return accountId && spaceId ? `rainver:note-draft:${JSON.stringify([accountId, spaceId, noteId])}` : null
}

function isNoteEdit(value: unknown): value is NoteEdit {
  if (!value || typeof value !== 'object') return false
  const edit = value as Partial<NoteEdit>
  return typeof edit.editId === 'string' && typeof edit.baseVersion === 'number'
    && Number.isSafeInteger(edit.baseVersion) && edit.baseVersion > 0
    && typeof edit.title === 'string' && isRichTextDocument(edit.document)
}

type BlockPatch = [start: number, removed: number, inserted: unknown[]]
interface DraftChanges {
  baseId: string
  editId: string
  title: string
  patches: BlockPatch[]
}

function readChanges(key: string): DraftChanges | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(key + ':changes') ?? 'null')
    return value && typeof value.baseId === 'string' && typeof value.editId === 'string'
      && typeof value.title === 'string' && Array.isArray(value.patches) ? value : null
  } catch { return null }
}

function applyChanges(key: string, draft: NoteDraft): NoteDraft {
  const changes = readChanges(key)
  if (!changes || changes.baseId !== draft.editId || changes.editId === draft.editId) return draft
  const content = [...(Array.isArray(draft.document.content) ? draft.document.content : [])]
  for (const patch of changes.patches) {
    if (!Array.isArray(patch)) return draft
    const [start, removed, inserted] = patch
    if (!Number.isInteger(start) || !Number.isInteger(removed) || start < 0 || removed < 0
      || start + removed > content.length || !Array.isArray(inserted)) return draft
    content.splice(start, removed, ...inserted)
  }
  return { ...draft, editId: changes.editId, title: changes.title,
    document: changes.patches.length ? { ...draft.document, content } : draft.document }
}

// A small synchronous journal survives an immediate reload. Repeated typing in
// the same paragraph replaces the last patch; a large change checkpoints normally.
function writeChanges(key: string, previous: NoteDraft, draft: NoteDraft): boolean {
  if (previous.pending !== draft.pending || previous.baseVersion !== draft.baseVersion || previous.schemaVersion !== draft.schemaVersion || previous.rejected !== draft.rejected
    || !!previous.conflicted !== !!draft.conflicted || previous.editId === draft.editId) return false
  const stored = readChanges(key)
  if (stored?.editId !== previous.editId) return false
  const changes: DraftChanges = { ...stored, title: draft.title, editId: draft.editId }
  if (previous.document !== draft.document) {
    const { content: oldBlocks, ...oldRoot } = previous.document
    const { content: blocks, ...root } = draft.document
    if (!Array.isArray(oldBlocks) || !Array.isArray(blocks) || JSON.stringify(root) !== JSON.stringify(oldRoot)) return false
    let start = 0
    while (start < oldBlocks.length && start < blocks.length && oldBlocks[start] === blocks[start]) start++
    let oldEnd = oldBlocks.length, end = blocks.length
    while (oldEnd > start && end > start && oldBlocks[oldEnd - 1] === blocks[end - 1]) { oldEnd--; end-- }
    if (oldEnd - start + end - start > 64) return false
    const last = changes.patches.at(-1)
    const inserted = blocks.slice(start, end)
    if (last && last[0] === start && last[2].length === oldEnd - start) last[2] = inserted
    else if (oldEnd > start || end > start) changes.patches.push([start, oldEnd - start, inserted])
  }
  if (changes.patches.length > 32) return false
  const encoded = JSON.stringify(changes)
  if (encoded.length > 64 * 1024) return false
  sessionStorage.setItem(key + ':changes', encoded)
  return true
}

export function readNoteDraft(key: string | null): NoteDraft | null {
  if (!key) return null
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? 'null')
    if (isNoteEdit(value)) {
      const draft = value as NoteDraft
      if (draft.pending?.editId === draft.editId && draft.pending.baseVersion === draft.baseVersion) {
        draft.pending = { ...draft.pending, title: draft.title, document: draft.document, schemaVersion: draft.pending.schemaVersion ?? draft.schemaVersion }
      }
      if (draft.rejected !== 'rejected' && draft.rejected !== 'attachmentUnavailable') delete draft.rejected
      if (!isNoteEdit(draft.pending)) delete draft.pending
      else if (draft.pending.committedVersion !== draft.pending.baseVersion + 1) delete draft.pending.committedVersion
      return applyChanges(key, draft)
    }
  } catch { /* Storage may be unavailable or contain an invalid draft. */ }
  return null
}

export function writeNoteDraft(key: string | null, draft: NoteDraft | null, previous?: NoteDraft): boolean {
  if (!key) return false
  try {
    if (draft) {
      if (previous && writeChanges(key, previous, draft)) return true
      const pending = draft.pending
      // The top-level draft already holds the body until a newer edit arrives.
      const stored = pending?.editId === draft.editId
        ? { ...draft, pending: { editId: pending.editId, baseVersion: pending.baseVersion, schemaVersion: pending.schemaVersion, committedVersion: pending.committedVersion } }
        : draft
      sessionStorage.setItem(key, JSON.stringify(stored))
      sessionStorage.setItem(key + ':changes', JSON.stringify({
        baseId: draft.editId, editId: draft.editId, title: draft.title, patches: [],
      }))
    } else {
      sessionStorage.removeItem(key)
      sessionStorage.removeItem(key + ':changes')
    }
    return true
  } catch {
    return false
  }
}
