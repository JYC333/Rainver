import type { FileReceipt, FileUploadState } from '@rainver/protocol'
import { beforeEach, expect, it, vi } from 'vitest'
import { clearSessionResidue } from '../../lib/sessionResidue'
import { sendFile, uploadFile } from '../fileUploads'
import { receiveFromTab, sendFromTab, tabUploads } from '../tabUploads'

vi.mock('../fileUploads', () => ({ uploadFile: vi.fn(), sendFile: vi.fn() }))
const state = { upload_id: 'u1', state: 'receiving', received_bytes: 1 } as FileUploadState
const receipt = { open_path: '/artifacts/a1?version=v1' } as FileReceipt
const upload = { key: 'k', file: new File(['x'], 'a.pdf'), spaceId: 'space', target: { kind: 'project_document' as const, project_id: 'p1' } }
beforeEach(() => { vi.mocked(uploadFile).mockReset(); clearSessionResidue() })

it('tells what is on its way, and keeps a saved file at hand while a page has it open', async () => {
  const letGo = tabUploads.hold('k'), alsoLetGo = tabUploads.hold('k')
  const heard = vi.fn(), stop = tabUploads.subscribe(heard)
  let finish!: (value: FileReceipt) => void
  vi.mocked(uploadFile).mockImplementation((_file, _target, _key, options) => { options.onState!(state); return new Promise(resolve => { finish = resolve }) })
  const sent = sendFromTab(upload)
  expect(sendFromTab(upload)).toBe(sent)
  expect(uploadFile).toHaveBeenCalledOnce()
  expect(tabUploads.current()).toEqual([{ ...upload, uploadId: 'u1', state, sent: 1, error: null }])
  finish(receipt)
  expect(await sent).toBe(receipt)
  expect(tabUploads.current()[0]).toMatchObject({ file: upload.file, state: { upload_id: 'u1', state: 'committed', receipt } })
  expect(heard).toHaveBeenCalled()
  letGo(); letGo()
  expect(tabUploads.current()).toHaveLength(1)
  alsoLetGo()
  expect(tabUploads.current()).toEqual([])
  stop()
})

it('goes on with the same key after a failure', async () => {
  const failure = new Error('offline')
  vi.mocked(uploadFile).mockRejectedValueOnce(failure).mockResolvedValueOnce(receipt)
  await expect(sendFromTab(upload)).rejects.toBe(failure)
  expect(tabUploads.current()[0]).toMatchObject({ error: failure })
  await sendFromTab(tabUploads.current()[0]!)
  // Saved, and no page has it open: the tab holds the file no longer.
  expect(tabUploads.current()).toEqual([])
  expect(vi.mocked(uploadFile).mock.calls.map(([, , key]) => key)).toEqual(['k', 'k'])
})

it('keeps a failed file until it is cleared, and never clears one that is under way', async () => {
  let fail!: (error: unknown) => void
  vi.mocked(uploadFile).mockImplementation(() => new Promise((_resolve, reject) => { fail = reject }))
  const sent = sendFromTab(upload).catch(() => {})
  tabUploads.forget('k')
  fail(new Error('refused'))
  await sent
  expect(tabUploads.current()).toHaveLength(1)
  const letGo = tabUploads.hold('k')
  tabUploads.forget('k')
  expect(tabUploads.current()[0]).toMatchObject({ file: upload.file })
  letGo()
  expect(tabUploads.current()).toEqual([])
})

it('stops and forgets with the session', async () => {
  let signal!: AbortSignal
  vi.mocked(uploadFile).mockImplementation((_file, _target, _key, options) => { signal = options.signal!; return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))) })
  const sent = sendFromTab(upload).catch((error: unknown) => error)
  clearSessionResidue()
  expect(signal.aborted).toBe(true)
  await sent
  expect(tabUploads.current()).toEqual([])
})

it('keeps what arrived until it has its place, and stops what is taken back', async () => {
  const received = { ...state, state: 'received' } as FileUploadState
  vi.mocked(sendFile).mockImplementationOnce((_file, _target, _key, options) => { options.onState!(received); options.onSent!(5); return Promise.resolve(received) })
  expect(await receiveFromTab({ ...upload, begin: 'b1', resume: 'u1' })).toBe(received)
  expect(vi.mocked(sendFile).mock.calls[0]![3]).toMatchObject({ resume: 'u1', spaceId: 'space' })
  expect(tabUploads.current()).toMatchObject([{ file: upload.file, sent: 5, state: { state: 'received' } }])
  tabUploads.saved('k', receipt)
  expect(tabUploads.current()).toEqual([])
  let signal!: AbortSignal
  vi.mocked(sendFile).mockImplementationOnce((_file, _target, _key, options) => { signal = options.signal!; return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))) })
  const taken = receiveFromTab({ ...upload, begin: 'b1' }).catch(() => 'stopped')
  tabUploads.stop('k')
  expect(await taken).toBe('stopped')
  expect(signal.aborted).toBe(true)
  expect(tabUploads.current()).toEqual([])
})
