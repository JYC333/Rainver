import { WORK_DOC_PLAIN_DESCRIPTION, WORK_DOC_REQUIRED_TITLES, type WorkDocDirectoryDto, type WorkDocDocumentDto, type WorkDocGroup, type WorkDocHeldAwayDto, type WorkDocsStateDto, type WorkDocSuggestionDto } from '@rainver/protocol'

type Translate = (key: string, options?: Record<string, unknown>) => string
type RequiredSlot = keyof typeof WORK_DOC_REQUIRED_TITLES

/** The documents every Project keeps: they are never deprecated. */
export const isRequiredSlot = (slot: string): slot is RequiredSlot => slot in WORK_DOC_REQUIRED_TITLES

/**
 * The number a document is known by, as the system assigned it: text, so `00`
 * stays `00`. A slot that is no number (`P`, a dated parallel piece) has none.
 */
export const workDocNumber = (slot: string): string | null => /^\d{2,3}$/.test(slot) ? slot : null

/**
 * A work document's name without its number, which a view shows beside it
 * (`workDocNumber`). Only the document's own number in front is left out; any
 * other digits are the person's words. A document still carrying the title it
 * was created with is called by what it is for, in the person's language; one
 * that only got a name is called by it. Without a slot the title is one the
 * server composed for a document that does not exist yet.
 */
export function workDocName(title: string, t: Translate, slot?: string): string {
  for (const [code, original] of Object.entries(WORK_DOC_REQUIRED_TITLES)) {
    if (title.trim() === original && (slot === undefined || slot === code)) return t(`work_docs.name.${code}`)
  }
  const words = title.trim().replace(new RegExp(`(?<=\\S)：${WORK_DOC_PLAIN_DESCRIPTION}$`, 'u'), '')
  const number = slot === undefined ? '\\d{2,3}' : workDocNumber(slot)
  // `12.5 …` is a figure, not number 12.
  if (number) return words.replace(new RegExp(`^${number}[.．、](?:\\s+|(?=[^\\s\\d]))`, 'u'), '')
  const dated = /^(\d{2})(\d{2})(\d{2})-\s*(.+)$/u.exec(words)
  return dated ? `${dated[4]} · 20${dated[1]}-${dated[2]}-${dated[3]}` : words
}

/** The document's name where it stands beside the one that has its number now: an earlier one says so. */
export const workDocNameNow = (title: string, doc: Pick<WorkDocDocumentDto, 'slot_code'> & Partial<Pick<WorkDocDocumentDto, 'superseded'>>, t: Translate) => {
  const name = workDocName(title, t, doc.slot_code)
  return doc.superseded ? t('work_docs.earlier', { name }) : name
}

/** A document as a sentence, a choice or a tab refers to it: its number, when it has one, and its name. */
export const workDocLabel = (doc: Pick<WorkDocDocumentDto, 'title' | 'slot_code'> & Partial<Pick<WorkDocDocumentDto, 'superseded'>>, t: Translate) =>
  [workDocNumber(doc.slot_code), workDocNameNow(doc.title, doc, t)].filter(Boolean).join(' ')

/**
 * What letting the Project read these held documents opens: the text of those listed, the text of those in the trash
 * or archived once they are brought back, and of the rest (deleted for good, or moved elsewhere) only the names they left.
 */
export function heldParts({ documents, held }: Pick<WorkDocsStateDto, 'documents' | 'held'>, noteIds: readonly string[] = held.note_ids): { listed: WorkDocHeldAwayDto[]; restorable: WorkDocHeldAwayDto[]; gone: number } {
  const ids = new Set(noteIds), listed = documents.filter(doc => ids.has(doc.note_id)), restorable = held.restorable.filter(doc => ids.has(doc.note_id))
  return { listed, restorable, gone: ids.size - listed.length - restorable.length }
}

/** The directory of its own a document belongs to; null for the Project's main documents. */
export const directoryOf = (doc: Pick<WorkDocDocumentDto, 'collection_id'>, directories: readonly WorkDocDirectoryDto[]) =>
  directories.find(item => item.id === doc.collection_id) ?? null

/** Where a suggestion would go. A document still to be made goes by its name alone: it gets its number when it is. */
export function workDocTargetLabel(target: NonNullable<WorkDocSuggestionDto['target']>, documents: readonly WorkDocDocumentDto[], t: Translate): string {
  const doc = documents.find(row => row.note_id === target.note_id)
  return doc ? workDocLabel(doc, t) : workDocName(target.title, t)
}

/** What a document says it is for: every one opens with that and then how to use it (`betterNotesMethod.ts`), which a list leaves out. */
export function workDocExcerpt(excerpt: string): string | null {
  return excerpt.replace(/\s*使用方式(?:\s|你和 Agent)[\s\S]*$/u, '').replace(/^\s*(?:结论\s*(?:（结论前置：[^）]*）)?\s*)?(?:定位\s*)?/u, '').trim() || null
}

/** One part of the folder's navigation: what the Project keeps throughout, a stage, looking back, or no longer valid. */
export interface WorkDocSection { key: string; label: string; current: boolean; folded: boolean }

export function workDocSection(doc: Pick<WorkDocDocumentDto, 'slot_code' | 'group_number' | 'status'>, groups: readonly WorkDocGroup[], t: Translate, directory: WorkDocDirectoryDto | null = null): WorkDocSection {
  // A directory of its own has the same parts under its own groups: neither folds or names the other's.
  if (directory) { const own = workDocSection(doc, directory.groups, t); return { ...own, key: `${directory.id}:${own.key}` } }
  if (doc.status === 'deprecated') return { key: 'deprecated', label: t('work_docs.section.deprecated'), current: false, folded: true }
  if (doc.group_number !== null) {
    const group = groups.find(item => item.number === doc.group_number)
    return { key: `stage:${doc.group_number}`, label: group ? stageName(group, t) : t('work_docs.section.stage'), current: group?.status === 'open', folded: false }
  }
  return doc.slot_code.startsWith('9')
    ? { key: 'review', label: t('work_docs.section.review'), current: false, folded: false }
    : { key: 'project', label: t('work_docs.section.project'), current: false, folded: false }
}

export const stageName = (group: WorkDocGroup, t: Translate) => group.title.trim() || t('work_docs.section.stage')
export const currentStage = (groups: readonly WorkDocGroup[]) => groups.filter(group => group.status === 'open').at(-1) ?? null
