import init, { type SAHPoolUtil } from '@sqlite.org/sqlite-wasm'
import wasmUrl from '@sqlite.org/sqlite-wasm/sqlite3.wasm?url'
import type { LocalNote } from './engine'
import { isQuotaError, NotesStorageError } from './storageFailure'
import type { Command, DraftVersion, IsolatedCounts, Reply } from './store'

let pool: SAHPoolUtil | undefined
const POOL_FILES = 6
// The library remembers a failed installation unless told otherwise, but the
// space or file access it lacked can be back on the next command. The package
// declaration omits that documented option.
const POOL = { name: 'rainver-notes', preserveOnInitFailure: true, forceReinitIfPreviouslyFailed: true }
// Vite emits the WASM as an asset. The package declaration omits the
// Emscripten loader option that the browser bundle accepts. A failure here
// lasts as long as this worker; the store replaces a worker that reports it.
const load = init as (options: { locateFile: () => string }) => ReturnType<typeof init>
const sqlite = load({ locateFile: () => wasmUrl })

// SQLite's VFS turns every failed file operation into SQLITE_IOERR. Only the
// file handle knows the disk is full: it throws QuotaExceededError, writes
// fewer bytes, or (Chromium) returns its no-space file error as a uint32.
const SQLITE_FULL = 13
const CHROMIUM_NO_SPACE = -8
let full = false
type Handle = Record<'write' | 'truncate' | 'flush', (...args: unknown[]) => number | void>
const handle = (globalThis as { FileSystemSyncAccessHandle?: { prototype: Handle } }).FileSystemSyncAccessHandle?.prototype
for (const method of ['write', 'truncate', 'flush'] as const) {
  const original = handle?.[method]
  if (!handle || !original) continue
  handle[method] = function (this: Handle, ...args) {
    try {
      const result = original.apply(this, args)
      if (method === 'write') {
        const written = Number(result) | 0
        if (written === CHROMIUM_NO_SPACE || (written >= 0 && written < (args[0] as ArrayBufferView).byteLength)) full = true
      }
      return result
    } catch (error) {
      if (isQuotaError(error)) full = true
      throw error
    }
  }
}

// Callers recognize these refusals by their wording.
const refuse = (message: string) => new NotesStorageError('failed', message)

// The raw error can quote SQL or browser internals. Keep it on this device's
// console and post only the kind of failure.
function classify(error: unknown, stage: 'startup' | 'failed') {
  if (error instanceof NotesStorageError) return error
  console.warn('Offline Notes storage:', error)
  return new NotesStorageError(full || isQuotaError(error) || (error as { resultCode?: number }).resultCode === SQLITE_FULL
    ? 'quota' : stage)
}

// The lock covers the lifetime of the actual file handles, including VFS
// initialization. No OPFS handle or DB transaction spans a network await.
async function run({ scope, key, expected, value, method }: Command) {
  const lib = await sqlite.catch((error: unknown) => { throw classify(error, 'startup') })
  return navigator.locks.request('rainver-notes-sqlite', async () => {
    full = false
    try {
      if (pool) await pool.unpauseVfs()
      else pool = await lib.installOpfsSAHPoolVfs(POOL)
      // Space can run out while the pool creates its files. Later starts only
      // reopen what exists, too few for a database and its journal.
      await pool.reserveMinimumCapacity(POOL_FILES)
    } catch (error) {
      pool?.pauseVfs()
      throw classify(error, 'startup')
    }
    try {
      const db = new pool.OpfsSAHPoolDb('/notes.db')
      try {
        db.exec(`PRAGMA synchronous=FULL;
          PRAGMA secure_delete=ON;
          CREATE TABLE IF NOT EXISTS records (
            scope TEXT NOT NULL, key TEXT NOT NULL, revision TEXT NOT NULL, value TEXT NOT NULL,
            PRIMARY KEY(scope,key)
          ) WITHOUT ROWID`)
        if (method === 'revoke') {
          db.transaction(() => {
            db.exec('DELETE FROM records WHERE scope=?', { bind: [scope] })
            db.exec("INSERT INTO records VALUES(?,'@revoked','revoked','null')", { bind: [scope] })
          })
          return
        }
        if (db.selectValue("SELECT 1 FROM records WHERE scope=? AND key='@revoked'", [scope]))
          throw refuse('Device trust revoked')
        if (method === 'keys') return db.selectValues('SELECT key FROM records WHERE scope=?', [scope])
        const bind = [scope, key]
        const revision = db.selectValue('SELECT revision FROM records WHERE scope=? AND key=?', bind)
        const read = <T>(name: string): T | undefined => {
          const json = db.selectValue('SELECT value FROM records WHERE scope=? AND key=?', [scope, name])
          return typeof json === 'string' ? JSON.parse(json) as T : undefined
        }
        const write = (name: string, data: unknown) => {
          const next = crypto.randomUUID()
          db.exec('INSERT OR REPLACE INTO records VALUES(?,?,?,?)', {
            bind: [scope, name, next, JSON.stringify(data)],
          })
          return next
        }
        if (key.startsWith('@draft:') && (method === 'get' || method === 'retain')) {
          const noteId = key.split(':', 3)[1]!
          const note = read<LocalNote>(noteId)
          const unavailable = !note || note.conflict === 'unavailable'
          if (method === 'get' && unavailable) return null
          if (method === 'retain' && (unavailable || note?.accessEpoch !== expected))
            throw refuse('Note access changed')
        }
        if (method === 'get') return revision ? { revision, value: read(key) } : null
        if (method === 'quarantine') {
          const row = read<LocalNote>(key)
          if (!row) return
          if (row.queue[0]?.intent.kind === 'create') return 'create'
          if (expected) {
            if (row.conflict !== 'unavailable' && row.queue[0]?.operation === expected)
              write(key, { queue: row.queue, conflict: 'unavailable', rejection: value ?? row.rejection, accessEpoch: row.accessEpoch })
            return
          }
          if (row.quarantineCleared) return
          // Strip Note and attachment bytes and every editor's recovery in
          // the same transaction. The remaining counts carry no content.
          db.transaction(() => {
            const prefix = '@draft:' + key + ':'
            const drafts = Number(db.selectValue('SELECT count(*) FROM records WHERE scope=? AND substr(key,1,?)=?',
              [scope, prefix.length, prefix]))
            const counts = read<IsolatedCounts>('@isolated') ?? { notes: 0, drafts: 0, attachments: 0, operations: 0 }
            counts.notes += 1
            counts.drafts += drafts
            counts.attachments += Object.keys(row.downloads ?? {}).length + row.queue.filter(job => job.intent.kind === 'upload').length
            counts.operations += row.queue.length
            write('@isolated', counts)
            db.exec('DELETE FROM records WHERE scope=? AND substr(key,1,?)=?', { bind: [scope, prefix.length, prefix] })
            write(key, { queue: [], conflict: 'unavailable', quarantineCleared: true, accessEpoch: crypto.randomUUID() })
          })
          return 'removed'
        }
        if (method !== 'retain' && (revision ?? null) !== expected) throw refuse('Stale local revision')
        if (method === 'reviewDrafts') {
          const { drafts, replacement } = value as { drafts: DraftVersion[]; replacement?: LocalNote }
          const prefix = '@draft:' + key + ':'
          const matches = db.selectObjects('SELECT key, revision FROM records WHERE scope=? AND substr(key,1,?)=?',
            [scope, prefix.length, prefix])
          if ((!replacement && matches.length !== drafts.length) ||
              drafts.some(draft => !matches.some(row => row.key === draft.key && row.revision === draft.revision)))
            throw refuse('Stale local revision')
          db.transaction(() => {
            for (const draft of drafts)
              db.exec('DELETE FROM records WHERE scope=? AND key=?', { bind: [scope, draft.key] })
            if (replacement) write(key, replacement)
            else db.exec('DELETE FROM records WHERE scope=? AND key=?', { bind })
          })
          return
        }
        if (method === 'finishFolderDelete') {
          const { queue, folder, placements } = value as { queue: unknown; folder: string; placements: Record<string, string[]> }
          db.transaction(() => {
            for (const [note, operations] of Object.entries(placements)) {
              const row = read<LocalNote>(note)
              if (!row || row.conflict || row.rejection) continue
              const targetsFolder = (job: LocalNote['queue'][number]) =>
                (job.intent.kind === 'place' || job.intent.kind === 'remove') && job.intent.folder === folder
              if (row.queue.some(job => targetsFolder(job) && (job.sent || job.reviewed))) continue
              const pending = row.queue.filter(job => !targetsFolder(job) || !operations.includes(job.operation))
              if (pending.length !== row.queue.length) write(note, { ...row, queue: pending })
            }
            write(key, queue)
          })
          return
        }
        if (value === undefined) {
          db.exec('DELETE FROM records WHERE scope=? AND key=?', { bind })
          return
        }
        return write(key, value)
      } finally {
        db.close()
      }
    } catch (error) {
      throw classify(error, 'failed')
    } finally {
      pool.pauseVfs()
    }
  })
}

self.onmessage = async ({ data }: MessageEvent<Command>) => {
  let reply: Reply
  try {
    reply = { id: data.id, value: await run(data) }
  } catch (error) {
    const { failure, message } = classify(error, 'failed')
    reply = { id: data.id, error: { failure, message } }
  }
  self.postMessage(reply)
}
