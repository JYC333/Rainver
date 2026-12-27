import type { ReactNode } from 'react'
import type { FileReceipt, FileUploadState } from '@rainver/protocol'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { uploadFile, uploadState } from '../../../api/fileUploads'
import { sendFromTab, tabUploads } from '../../../api/tabUploads'
import { startsAsPdf } from '../../../components/file/fileKind'
import { clearSessionResidue } from '../../../lib/sessionResidue'
import UploadReaderPage from '../UploadReaderPage'

vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: 'space-1', userId: 'me', preferredSpaceId: 'space-1' }) }))
vi.mock('../../../api/fileUploads', () => ({ uploadFile: vi.fn(), uploadState: vi.fn() }))
vi.mock('../../../components/file/fileKind', async original => ({ ...await original<typeof import('../../../components/file/fileKind')>(), startsAsPdf: vi.fn() }))
const mounted = vi.fn()
vi.mock('../../../components/pdf/PdfViewer', async () => {
  const { useEffect } = await import('react')
  return { PdfViewer: ({ documentKey, pageLink }: { documentKey: string; pageLink?: (page: number) => string }): ReactNode => {
    useEffect(() => { mounted() }, [])
    return <div data-testid="pdf-viewer" data-key={documentKey} data-link={pageLink?.(4) ?? ''} />
  } }
})
vi.mock('../../../components/pdf/PdfReader', async () => {
  const { PdfViewer } = await import('../../../components/pdf/PdfViewer')
  return { PdfReader: ({ versionId, annotationLink, ...viewer }: import('../../../components/pdf/PdfReader').PdfReaderProps) =>
    <div data-testid="pdf-reader" data-version={versionId ?? ''} data-link={versionId ? annotationLink?.('note', versionId) : ''}><PdfViewer {...viewer} /></div> }
})

const receipt: FileReceipt = { file_id: 'f1', version_id: 'v1', ordinal: 1, use: { kind: 'project_document', id: 'a1' }, open_path: '/artifacts/a1?version=v1' }
const at = (over: Partial<FileUploadState> = {}): FileUploadState => ({ upload_id: 'u1', state: 'receiving', file_name: 'paper.pdf', byte_size: 2_097_152, received_bytes: 1_048_576, media_type: null, failure_code: null, expires_at: '2026-12-27T00:00:00Z', receipt: null, ...over })
const back = '/spaces/space-1/projects/p1/documents'
const show = () => render(<MemoryRouter initialEntries={[`/spaces/space-1/artifacts/uploads/u1?${new URLSearchParams({ project_id: 'p1', returnTo: back })}`]}><Routes><Route path="/spaces/:space/artifacts/uploads/:uploadId" element={<UploadReaderPage />} /></Routes></MemoryRouter>)

beforeEach(() => {
  vi.resetAllMocks(); clearSessionResidue()
  vi.stubGlobal('URL', class extends URL { static createObjectURL = () => 'blob:local'; static revokeObjectURL = () => {} })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })))
  window.history.replaceState(null, '', '/spaces/space-1/artifacts/uploads/u1')
})
afterEach(() => vi.unstubAllGlobals())

/** An upload of this tab, and how to move it. */
function sending(name = 'paper.pdf', words = 'x') {
  let tell!: (state: FileUploadState) => void, finish!: (value: FileReceipt) => void, fail!: (error: unknown) => void
  vi.mocked(uploadFile).mockImplementation((_file, _target, _key, options) => { tell = options.onState!; return new Promise((resolve, reject) => { finish = resolve; fail = reject }) })
  void sendFromTab({ key: 'k', file: new File([words], name), spaceId: 'space-1', target: { kind: 'project_document', project_id: 'p1' } }).catch(() => {})
  tell(at())
  return { tell: (state: FileUploadState) => act(async () => tell(state)), finish: () => act(async () => finish(receipt)), fail: (error: unknown) => act(async () => fail(error)) }
}

it('opens a PDF from this device while it uploads, and stays open when it is saved', async () => {
  vi.mocked(startsAsPdf).mockResolvedValue(true)
  const upload = sending()
  show()
  expect(await screen.findByTestId('pdf-viewer')).toHaveAttribute('data-link', '')
  expect(screen.getByTestId('pdf-reader')).toHaveAttribute('data-version', '')
  expect(screen.getByRole('progressbar', { name: 'Upload progress' })).toHaveAttribute('aria-valuenow', '50')
  expect(screen.getByRole('status')).toHaveTextContent('Still uploading: 1 MB of 2 MB')
  await upload.tell(at({ state: 'verifying', received_bytes: 2_097_152 }))
  expect(screen.getByRole('status')).toHaveTextContent('Checking the file')
  await upload.finish()
  expect(mounted).toHaveBeenCalledOnce()
  expect(uploadState).not.toHaveBeenCalled()
  expect(screen.getByRole('status')).toHaveTextContent('the file is saved')
  const link = new URL(screen.getByTestId('pdf-viewer').dataset.link!, 'https://x.test')
  expect([link.pathname, Object.fromEntries(link.searchParams)]).toEqual(['/spaces/space-1/artifacts/a1', { version: 'v1', project_id: 'p1', returnTo: back, page: '4' }])
  const reader = screen.getByTestId('pdf-reader')
  expect(reader).toHaveAttribute('data-version', 'v1')
  expect(Object.fromEntries(new URL(reader.dataset.link!, 'https://x.test').searchParams)).toEqual({ version: 'v1', project_id: 'p1', returnTo: back, annotation: 'note' })
  expect(window.location.pathname + new URLSearchParams(window.location.search).get('version')).toBe('/spaces/space-1/artifacts/a1v1')
  expect(screen.getByRole('link', { name: 'Open Project' })).toHaveAttribute('href', back)
})

it.each([
  ['failed', 'file_verification_failed', 'not the file that was sent'], ['failed', 'file_upload_lost', 'lost on the server'],
] as const)('closes the document when the upload %s (%s), and sends the same file again when asked', async (state, code, message) => {
  vi.mocked(startsAsPdf).mockResolvedValue(true)
  const upload = sending()
  show()
  await screen.findByTestId('pdf-viewer')
  await upload.tell(at({ state, failure_code: code }))
  await upload.fail(Object.assign(new Error('ended'), { status: 409 }))
  expect(screen.queryByTestId('pdf-viewer')).not.toBeInTheDocument()
  expect(screen.getByRole('alert')).toHaveTextContent(message)
  expect(screen.getByRole('alert')).not.toHaveTextContent('damaged')
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Try again' })))
  expect(uploadFile).toHaveBeenCalledTimes(2)
  expect(await screen.findByTestId('pdf-viewer')).toBeInTheDocument()
})

it('reads on another device what has arrived, and says there when the upload has ended', async () => {
  vi.useFakeTimers()
  try {
    vi.mocked(uploadState).mockResolvedValue(at({ media_type: 'application/pdf' }))
    show()
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(screen.getByTestId('pdf-viewer')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'paper.pdf' })).toBeInTheDocument()
    vi.mocked(uploadState).mockRejectedValue(Object.assign(new Error('gone'), { status: 404 }))
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
    expect(screen.queryByTestId('pdf-viewer')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('The upload has ended')
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
  } finally { vi.useRealTimers() }
})

it('leads to the saved file when its kind cannot be shown', async () => {
  vi.mocked(startsAsPdf).mockResolvedValue(false)
  const upload = sending('letter.docx')
  show()
  await upload.tell(at({ state: 'received', received_bytes: 2_097_152, media_type: 'application/octet-stream' }))
  expect(await screen.findByText(/You can download it when the upload is finished/)).toBeVisible()
  await upload.finish()
  expect(screen.getByRole('link', { name: 'Open the saved file' }).getAttribute('href')).toContain('/artifacts/a1?version=v1')
})

it('plays a sound from this device', async () => {
  vi.mocked(startsAsPdf).mockResolvedValue(false)
  const upload = sending('talk.mp3')
  show()
  await upload.tell(at({ media_type: 'audio/mpeg' }))
  await screen.findByRole('region', { name: 'talk.mp3' })
  expect(document.querySelector('audio')).toHaveAttribute('src', 'blob:local')
})

it('goes on at the saved address when a sound followed from another device stops', async () => {
  vi.useFakeTimers()
  try {
    vi.mocked(uploadState).mockResolvedValue(at({ media_type: 'audio/mpeg', state: 'received', received_bytes: 2_097_152 }))
    show()
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    const audio = document.querySelector('audio')!
    expect(audio).toHaveAttribute('src', '/api/v1/files/uploads/u1/content?disposition=inline&space_id=space-1')
    vi.mocked(uploadState).mockResolvedValue(at({ media_type: 'audio/mpeg', state: 'committed', received_bytes: 2_097_152, receipt }))
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
    // Saving alone does not start it again.
    expect(audio).toHaveAttribute('src', expect.stringContaining('/files/uploads/u1/'))
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200, headers: { 'Content-Type': 'audio/mpeg', 'Content-Disposition': 'inline' } })))
    await act(async () => { fireEvent.error(audio); await vi.advanceTimersByTimeAsync(10) })
    expect(document.querySelector('audio')).toBe(audio)
    expect(audio).toHaveAttribute('src', '/api/v1/artifacts/a1/content?version_id=v1&disposition=inline&space_id=space-1')
  } finally { vi.useRealTimers() }
})

it('says at once that a file is empty, on the device that sends it and on another', async () => {
  vi.mocked(startsAsPdf).mockResolvedValue(false)
  const none = at({ byte_size: 0, received_bytes: 0 })
  const upload = sending('empty.txt', '')
  await upload.tell(none)
  const { unmount } = show()
  expect(await screen.findByText('This file is empty.')).toBeVisible()
  expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100')
  unmount(); clearSessionResidue()
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */0' } })))
  vi.mocked(uploadState).mockResolvedValue(none)
  show()
  expect(await screen.findByText('This file is empty.')).toBeVisible()
})

it('lets go of a file that was saved when the page is left', async () => {
  vi.mocked(startsAsPdf).mockResolvedValue(true)
  const upload = sending()
  const { unmount } = show()
  await screen.findByTestId('pdf-viewer')
  await upload.finish()
  expect(tabUploads.current()).toHaveLength(1)
  unmount()
  expect(tabUploads.current()).toEqual([])
})
