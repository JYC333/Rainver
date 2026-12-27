import { FILE_UPLOAD_CHUNK_BYTES, type FileReceipt, type FileTarget, type FileUploadState } from '@rainver/protocol'
import { Upload, type DetailedError } from 'tus-js-client'
import { commandReceipt } from './operations'
import {
  ACCOUNT_SWITCHED_HEADER, accountHeaders, accountStreamsSignal, ApiRequestError, BASE, get, noteAccountSwitched, requestSessionCheck, _spaceId, type RequestOptions,
} from './transport'
import { mergeAbortSignals } from '../lib/mergeAbortSignals'
import { sessionEpoch } from '../lib/sessionResidue'

/** Waits between attempts that made no progress. Together longer than the server lets one writer hold an upload. */
const RETRY_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]
const POLL_MS = 500
const VERIFY_LIMIT_MS = 10 * 60_000

const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason)
  const stop = () => { clearTimeout(timer); reject(signal!.reason) }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve() }, ms)
  signal?.addEventListener('abort', stop, { once: true })
})

export interface UploadOptions extends RequestOptions {
  /** Told the id of the upload as soon as it has one, before the server is asked for anything else. */
  onBegun?: (uploadId: string) => void
  /** Told each time the server says what it holds. */
  onState?: (state: FileUploadState) => void
  /** Told how much of the file has left this browser, more often than the server says what it holds. */
  onSent?: (bytes: number) => void
}

/** What the server holds, asked once. */
export const uploadState = (uploadId: string, options: RequestOptions = {}) =>
  get<FileUploadState>(`/files/uploads/${encodeURIComponent(uploadId)}`, options)

/** What the server holds, asked again while it cannot be reached. */
async function stateOf(uploadId: string, options: UploadOptions): Promise<FileUploadState> {
  for (let misses = 0; ; misses++) {
    try {
      const state = await uploadState(uploadId, options)
      options.onState?.(state)
      return state
    } catch (error) {
      if (options.signal?.aborted || !passing(error) || misses === RETRY_MS.length) throw error
      await pause(RETRY_MS[misses]!, options.signal)
    }
  }
}

/**
 * Sends what the server does not hold yet. tus-js-client asks how much that is, sends the rest in parts and goes on after a
 * broken connection from what arrived. The upload has its address already, so it never creates one.
 */
async function sendBytes(uploadId: string, file: File, chunkSize: number, options: UploadOptions): Promise<void> {
  const startedIn = sessionEpoch(), signal = mergeAbortSignals(options.signal, accountStreamsSignal())!
  signal.throwIfAborted()
  let stop = () => {}
  try {
    await new Promise<void>((resolve, reject) => {
      const upload = new Upload(file, {
        uploadUrl: `${BASE}/files/uploads/${encodeURIComponent(uploadId)}`, uploadSize: file.size, chunkSize,
        retryDelays: RETRY_MS, storeFingerprintForResuming: false,
        // Each request names the account and the Space as they are then.
        onBeforeRequest: async request => {
          // A file that was changed or removed on this device cannot be read any more, and fails like a lost connection.
          await file.slice(0, 1).arrayBuffer()
          for (const [name, value] of Object.entries({ ...accountHeaders(), 'X-Rainver-Space-Id': options.spaceId ?? _spaceId })) request.setHeader(name, value)
        },
        onShouldRetry: error => !signal.aborted && !ofThisDevice(error) && passing(refusalOf(error)),
        onProgress: sent => options.onSent?.(sent),
        onSuccess: () => resolve(),
        onError: error => {
          const response = 'originalResponse' in error ? error.originalResponse : null
          if (response?.getStatus() === 401 && !signal.aborted) requestSessionCheck(startedIn)
          if (response) noteAccountSwitched(response.getStatus(), response.getHeader(ACCOUNT_SWITCHED_HEADER) ?? null, startedIn, signal)
          reject(ofThisDevice(error) ? new ApiRequestError('The file changed on this device', 0, 'file_changed') : refusalOf(error))
        },
      })
      stop = () => { void upload.abort(); reject(signal.reason) }
      signal.addEventListener('abort', stop, { once: true })
      upload.start()
    })
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

/** Whether sending failed before anything left: the file cannot be read, or is not as large as it was. A lost connection is told by an event, not an error. */
const ofThisDevice = (error: Error | DetailedError) => 'causingError' in error && error.causingError instanceof Error

/** What the server refused, as every other request tells it. An error without a refusal is a lost connection. */
function refusalOf(error: Error | DetailedError): Error {
  const response = 'originalResponse' in error ? error.originalResponse : null, status = response?.getStatus() ?? 0
  if (!response || status < 400) return error
  const switched = status === 409 && response.getHeader(ACCOUNT_SWITCHED_HEADER)
  let code: unknown
  try { code = (JSON.parse(response.getBody()) as { code?: unknown } | null)?.code } catch { /* An answer to HEAD has no body. */ }
  return new ApiRequestError(`Upload interrupted (${status})`, status, switched ? 'account_switched' : typeof code === 'string' ? code : undefined)
}

/** Whether another attempt may succeed, from what the server holds then. */
const passing = (error: unknown) => !(error instanceof ApiRequestError) || error.status >= 500 && error.status !== 507
  || error.status === 423 || error.status === 409 && error.code !== 'account_switched'

const ended = (state: FileUploadState) => new ApiRequestError(`The upload ended: ${state.failure_code ?? state.state}`, 409, state.failure_code ?? undefined)

const open = (state: FileUploadState) => ['receiving', 'verifying', 'received'].includes(state.state)

/**
 * Sends a file until the server has checked it: it then waits as `received` for its place, or has one already. The same
 * `key` for the same file goes on where an earlier call stopped, and so does `resume`, the id of an upload that this
 * file was being sent to before the page was loaded again.
 */
export async function sendFile(file: File, target: FileTarget, key: string, options: UploadOptions & { resume?: string }): Promise<FileUploadState> {
  const gone = (error: unknown) => {
    if (error instanceof ApiRequestError && error.status === 404) return null
    throw error
  }
  const begin = async (beginKey: string) => {
    const begun = await commandReceipt('file.upload.begin', { file_name: file.name, byte_size: file.size, target }, beginKey, options)
    options.onBegun?.(begun.upload_id)
    return { chunk: begun.chunk_bytes, state: await stateOf(begun.upload_id, options).catch(gone) }
  }
  let chunk = FILE_UPLOAD_CHUNK_BYTES, state = options.resume ? await stateOf(options.resume, options).catch(gone) : null
  if (!state) ({ chunk, state } = await begin(key))
  if (!state || !open(state) && !state.receipt) ({ chunk, state } = await begin(crypto.randomUUID()))
  if (!state) throw new ApiRequestError('The upload is gone', 404)
  if (state.receipt) return state

  const id = state.upload_id
  if (state.state === 'receiving' && state.received_bytes < file.size) {
    await sendBytes(id, file, chunk, options).catch((error: unknown) => {
      // An upload that ended takes no bytes any more; its state says why.
      if (!(error instanceof ApiRequestError && error.status === 404)) throw error
    })
    state = await stateOf(id, options)
  }
  for (const until = Date.now() + VERIFY_LIMIT_MS; state.state === 'receiving' || state.state === 'verifying'; state = await stateOf(id, options)) {
    if (Date.now() > until) throw new ApiRequestError('The upload is still being checked', 503)
    await pause(POLL_MS, options.signal)
  }
  if (state.state !== 'received' && !state.receipt) throw ended(state)
  return state
}

/** Sends a file and gives it its place as a new file, with one key for the whole of it. */
export async function uploadFile(file: File, target: FileTarget, key: string, options: UploadOptions): Promise<FileReceipt> {
  const { upload_id, receipt } = await sendFile(file, target, key, options)
  return receipt ?? commandReceipt('file.upload.commit', { upload_id, target, resolution: { kind: 'new_file' } }, upload_id, options)
}
