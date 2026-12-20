/** Also the `knowledge_ui.offline.*` message shown for it. */
export type StorageFailure = 'quota' | 'startup' | 'failed'

/**
 * A failure from the device store or its offline resources. `message` carries
 * only Rainver's own wording; the engine's raw error stays in the worker.
 */
export class NotesStorageError extends Error {
  constructor(readonly failure: StorageFailure, message = 'Offline Notes storage failed') {
    super(message)
    this.name = 'NotesStorageError'
  }
}

/**
 * The browser reports exhausted space by name. Wording alone proves nothing.
 * vite.config.ts also writes this function into the service worker, so it
 * must not refer to anything outside its own body.
 */
export function isQuotaError(error: unknown) {
  const name = (error as { name?: unknown } | null | undefined)?.name
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED'
}

export function storageFailure(error: unknown): StorageFailure {
  if (error instanceof NotesStorageError) return error.failure
  return isQuotaError(error) ? 'quota' : 'failed'
}

/**
 * Set when the device itself stopped a step: it is full, or storage did not
 * start. Nothing was saved and no other change got in the way.
 */
export function deviceFailure(error: unknown) {
  const failure = storageFailure(error)
  return failure === 'failed' ? undefined : failure
}
