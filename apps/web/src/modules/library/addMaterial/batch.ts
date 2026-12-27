import type { FileMatch, FileReceipt, FileResolution, FileStorageUsage, FileTarget, FileUploadState } from '@rainver/protocol'
import { sourcesApi } from '../../../api/client'
import { fileStorageApi } from '../../../api/fileStorage'
import { uploadState } from '../../../api/fileUploads'
import { commandOutcomeUnknown, commandReceipt, completedCommandData, queryOperation } from '../../../api/operations'
import { receiveFromTab, tabUploads } from '../../../api/tabUploads'
import { ApiRequestError, refusalCode } from '../../../api/transport'
import { startsAsPdf } from '../../../components/file/fileKind'
import { registerInMemoryResidue, scopedUserStorageKey } from '../../../lib/sessionResidue'
import { errMsg } from '../../../lib/utils'
import { readingHref } from '../readingLinks'

/*
 * What a person is adding to Reading or to a Project, whichever page is open. Files are sent a few at a time; each one that
 * arrived is compared with what is already there, one after another, so that the second of two equal files finds the first.
 * A file that finds nothing gets its place at once. The others wait as `deciding`, and the person answers for all of them in
 * one step when nothing is on its way any more.
 *
 * An upload or import that the server knows is also noted in the browser's storage, without its bytes, so that a page loaded
 * again goes on with it.
 */

const SENDING_AT_ONCE = 3
const POLL_MS = 1_500
/** Times that a received import with nothing to decide is left to the server before this page gives it its place. */
const LEFT_TO_SERVER = 4
/** Times in a row that a comparison may fail before the person hears of it. */
const COMPARED_IN_VAIN = 5

/** Where a batch goes: the person's own Reading in their Personal Space, or a Project. */
export interface AddPlace { spaceId: string; projectId: string | null }
export type Visibility = 'private' | 'space_shared'
export const samePlace = (a: AddPlace, b: AddPlace) => a.spaceId === b.spaceId && a.projectId === b.projectId

type Origin =
  | { kind: 'file'; file: File | null; size: number; lastModified: number; pdf: boolean }
  /** `page`: there was no PDF, or the person wants the web page, so nothing is fetched from it as a file any more. */
  | { kind: 'url'; url: string; page?: true }
  | { kind: 'artifact'; artifactId: string }
  | { kind: 'existing'; fileId: string; spaceId: string }

export type Decision = FileResolution | { kind: 'skip' }
export interface AddRow {
  /** Also the key of the tab's upload. */
  id: string
  place: AddPlace
  origin: Origin
  target: FileTarget
  name: string
  /** What the person calls it, which begins as the file name. */
  title: string
  phase: 'chosen' | 'queued' | 'sending' | 'fetching' | 'placing' | 'deciding' | 'interrupted' | 'failed' | 'done'
  uploadId: string | null
  size: number | null
  /** Bytes on their way or arrived; `checking` once all of them are there. */
  sent: number
  checking: boolean
  matches: readonly FileMatch[]
  decision: Decision | null
  /** The place it was being given when no answer came. The next attempt asks for the same one. */
  asked: FileResolution | null
  failure: { code: string | undefined; message: string; lost: boolean } | null
  /** Where it is now. `path` is null when the person cannot open it. */
  result: { path: string | null; how: 'new_file' | 'new_version' | 'use_existing' | 'page' } | null
}
/** Something Rainver already holds, as the picker names it. */
export type Pick = { name: string; size: number | null } & ({ kind: 'artifact'; artifactId: string } | { kind: 'existing'; fileId: string; spaceId: string })

/** What the person's space holds, with the uploads that were known when the server was asked. */
type Usage = FileStorageUsage & { counted: ReadonlySet<string> }

let rows: readonly AddRow[] = []
let usage: Usage | null = null
let owner: string | null = null
let session = new AbortController()
let snapshot: { rows: readonly AddRow[]; usage: Usage | null } = { rows, usage }
const listeners = new Set<() => void>()
/** Lets another tab show an upload again that this one no longer has. */
const claims = new Map<string, () => void>()
/** The keys of commands whose answer was lost. The same key asks for that answer. */
const unanswered = new Map<string, string>()
/** Files taken off the list before their upload had an id, with the key that began it. */
const cancelled = new Map<string, { row: AddRow; key: string | undefined }>()

const find = (id: string) => rows.find(row => row.id === id)
const UNDER_WAY: readonly AddRow['phase'][] = ['queued', 'sending', 'fetching', 'placing']
export const underWay = (row: AddRow) => UNDER_WAY.includes(row.phase)

function changed(next: readonly AddRow[]): void {
  rows = next
  snapshot = { rows, usage }
  const leaving = rows.some(row => row.origin.kind === 'file' && (row.phase === 'queued' || row.phase === 'sending'))
  window[leaving ? 'addEventListener' : 'removeEventListener']('beforeunload', askBeforeLeaving)
  for (const listener of listeners) listener()
}
const askBeforeLeaving = (event: Event) => event.preventDefault()

function change(id: string, fields: Partial<AddRow>): void {
  const before = find(id)
  if (!before) return
  const row = { ...before, ...fields }
  changed(rows.map(other => other === before ? row : other))
  if (row.uploadId !== before.uploadId && before.uploadId) forget(before)
  if (row.uploadId && (row.uploadId !== before.uploadId || row.title !== before.title)) remember(row)
}

registerInMemoryResidue(() => {
  session.abort()
  session = new AbortController()
  owner = null
  usage = null
  for (const release of claims.values()) release()
  claims.clear()
  unanswered.clear()
  cancelled.clear()
  changed([])
})

/* What a page loaded again needs to go on. */

interface Noted { uploadId: string; place: AddPlace; origin: Origin; target: FileTarget; name: string; title: string; size: number | null }
const claimName = (uploadId: string) => `rainver:add-material:${uploadId}`

function remember(row: AddRow): void {
  if (!owner || !row.uploadId) return
  const { uploadId, place, target, name, title, size } = row
  const origin = row.origin.kind === 'file' ? { ...row.origin, file: null } : row.origin
  try { localStorage.setItem(scopedUserStorageKey('add-material', owner, uploadId), JSON.stringify({ uploadId, place, origin, target, name, title, size } satisfies Noted)) } catch { /* Without storage only this page goes on. */ }
  void claim(uploadId)
}
/** Takes an upload for this tab. `unknown` when the browser cannot say whether another tab has it. */
async function claim(uploadId: string): Promise<'ours' | 'elsewhere' | 'unknown'> {
  if (claims.has(uploadId)) return 'ours'
  if (!navigator.locks) return 'unknown'
  claims.set(uploadId, () => {})
  return new Promise(answer => {
    navigator.locks.request(claimName(uploadId), { ifAvailable: true }, lock => {
      if (lock && claims.has(uploadId)) {
        answer('ours')
        return new Promise<void>(release => { claims.set(uploadId, release) })
      }
      if (!lock) claims.delete(uploadId)
      answer('elsewhere')
    }).catch(() => {
      // Nothing is held, so the next time it is asked for again.
      claims.delete(uploadId)
      answer('unknown')
    })
  })
}
function forget({ uploadId }: AddRow): void {
  if (!uploadId) return
  if (owner) try { localStorage.removeItem(scopedUserStorageKey('add-material', owner, uploadId)) } catch { /* It was not stored either. */ }
  claims.get(uploadId)?.()
  claims.delete(uploadId)
}

/** Takes up what an earlier page of this person began, unless another tab has it. Where nobody can say, the person does. */
async function restore(userId: string): Promise<void> {
  if (owner === userId) return
  owner = userId
  const { signal } = session, prefix = scopedUserStorageKey('add-material', userId, ''), noted: Noted[] = []
  try {
    for (const key of Object.keys(localStorage).filter(name => name.startsWith(prefix))) {
      try { noted.push(JSON.parse(localStorage.getItem(key)!) as Noted) } catch { localStorage.removeItem(key) }
    }
  } catch { return }
  const claimed = await Promise.all(noted.filter(({ uploadId }) => !rows.some(row => row.uploadId === uploadId))
    .map(async entry => ({ entry, whose: await claim(entry.uploadId) })))
  if (signal.aborted) return
  const found = claimed.filter(({ whose }) => whose !== 'elsewhere').map(({ entry: { uploadId, ...entry }, whose }): AddRow => ({
    ...blank(), ...entry, uploadId,
    ...(whose === 'ours' ? { phase: 'fetching' } : { phase: 'failed', failure: { code: 'earlier_page', message: 'earlier_page', lost: false } }),
  }))
  if (!found.length) return
  changed([...rows, ...found])
  for (const row of found) if (row.phase === 'fetching') void advance(row.id)
}

const blank = () => ({
  id: crypto.randomUUID(), phase: 'chosen' as const, uploadId: null, sent: 0, checking: false, matches: [], decision: null, asked: null, failure: null, result: null,
})

/* One row, from its beginning to its place. */

const options = (row: AddRow) => ({ spaceId: row.place.spaceId, signal: session.signal })
const waiting = (state: FileUploadState) => ['receiving', 'verifying', 'received'].includes(state.state)
const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) })

/** Whether a request got no answer that says no. */
const unclear = (error: unknown) => commandOutcomeUnknown(error) && !['instance_storage_full', 'file_store_unavailable'].includes(refusalCode(error) ?? '')

function fail(id: string, error: unknown): void {
  if (session.signal.aborted) return
  change(id, { phase: 'failed', failure: { code: refusalCode(error), message: errMsg(error), lost: !(error instanceof ApiRequestError) } })
}

/** Runs one command for a row; a lost answer is asked for with the same key the next time. */
async function command<T>(name: string, run: (key: string) => Promise<T>): Promise<T> {
  const key = unanswered.get(name) ?? crypto.randomUUID()
  unanswered.set(name, key)
  try {
    const result = await run(key)
    unanswered.delete(name)
    return result
  } catch (error) {
    if (!unclear(error)) unanswered.delete(name)
    throw error
  }
}

function finish(id: string, receipt: FileReceipt | null, how: NonNullable<AddRow['result']>['how'], path = receipt?.open_path ?? null): void {
  const row = find(id)
  if (!row) return
  forget(row)
  change(id, { phase: 'done', failure: null, matches: [], asked: null, result: { path, how } })
  if (row.origin.kind !== 'file') return
  if (receipt) tabUploads.saved(id, receipt); else tabUploads.forget(id)
}

const customTitle = (row: AddRow) => row.title.trim() && row.title.trim() !== row.name ? row.title.trim() : undefined

let turn: Promise<unknown> = Promise.resolve()
/** One after another, so that each file is compared with those placed before it. */
const inTurn = (work: () => Promise<void>): Promise<void> => {
  const mine = turn.then(work, work)
  turn = mine
  return mine
}

async function place(id: string, resolution: FileResolution): Promise<void> {
  const row = find(id)
  if (!row?.uploadId) return
  const { uploadId } = row
  change(id, { phase: 'placing', failure: null })
  try {
    finish(id, await command(`${id}:place`, key => commandReceipt('file.upload.commit', {
      upload_id: uploadId, target: row.target, title: resolution.kind === 'new_file' ? customTitle(row) : undefined, resolution,
    }, key, options(row))), resolution.kind)
  } catch (error) {
    // The answer may be lost, or the server gave an import its place first.
    const state = await uploadState(uploadId, options(row)).catch(() => null)
    if (state && (state.receipt || state.state === 'committed')) return finish(id, state.receipt, resolution.kind)
    // After a refusal the file is compared again, and the person can answer otherwise.
    change(id, { asked: unclear(error) || refusalCode(error) === 'operation_conflict' ? resolution : null })
    fail(id, error)
  }
}

/** What to propose for a file that is there already, or whose name is. */
const proposal = (matches: readonly FileMatch[]): Decision => {
  const same = matches.find(match => match.relation === 'same_content')
  return same ? { kind: 'use_existing', use: same.use } : { kind: 'new_file' }
}

/** A place in Reading takes PDFs only, also as the new version of a Project's document that is shown there too. */
const versionable = ({ origin }: AddRow) => (match: FileMatch) => match.relation === 'same_name' && match.can_version
  && (origin.kind !== 'file' || origin.pdf || match.uses.every(({ use }) => use.kind !== 'source_item'))
/** What the person can answer for a file with these matches: the one that holds the same content, and those it may be a new version of. */
export const answers = (row: AddRow, matches: readonly FileMatch[] = row.matches) => ({
  use_existing: matches.filter(match => match.relation === 'same_content').slice(0, 1), new_version: matches.filter(versionable(row)),
})

/** Whether an earlier answer is still one that `DecideStep` would offer. */
const offers = (row: AddRow, matches: readonly FileMatch[], decision: Decision) => !('use' in decision)
  || answers(row, matches)[decision.kind].some(({ use }) => use.kind === decision.use.kind && use.id === decision.use.id)

/** Compares a file that arrived with what is there. True when it now waits for the person, whose earlier answer stays while it still fits. */
async function compare(id: string): Promise<boolean> {
  const row = find(id)
  if (!row?.uploadId) return false
  const { uploads } = completedCommandData(await queryOperation('file.upload.matches', { upload_ids: [row.uploadId], target: row.target }, options(row)))
  const found = uploads.find(upload => upload.upload_id === row.uploadId)
  if (!found) throw new Error('The comparison gave no answer')
  const { matches } = found, { decision } = row
  if (matches.length) change(id, { phase: 'deciding', matches, decision: decision && offers(row, matches, decision) ? decision : proposal(matches), failure: null })
  return matches.length > 0
}

const settle = (id: string) => inTurn(async () => {
  if (!find(id)) return
  change(id, { phase: 'placing' })
  try {
    if (!await compare(id)) await place(id, { kind: 'new_file' })
  } catch (error) { fail(id, error) }
})

/** Sends a file, or goes on sending it. */
async function send(id: string): Promise<void> {
  const row = find(id)
  if (row?.origin.kind !== 'file' || !row.origin.file) return
  change(id, { phase: 'sending', failure: null })
  try {
    const { file } = row.origin
    const state = await command(id, begin => receiveFromTab({
      key: id, begin, file, target: row.target, spaceId: row.place.spaceId, resume: row.uploadId ?? undefined, again: () => batch.retry(id),
    }))
    change(id, { uploadId: state.upload_id })
    if (state.receipt) finish(id, state.receipt, 'new_file'); else void settle(id)
  } catch (error) {
    if (find(id)?.phase === 'sending') fail(id, error)
  } finally {
    pump()
  }
}

function pump(): void {
  let free = SENDING_AT_ONCE - rows.filter(row => row.phase === 'sending').length
  for (const row of rows) {
    if (free <= 0) return
    if (row.phase !== 'queued') continue
    free--
    void send(row.id)
  }
}

/** Asks the server for something that it brings itself. */
async function begin(id: string): Promise<void> {
  const row = find(id)
  if (!row) return
  const { origin, target } = row, title = customTitle(row)
  // What is in this Space already gets its place at once, and that cannot be called back.
  change(id, { phase: origin.kind === 'existing' && origin.spaceId === row.place.spaceId ? 'placing' : 'fetching', failure: null })
  try {
    if (origin.kind === 'existing' && origin.spaceId === row.place.spaceId) {
      return finish(id, await command(id, key => commandReceipt('file.add', { file_id: origin.fileId, target }, key, options(row))), 'new_file')
    }
    if (origin.kind === 'file') return
    const begun = await command(id, key => origin.kind === 'existing'
      ? fileStorageApi.copyToSpace({ file_id: origin.fileId, target_space_id: row.place.spaceId, target: target as Extract<FileTarget, { project_id: string }> }, key)
      : commandReceipt('file.import', { from: origin.kind === 'url' ? { url: origin.url } : { artifact_id: origin.artifactId }, target, ...(title ? { title } : {}) }, key, options(row)))
    if (!find(id)) return void cancelUpload(row, begun.upload_id).catch(() => {})
    change(id, { uploadId: begun.upload_id })
    await follow(id)
  } catch (error) { fail(id, error) }
}

/** Follows what the server brings, until it has its place or needs an answer. */
async function follow(id: string): Promise<void> {
  const { signal } = session
  for (let idle = 0, vain = 0; ; ) {
    const row = find(id)
    if (signal.aborted || !row?.uploadId || row.phase !== 'fetching') return
    let state: FileUploadState
    try {
      state = await uploadState(row.uploadId, options(row))
    } catch (error) {
      if (unclear(error)) { await pause(POLL_MS * 2); continue }
      return fail(id, error)
    }
    if (state.receipt || state.state === 'committed') return finish(id, state.receipt, 'new_file')
    if (!waiting(state)) return ended(id, state)
    change(id, {
      sent: state.received_bytes, size: state.byte_size, checking: state.state !== 'receiving',
      ...(row.origin.kind === 'url' ? { name: state.file_name, title: row.title === row.name ? state.file_name : row.title } : {}),
    })
    if (state.state === 'received' && row.origin.kind !== 'existing') {
      let decided = false
      try {
        await inTurn(async () => { decided = await compare(id) })
      } catch (error) {
        // Without an answer nobody knows whether something is there, so the file gets no place.
        if (!unclear(error) || ++vain >= COMPARED_IN_VAIN) return fail(id, error)
        await pause(POLL_MS * 2 ** vain)
        continue
      }
      if (decided) return
      vain = 0
      // What the file was compared with may be gone since the server left it to the person.
      if (++idle > LEFT_TO_SERVER) return inTurn(() => place(id, { kind: 'new_file' }))
    }
    await pause(POLL_MS * Math.max(1, rows.filter(other => other.phase === 'fetching').length / 5))
  }
}

function ended(id: string, state: FileUploadState): void {
  const row = find(id)
  if (!row) return
  const code = state.failure_code ?? 'ended'
  if (row.origin.kind === 'url' && code === 'link_not_pdf') return void savePage(id)
  change(id, { uploadId: null, phase: 'failed', failure: { code, message: code, lost: false } })
}

/** Keeps what is at an address as a web page, which Reading then prepares for reading. */
async function savePage(id: string): Promise<void> {
  const row = find(id)
  if (row?.origin.kind !== 'url') return
  const { origin: { url }, place: { projectId }, target } = row
  // From here on another attempt saves the page, and fetches nothing again.
  // The name of a PDF that was not there says nothing of the page.
  change(id, { origin: { ...row.origin, page: true }, uploadId: null, phase: 'placing', failure: null, name: url, title: customTitle(row) ?? url, size: null })
  try {
    const item = await command(`${id}:page`, key => sourcesApi.createManualUrl({
      url, title: customTitle(row), queue_content: false,
      ...(projectId ? { project_id: projectId, visibility: target.kind === 'reading' && target.project_id !== null ? target.visibility : 'private' as const } : {}),
    }, options(row), key))
    // The page is saved. Its reader shows, and can start again, what goes wrong with its text.
    await sourcesApi.prepareMaterial(item.id, {}, { spaceId: item.space_id, signal: session.signal }).catch(() => {})
    finish(id, null, 'page', readingHref({ source_item_id: item.id, reader_origin: projectId ? 'project' : 'library' }, projectId ?? undefined))
  } catch (error) { fail(id, error) }
}

/** Goes on with a row from what the server says of it. */
async function advance(id: string): Promise<void> {
  const row = find(id)
  if (!row) return
  const { origin, uploadId, asked } = row
  if (uploadId && asked) {
    change(id, { phase: 'placing', failure: null })
    return inTurn(() => place(id, asked))
  }
  if (origin.kind === 'url' && origin.page) return savePage(id)
  if (origin.kind === 'file' && origin.file) {
    change(id, { phase: 'queued', failure: null })
    return pump()
  }
  if (!uploadId) return begin(id)
  change(id, { phase: 'fetching', failure: null })
  if (origin.kind !== 'file') return follow(id)
  try {
    let state = await uploadState(uploadId, options(row))
    for (; state.state === 'verifying'; state = await uploadState(uploadId, options(row))) {
      change(id, { checking: true, sent: state.received_bytes })
      await pause(POLL_MS)
    }
    if (state.receipt || state.state === 'committed') finish(id, state.receipt, 'new_file')
    else if (state.state === 'received') void settle(id)
    else if (state.state === 'receiving') change(id, { phase: 'interrupted', sent: state.received_bytes, checking: false })
    else drop(id)
  } catch (error) {
    if ((error as { status?: number }).status === 404) drop(id); else fail(id, error)
  }
}

function drop(id: string): void {
  const row = find(id)
  if (!row) return
  forget(row)
  unanswered.delete(id)
  unanswered.delete(`${id}:page`)
  unanswered.delete(`${id}:place`)
  changed(rows.filter(other => other.id !== id))
}

const cancelUpload = (row: AddRow, uploadId: string) => commandReceipt('file.upload.cancel', { upload_id: uploadId }, crypto.randomUUID(), options(row))

/** Ends the upload of a file that was taken off the list while it began. When its id was lost on the way, the same key asks for it. */
async function takeBack({ row, key }: { row: AddRow; key: string | undefined }, uploadId: string | null, error: unknown): Promise<void> {
  try {
    if (!uploadId && (!key || !row.size || !unclear(error))) return
    await cancelUpload(row, uploadId ?? (await commandReceipt('file.upload.begin', { file_name: row.name, byte_size: row.size!, target: row.target }, key!, options(row))).upload_id)
  } catch { /* What the server still holds ends by itself. */ }
}

// Progress of the files that this tab sends, and the address that each upload gets.
tabUploads.subscribe(() => {
  for (const { key, uploadId, state, sent, error } of tabUploads.current()) {
    const dropped = cancelled.get(key)
    if (dropped) {
      if (!uploadId && !error) continue
      cancelled.delete(key)
      queueMicrotask(() => { tabUploads.stop(key); void takeBack(dropped, uploadId, error) })
      continue
    }
    const row = find(key), checking = state?.state === 'verifying'
    if (row?.phase === 'sending' && (row.sent !== sent || row.checking !== checking || uploadId && row.uploadId !== uploadId)) change(key, { sent, checking, uploadId: uploadId ?? row.uploadId })
  }
})

if (typeof window !== 'undefined') window.addEventListener('online', () => {
  for (const row of rows) if (row.phase === 'failed' && row.failure?.lost) void advance(row.id)
})

/** Why a chosen file is not sent. */
export type Blocked = 'empty' | 'not_pdf' | 'quota'
/** The chosen files that cannot be added, and how much space the others leave. `free` is null while nobody knows. */
export function capacity(all: readonly AddRow[], used: Usage | null): { blocked: ReadonlyMap<string, Blocked>; free: number | null } {
  const blocked = new Map<string, Blocked>()
  let free = used && used.quota_bytes - used.used_bytes - used.reserved_bytes
  // The server counts a file from the moment it has an address. What it was not asked about since is counted here.
  for (const row of all) if (free !== null && (row.uploadId ? !used!.counted.has(row.uploadId) : row.phase === 'queued' || row.phase === 'sending')) free -= row.size ?? 0
  const before = free
  for (const row of all) {
    if (row.phase !== 'chosen' || row.origin.kind !== 'file') continue
    if (!row.size) blocked.set(row.id, 'empty')
    else if (!row.origin.pdf && !row.place.projectId) blocked.set(row.id, 'not_pdf')
    else if (free !== null && row.size > free) blocked.set(row.id, 'quota')
    else if (free !== null) free -= row.size
  }
  return { blocked, free: before }
}

const readingTarget = ({ projectId }: AddPlace, visibility: Visibility): FileTarget =>
  projectId ? { kind: 'reading', project_id: projectId, visibility } : { kind: 'reading', project_id: null }

export const batch = {
  current: () => snapshot,
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  },
  restore,

  /** Asks how much space the person has. What cannot be asked is left to the server's own check. */
  async refreshUsage(): Promise<void> {
    const { signal } = session, counted = new Set(rows.flatMap(row => row.uploadId ?? []))
    const found = await fileStorageApi.usage({ view: 'files' }, { signal }).catch(() => null)
    if (signal.aborted || !found) return
    usage = { ...found, counted }
    changed(rows)
  },

  /** Puts files on the list, or goes on with uploads that broke off. Says how many are no files, and how many were there already. */
  async choose(where: AddPlace, files: readonly File[]): Promise<{ unreadable: number; repeated: number }> {
    const { signal } = session
    let unreadable = 0, repeated = 0
    const read = await Promise.all(files.map(async file => ({ file, pdf: await startsAsPdf(file).catch(() => null) })))
    if (signal.aborted) return { unreadable: 0, repeated: 0 }
    for (const { file, pdf } of read) {
      if (pdf === null) { unreadable++; continue }
      const same = rows.find(({ origin, place: at, name, phase }) => origin.kind === 'file' && phase !== 'done' && samePlace(at, where)
        && name === file.name && origin.size === file.size && origin.lastModified === file.lastModified)
      if (same) {
        if (same.origin.kind !== 'file' || same.origin.file) { repeated++; continue }
        change(same.id, { origin: { ...same.origin, file }, phase: 'queued', failure: null })
        continue
      }
      changed([...rows, {
        ...blank(), place: where, origin: { kind: 'file', file, size: file.size, lastModified: file.lastModified, pdf },
        target: readingTarget(where, 'private'), name: file.name, title: file.name, size: file.size,
      }])
    }
    pump()
    return { unreadable, repeated }
  },

  /** Sends the chosen files that fit. In a Project, a file that is no PDF becomes one of its documents. */
  async start(where: AddPlace, visibility: Visibility): Promise<void> {
    const { signal } = session
    await batch.refreshUsage()
    if (signal.aborted) return
    const { blocked } = capacity(rows, usage)
    for (const row of rows.filter(each => each.phase === 'chosen' && samePlace(each.place, where) && !blocked.has(each.id))) {
      const document = row.origin.kind === 'file' && !row.origin.pdf && where.projectId
      change(row.id, { phase: 'queued', target: document ? { kind: 'project_document', project_id: document } : readingTarget(where, visibility) })
    }
    pump()
  },

  addLink(where: AddPlace, visibility: Visibility, url: string, title: string): void {
    const row: AddRow = { ...blank(), place: where, origin: { kind: 'url', url }, target: readingTarget(where, visibility), name: url, title: title.trim() || url, size: null }
    changed([...rows, row])
    void begin(row.id)
  },

  addPicks(where: AddPlace, visibility: Visibility, picks: readonly Pick[]): void {
    const added = picks.map(({ name, size, ...origin }): AddRow => ({ ...blank(), place: where, origin, target: readingTarget(where, visibility), name, title: name, size }))
    changed([...rows, ...added])
    for (const row of added) void begin(row.id)
  },

  rename: (id: string, title: string) => change(id, { title }),
  decide: (id: string, decision: Decision) => change(id, { decision }),

  /** Carries out the person's answers, one after another. */
  async resolve(where: AddPlace): Promise<void> {
    const answered = rows.filter(row => row.phase === 'deciding' && row.decision && samePlace(row.place, where))
    for (const row of answered) change(row.id, { phase: 'placing' })
    await Promise.all(answered.map(({ id, decision }) => decision!.kind === 'skip' ? batch.cancel(id) : inTurn(() => place(id, decision as FileResolution))))
  },

  retry(id: string): void {
    if (find(id)?.phase === 'failed') void advance(id)
  },
  savePage: (id: string) => void savePage(id),

  /** Takes a row away, and what the server holds of it. One that got its place in the meantime says so instead. */
  async cancel(id: string): Promise<void> {
    const row = find(id)
    if (!row) return
    if (row.origin.kind === 'file' && row.phase === 'sending' && !row.uploadId) {
      // Its address is still on the way; the upload ends as soon as it is known.
      cancelled.set(id, { row, key: unanswered.get(id) })
      return drop(id)
    }
    if (!row.uploadId) {
      if (row.origin.kind === 'file') tabUploads.stop(id)
      return drop(id)
    }
    change(id, { phase: 'placing', failure: null })
    if (row.origin.kind === 'file') tabUploads.stop(id)
    try {
      await cancelUpload(row, row.uploadId)
      drop(id)
    } catch (error) {
      const state = await uploadState(row.uploadId, options(row)).catch((reason: unknown) => (reason as { status?: number }).status === 404 ? null : undefined)
      if (state === null || state && !waiting(state) && !state.receipt) drop(id)
      else if (state?.receipt) finish(id, state.receipt, 'new_file')
      else fail(id, error)
    } finally {
      pump()
    }
  },

  /** Clears what is done, once nobody looks at it any more. */
  tidy(where: AddPlace): void {
    if (rows.some(row => row.phase === 'done' && samePlace(row.place, where))) changed(rows.filter(row => row.phase !== 'done' || !samePlace(row.place, where)))
  },
}
