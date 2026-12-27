import type { FileMatch, FileUploadState } from '@rainver/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { artifactsApi, projectsApi, sourcesApi } from '../../../../api/client'
import { fileStorageApi } from '../../../../api/fileStorage'
import { sendFile, uploadState } from '../../../../api/fileUploads'
import { commandReceipt, queryOperation } from '../../../../api/operations'
import { ApiRequestError } from '../../../../api/transport'
import { clearTabResidue } from '../../../../lib/sessionResidue'
import { AddMaterialButton } from '../AddMaterialButton'
import type { Way } from '../AddMaterialDialog'

vi.mock('../../../../api/client', () => ({
  projectsApi: { list: vi.fn() }, artifactsApi: { list: vi.fn() }, sourcesApi: { createManualUrl: vi.fn(), prepareMaterial: vi.fn() },
}))
vi.mock('../../../../api/fileStorage', () => ({ fileStorageApi: { usage: vi.fn(), copyToSpace: vi.fn() } }))
vi.mock('../../../../api/fileUploads', () => ({ sendFile: vi.fn(), uploadFile: vi.fn(), uploadState: vi.fn() }))
vi.mock('../../../../api/operations', async original => ({ ...await original<object>(), commandReceipt: vi.fn(), queryOperation: vi.fn() }))
vi.mock('../../../../contexts/SpaceContext', () => ({ useSpace: () => ({
  userId: 'me', personalSpaceId: 'own', activeSpaceId: 'team', preferredSpaceId: 'team',
  spaces: [{ id: 'own', name: 'Mine', type: 'personal', role: 'owner' }, { id: 'team', name: 'Team', type: 'team', role: 'member' }],
}) }))

const MB = 1024 ** 2
const usage = (free: number) => ({
  quota_bytes: 100 * MB, used_bytes: 100 * MB - free, older_versions_bytes: 0, recycle_bin_bytes: 0, reserved_bytes: 0, unfinished_uploads: 0, recycle_bin_space_ids: [], files: [], next_cursor: null,
})
/** A file whose beginning can be read: jsdom's has no `arrayBuffer`. */
const file = (name: string, text: string) => Object.assign(new File([text], name, { lastModified: 5 }), {
  slice: (start: number, end: number) => ({ arrayBuffer: async () => new TextEncoder().encode(text.slice(start, end)).buffer }),
}) as File
const pdf = (name: string, text = name) => file(name, `%PDF-1.7 ${text}`)
const state = (id: string, fields: Partial<FileUploadState> = {}): FileUploadState => ({
  upload_id: id, state: 'received', file_name: `${id}.pdf`, byte_size: 10, received_bytes: 10, media_type: 'application/pdf', failure_code: null, expires_at: '', receipt: null, ...fields,
})
const receipt = (id: string) => ({ file_id: id, version_id: `${id}-v`, ordinal: 1, use: { kind: 'source_item' as const, id }, open_path: `/library/items/${id}` })
const use = (id: string, title: string) => ({ use: { kind: 'source_item' as const, id }, title, visibility: 'private', access_level: 'full', open_path: `/library/items/${id}`, can_manage: true })
const match = (relation: FileMatch['relation'], id: string, title: string, can_version = true): FileMatch => ({ relation, use: { kind: 'source_item', id }, title, uses: [use(id, title)], can_version })

/** Locks of this tab, and the uploads that another one has. */
let elsewhere: string[]
const lockHere = async (name: string, _options: object, work: (lock: object | null) => unknown) => work(elsewhere.some(id => name.endsWith(id)) ? null : { name })

/** What each command answers, and what the server finds for each upload. */
let commands: Record<string, (input: Record<string, unknown>) => unknown>
let matches: Record<string, FileMatch[]>
const calls = (id: string) => vi.mocked(commandReceipt).mock.calls.filter(call => call[0] === id).map(call => call[1] as Record<string, unknown>)

beforeEach(() => {
  matches = {}
  elsewhere = []
  commands = { 'file.upload.commit': input => receipt(`at-${input.upload_id}`), 'file.upload.cancel': input => ({ upload_id: input.upload_id, state: 'cancelled' }) }
  vi.mocked(fileStorageApi.usage).mockResolvedValue(usage(50 * MB))
  vi.mocked(commandReceipt).mockImplementation(async (id, input) => commands[id]!(input as Record<string, unknown>) as never)
  vi.mocked(queryOperation).mockImplementation(async (id, input) => {
    if (id !== 'file.upload.matches') throw new Error(id)
    const [upload_id] = (input as { upload_ids: string[] }).upload_ids
    return { status: 'succeeded', data: { uploads: [{ upload_id, matches: matches[upload_id!] ?? [] }] } } as never
  })
  vi.mocked(sendFile).mockImplementation(async sent => state(sent.name))
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { locks: { request: lockHere } }))
  vi.mocked(projectsApi.list).mockResolvedValue({ items: [], total: 0 } as never)
  vi.mocked(artifactsApi.list).mockResolvedValue({ items: [], total: 0 } as never)
})
afterEach(() => {
  cleanup()
  clearTabResidue()
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.clearAllMocks()
})

function Entry({ project = false, onAdded, start = null }: { project?: boolean; onAdded?: () => void; start?: Way | null }) {
  const [way, setWay] = useState<Way | null>(start)
  return <MemoryRouter><AddMaterialButton project={project ? { spaceId: 'team', id: 'p', name: 'Alpha' } : undefined} way={way} onWay={setWay} onAdded={onAdded} /></MemoryRouter>
}
const open = async (project = false, onAdded?: () => void, start: Way = 'upload') => {
  const view = render(<Entry project={project} onAdded={onAdded} start={start} />)
  await screen.findByRole('dialog')
  await waitFor(() => expect(fileStorageApi.usage).toHaveBeenCalled())
  return view
}
const choose = async (...files: File[]) => {
  fireEvent.change(screen.getByTestId('add-files'), { target: { files } })
  await waitFor(() => { for (const { name } of files) expect(row(name)).toBeDefined() })
}
const row = (name: string) => screen.queryAllByTestId('add-row').find(each => within(each).queryByText(name) || within(each).queryByDisplayValue(name))!
const pick = async (label: string, option: string | RegExp) => {
  fireEvent.click(screen.getByRole('button', { name: label }))
  fireEvent.click(await screen.findByRole('option', { name: option }))
}

it('sends a batch, retries one file, and settles what is there already in one step at the end', async () => {
  const added = vi.fn()
  matches = { 'same.pdf': [match('same_content', 'x', 'Kept')], 'name.pdf': [match('same_name', 'y', 'Older')] }
  let broken = true
  vi.mocked(sendFile).mockImplementation(async sent => {
    if (sent.name === 'b.pdf' && broken) throw new TypeError('network')
    return state(sent.name)
  })
  await open(false, added)
  await choose(pdf('a.pdf'), pdf('b.pdf'), pdf('same.pdf'), pdf('name.pdf'))
  expect(sendFile).not.toHaveBeenCalled()
  fireEvent.change(screen.getByRole('textbox', { name: 'Title of a.pdf' }), { target: { value: 'A better title' } })
  fireEvent.click(screen.getByRole('button', { name: 'Add 4 files' }))

  // Everything else is there before anything is asked, and nothing is asked about a file on its own.
  expect(await screen.findByText('2 files are there already, or have the name of one that is')).toBeInTheDocument()
  expect(calls('file.upload.commit')).toEqual([{ upload_id: 'a.pdf', target: { kind: 'reading', project_id: null }, title: 'A better title', resolution: { kind: 'new_file' } }])
  expect(row('b.pdf')).toHaveTextContent('Not added. The connection was lost.')

  broken = false
  fireEvent.click(screen.getByRole('button', { name: 'Try b.pdf again' }))
  await waitFor(() => expect(row('b.pdf')).toHaveTextContent('Added'))
  const first = vi.mocked(sendFile).mock.calls.filter(([sent]) => sent.name === 'b.pdf').map(call => call[2])
  expect(first[0]).toBe(first[1])

  await pick('What happens to name.pdf', 'Add as a new version of “Older”')
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  await waitFor(() => expect(screen.queryByTestId('decide-row')).not.toBeInTheDocument())
  await waitFor(() => expect(row('name.pdf')).toHaveTextContent('Added as a new version'))
  expect(row('same.pdf')).toHaveTextContent('Uses the file that was there')
  expect(calls('file.upload.commit').slice(-2).map(input => input.resolution)).toEqual([
    { kind: 'use_existing', use: { kind: 'source_item', id: 'x' } }, { kind: 'new_version', use: { kind: 'source_item', id: 'y' } }])
  expect(added).toHaveBeenCalled()
  expect(notes()).toEqual([])
})

it('compares the second of two equal files after the first has its place', async () => {
  const order: string[] = []
  let release = () => {}
  commands['file.upload.commit'] = input => new Promise(resolve => { order.push(`place ${input.upload_id}`); release = () => { matches['two.pdf'] = [match('same_content', 'one', 'one.pdf')]; resolve(receipt('one')) } })
  await open()
  await choose(pdf('one.pdf', 'equal'), pdf('two.pdf', 'equal'))
  fireEvent.click(await screen.findByRole('button', { name: 'Add 2 files' }))
  await waitFor(() => expect(order).toEqual(['place one.pdf']))
  await act(async () => release())
  expect(await screen.findByText('1 file is there already, or has the name of one that is')).toBeInTheDocument()
  expect(order).toEqual(['place one.pdf'])
  await pick('What happens to two.pdf', 'Do not add')
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  await waitFor(() => expect(screen.getAllByTestId('add-row')).toHaveLength(1))
  expect(calls('file.upload.cancel')).toEqual([{ upload_id: 'two.pdf' }])
})

it('says before anything is sent which files do not fit, are empty or are no PDF', async () => {
  vi.mocked(fileStorageApi.usage).mockResolvedValue(usage(30))
  await open()
  await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('30B free of 100 MB'))
  await choose(pdf('fits.pdf', ''), pdf('large.pdf', 'x'.repeat(100)), file('notes.txt', 'text'), file('empty.pdf', ''))
  expect(row('large.pdf')).toHaveTextContent('It does not fit into your free space.')
  expect(row('notes.txt')).toHaveTextContent('Reading takes PDF files only.')
  expect(row('empty.pdf')).toHaveTextContent('This file is empty.')
  fireEvent.click(screen.getByRole('button', { name: 'Add 1 file' }))
  await waitFor(() => expect(row('fits.pdf')).toHaveTextContent('Added'))
  expect(vi.mocked(sendFile).mock.calls.map(([sent]) => sent.name)).toEqual(['fits.pdf'])
})

it('takes dropped files, says what is no file, and lists each one once', async () => {
  await open()
  const folder = Object.assign(file('folder', ''), { slice: () => ({ arrayBuffer: () => Promise.reject(new Error('not a file')) }) })
  const drop = (...files: File[]) => fireEvent.drop(screen.getByTestId('add-drop'), { dataTransfer: { files } })
  drop(pdf('dropped.pdf'), folder)
  expect(await screen.findByText('1 item could not be read. Folders cannot be added.')).toBeInTheDocument()
  drop(pdf('dropped.pdf'))
  expect(await screen.findByText('1 file is on the list already.')).toBeInTheDocument()
  expect(screen.getAllByTestId('add-row')).toHaveLength(1)
  expect(sendFile).not.toHaveBeenCalled()
})

it('shares with the Project unless the person keeps it private, and says so', async () => {
  await open(true)
  expect(screen.getByText('Project reading · Alpha · Team')).toBeInTheDocument()
  await choose(pdf('shared.pdf'), file('plan.docx', 'text'))
  expect(row('plan.docx')).toHaveTextContent('Document of the Project, only for you')
  fireEvent.click(screen.getByRole('button', { name: 'Add 2 files' }))
  await waitFor(() => expect(sendFile).toHaveBeenCalledTimes(2))
  expect(vi.mocked(sendFile).mock.calls.map(call => call[1])).toEqual([
    { kind: 'reading', project_id: 'p', visibility: 'space_shared' }, { kind: 'project_document', project_id: 'p' }])
  await waitFor(() => expect(row('plan.docx')).toHaveTextContent('Added'))
  await pick('Who can see it', 'Only you')
  await choose(pdf('mine.pdf'))
  fireEvent.click(await screen.findByRole('button', { name: 'Add 1 file' }))
  await waitFor(() => expect(vi.mocked(sendFile).mock.calls.at(-1)![1]).toEqual({ kind: 'reading', project_id: 'p', visibility: 'private' }))
})

it('offers no entry to somebody who cannot add to the Project', () => {
  render(<MemoryRouter><AddMaterialButton project={null} /></MemoryRouter>)
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
})

it('follows a link that the server downloads, and saves one without a PDF as an article', async () => {
  let asked = 0
  commands['file.import'] = input => ({ upload_id: (input.from as { url: string }).url.endsWith('pdf') ? 'doc' : 'page', state_path: '', state: 'receiving' })
  vi.mocked(uploadState).mockImplementation(async id => id === 'page' ? state(id, { state: 'failed', failure_code: 'link_not_pdf' })
    : asked++ ? state(id, { state: 'committed', receipt: receipt('doc') }) : state(id, { state: 'receiving', byte_size: null, received_bytes: 0, file_name: 'paper.pdf' }))
  vi.mocked(sourcesApi.createManualUrl).mockResolvedValue({ id: 'article', space_id: 'team' } as never)
  vi.mocked(sourcesApi.prepareMaterial).mockResolvedValue({} as never)
  await open(true, undefined, 'link')
  const add = (url: string) => {
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: url } })
    fireEvent.click(screen.getByRole('button', { name: 'Add link' }))
  }
  add('ftp://example.org/x.pdf')
  expect(screen.getByRole('alert')).toHaveTextContent('Enter an address that begins with http')
  add('https://example.org/paper.pdf')
  await waitFor(() => expect(row('paper.pdf')).toHaveTextContent('Fetching'))
  await waitFor(() => expect(row('paper.pdf')).toHaveTextContent('Added'), { timeout: 4_000 })
  add('https://example.org/post')
  await waitFor(() => expect(row('https://example.org/post')).toHaveTextContent('Saved as an article'))
  expect(vi.mocked(sourcesApi.createManualUrl).mock.calls[0]![0]).toEqual({ url: 'https://example.org/post', title: undefined, queue_content: false, project_id: 'p', visibility: 'space_shared' })
  expect(sourcesApi.prepareMaterial).toHaveBeenCalled()
})

it('copies a file of the own Reading into a Project of another Space, and imports what an Agent produced', async () => {
  vi.mocked(queryOperation).mockResolvedValue({ status: 'succeeded', data: { files: [{ file_id: 'f1', title: 'f1.pdf', byte_size: 9, added_at: '2026-01-01T00:00:00Z', uses: [use('i1', 'Kept paper')] }], next_cursor: null } } as never)
  vi.mocked(artifactsApi.list).mockResolvedValue({ total: 2, items: [
    { id: 'art', title: 'Report', has_file: true, artifact_type: 'document', mime_type: 'application/pdf', created_at: '2026-01-01T00:00:00Z' },
    { id: 'word', title: 'Letter', has_file: true, artifact_type: 'document', mime_type: 'application/msword', created_at: '2026-01-01T00:00:00Z' }] } as never)
  vi.mocked(fileStorageApi.copyToSpace).mockResolvedValue({ upload_id: 'copy', target_space_id: 'team', state_path: '', state: 'receiving' })
  commands['file.import'] = () => ({ upload_id: 'run', state_path: '', state: 'receiving' })
  vi.mocked(uploadState).mockImplementation(async id => state(id, { state: 'committed', receipt: receipt(id) }))
  await open(true, undefined, 'held')
  fireEvent.click(await screen.findByRole('checkbox', { name: /Kept paper/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Add 1 file' }))
  await waitFor(() => expect(fileStorageApi.copyToSpace).toHaveBeenCalledWith({ file_id: 'f1', target_space_id: 'team', target: { kind: 'reading', project_id: 'p', visibility: 'space_shared' } }, expect.any(String)))
  await pick('Look in', 'Agent outputs')
  expect(screen.queryByText('Letter')).not.toBeInTheDocument()
  fireEvent.click(await screen.findByRole('checkbox', { name: /Report/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Add 1 file' }))
  await waitFor(() => expect(calls('file.import')).toEqual([{ from: { artifact_id: 'art' }, target: { kind: 'reading', project_id: 'p', visibility: 'space_shared' } }]))
  await waitFor(() => expect(row('Report')).toHaveTextContent('Added'))
})

const notes = () => Object.keys(localStorage).filter(key => key.startsWith('rainver:add-material:'))
const noted = (id: string, { name, size, lastModified }: File, title = name) => localStorage.setItem(`rainver:add-material:me:${id}`, JSON.stringify({
  uploadId: id, place: { spaceId: 'own', projectId: null }, origin: { kind: 'file', file: null, size, lastModified, pdf: true },
  target: { kind: 'reading', project_id: null }, name, title, size,
}))

it('goes on after the page was loaded again, with the same file, and places what had arrived', async () => {
  const half = pdf('half.pdf')
  noted('half', half)
  noted('whole', pdf('whole.pdf'), 'My title')
  noted('gone', pdf('gone.pdf'))
  vi.mocked(uploadState).mockImplementation(async id => {
    if (id === 'gone') throw new ApiRequestError('gone', 404)
    return state(id, id === 'half' ? { state: 'receiving', received_bytes: 4 } : {})
  })
  render(<Entry />)
  fireEvent.click(await screen.findByRole('button', { name: '1 not added' }))
  await waitFor(() => expect(calls('file.upload.commit')).toEqual([{ upload_id: 'whole', target: { kind: 'reading', project_id: null }, title: 'My title', resolution: { kind: 'new_file' } }]))
  expect(row('My title')).toBeDefined()
  expect(screen.getByRole('button', { name: 'Choose half.pdf again' })).toBeInTheDocument()
  await choose(half)
  await waitFor(() => expect(sendFile).toHaveBeenCalledTimes(1))
  expect(vi.mocked(sendFile).mock.calls[0]![3]).toMatchObject({ resume: 'half', spaceId: 'own' })
  await waitFor(() => expect(notes()).toEqual([]))
})

it('leaves alone what another tab has, and asks where the browser cannot say', async () => {
  noted('theirs', pdf('theirs.pdf'))
  noted('ours', pdf('ours.pdf'))
  elsewhere = ['theirs']
  vi.mocked(uploadState).mockImplementation(async id => state(id))
  const view = render(<Entry />)
  await waitFor(() => expect(calls('file.upload.commit').map(input => input.upload_id)).toEqual(['ours']))
  expect(uploadState).toHaveBeenCalledTimes(1)
  view.unmount()

  clearTabResidue()
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { locks: undefined }))
  render(<Entry />)
  fireEvent.click(await screen.findByRole('button', { name: '1 not added' }))
  expect(row('theirs.pdf')).toHaveTextContent('An earlier page began this. Try again to go on.')
  expect(calls('file.upload.commit')).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: 'Try theirs.pdf again' }))
  await waitFor(() => expect(row('theirs.pdf')).toHaveTextContent('Added'))
})

it('never takes a comparison that failed for one that found nothing', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  commands['file.import'] = () => ({ upload_id: 'doc', state_path: '', state: 'receiving' })
  vi.mocked(uploadState).mockImplementation(async id => state(id, { file_name: 'paper.pdf' }))
  const compared = vi.mocked(queryOperation).getMockImplementation()!
  let answers = false
  vi.mocked(queryOperation).mockImplementation(async (...call) => {
    if (!answers) throw new ApiRequestError('unavailable', 503)
    return compared(...call)
  })
  await open(true, undefined, 'link')
  fireEvent.change(screen.getByLabelText('Address'), { target: { value: 'https://example.org/paper.pdf' } })
  fireEvent.click(screen.getByRole('button', { name: 'Add link' }))
  await act(() => vi.advanceTimersByTimeAsync(120_000))
  expect(queryOperation).toHaveBeenCalledTimes(5)
  expect(calls('file.upload.commit')).toEqual([])
  expect(row('paper.pdf')).toHaveTextContent('Not added.')

  answers = true
  matches = { doc: [match('same_content', 'x', 'Kept')] }
  fireEvent.click(screen.getByRole('button', { name: 'Try paper.pdf again' }))
  expect(await screen.findByText('1 file is there already, or has the name of one that is')).toBeInTheDocument()
  expect(calls('file.upload.commit')).toEqual([])
})

it('keeps the answer and the key when placing got no answer, and asks again after a refusal', async () => {
  matches = { 'name.pdf': [match('same_name', 'y', 'Older')] }
  const refusals: Error[] = [new ApiRequestError('unavailable', 503), new ApiRequestError('refused', 403, 'file_share_not_yours')]
  commands['file.upload.commit'] = () => { const refusal = refusals.shift(); if (refusal) throw refusal; return receipt('y') }
  vi.mocked(uploadState).mockImplementation(async id => state(id))
  await open()
  await choose(pdf('name.pdf'))
  fireEvent.click(await screen.findByRole('button', { name: 'Add 1 file' }))
  await screen.findByTestId('decide-row')
  await pick('What happens to name.pdf', 'Add as a new version of “Older”')
  // The place keeps its own title.
  expect(screen.queryByRole('textbox', { name: 'Title of name.pdf' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  const again = async () => fireEvent.click(await screen.findByRole('button', { name: 'Try name.pdf again' }))
  await again()
  await waitFor(() => expect(row('name.pdf')).toHaveTextContent('Only whoever manages it can add it there.'))
  const placed = () => vi.mocked(commandReceipt).mock.calls.filter(call => call[0] === 'file.upload.commit')
  expect(placed().map(call => (call[1] as { resolution: object }).resolution)).toEqual([0, 1].map(() => ({ kind: 'new_version', use: { kind: 'source_item', id: 'y' } })))
  expect(placed()[0]![2]).toBe(placed()[1]![2])
  expect(sendFile).toHaveBeenCalledTimes(1)
  await again()
  await screen.findByTestId('decide-row')
  expect(screen.getByRole('button', { name: 'What happens to name.pdf' })).toHaveTextContent('Add as a new version of “Older”')
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  await waitFor(() => expect(row('name.pdf')).toHaveTextContent('Added as a new version'))
  expect(placed()[2]![2]).not.toBe(placed()[1]![2])
})

it('forgets an answer that no longer fits after the file was compared again', async () => {
  matches = { 'name.pdf': [match('same_name', 'y', 'Older')] }
  commands['file.upload.commit'] = () => { matches['name.pdf'] = [match('same_name', 'y', 'Older', false)]; throw new ApiRequestError('refused', 409, 'file_version_not_allowed') }
  vi.mocked(uploadState).mockImplementation(async id => state(id))
  await open()
  await choose(pdf('name.pdf'))
  fireEvent.click(await screen.findByRole('button', { name: 'Add 1 file' }))
  await screen.findByTestId('decide-row')
  await pick('What happens to name.pdf', 'Add as a new version of “Older”')
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Try name.pdf again' }))
  await screen.findByTestId('decide-row')
  expect(screen.getByRole('button', { name: 'What happens to name.pdf' })).toHaveTextContent('Add as a separate file')
})

it('asks for its upload again after the browser failed to say whose it is', async () => {
  matches = { 'name.pdf': [match('same_name', 'y', 'Older')] }
  vi.mocked(sendFile).mockImplementation(async sent => state(sent.name))
  let failures = 1
  const asked = vi.fn(async (name: string, options: object, work: (lock: object | null) => unknown) => {
    if (failures-- > 0) throw new Error('not now')
    return lockHere(name, options, work)
  })
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { locks: { request: asked } }))
  await open()
  await choose(pdf('name.pdf'))
  fireEvent.click(await screen.findByRole('button', { name: 'Add 1 file' }))
  await screen.findByTestId('decide-row')
  await waitFor(() => expect(asked).toHaveBeenCalledTimes(1))
  // The next time the upload is noted, it is claimed after all.
  fireEvent.change(screen.getByRole('textbox', { name: 'Title of name.pdf' }), { target: { value: 'Another title' } })
  await waitFor(() => expect(asked).toHaveBeenCalledTimes(2))
  fireEvent.change(screen.getByRole('textbox', { name: 'Title of name.pdf' }), { target: { value: 'A third title' } })
  await act(async () => {})
  expect(asked).toHaveBeenCalledTimes(2)
})

it('says that a file has its place when the person can no longer open it', async () => {
  commands['file.upload.commit'] = () => { throw new TypeError('network') }
  vi.mocked(uploadState).mockImplementation(async id => state(id, { state: 'committed', receipt: null }))
  await open()
  await choose(pdf('gone.pdf'))
  fireEvent.click(await screen.findByRole('button', { name: 'Add 1 file' }))
  await waitFor(() => expect(row('gone.pdf')).toHaveTextContent('Added. You can no longer open it.'))
})

it('offers a new version only where the file may go', async () => {
  const shown = match('same_name', 'x', 'Plan')
  matches = {
    'plan.docx': [{ ...shown, uses: [{ ...use('d', 'Plan'), use: { kind: 'project_document', id: 'd' } }, use('x', 'Plan')] }],
    'note.docx': [{ ...shown, title: 'Note', uses: [{ ...use('d', 'Note'), use: { kind: 'project_document', id: 'd' } }] }],
  }
  await open(true)
  await choose(file('plan.docx', 'text'), file('note.docx', 'text'))
  fireEvent.click(await screen.findByRole('button', { name: 'Add 2 files' }))
  await waitFor(() => expect(screen.getAllByTestId('decide-row')).toHaveLength(2))
  fireEvent.click(screen.getByRole('button', { name: 'What happens to plan.docx' }))
  expect((await screen.findAllByRole('option')).map(option => option.textContent)).toEqual(['Add as a separate file', 'Do not add'])
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  await pick('What happens to note.docx', 'Add as a new version of “Note”')
})

it('saves the page again after that failed, without fetching the address again', async () => {
  commands['file.import'] = () => ({ upload_id: 'page', state_path: '', state: 'receiving' })
  vi.mocked(uploadState).mockResolvedValue(state('page', { state: 'failed', failure_code: 'link_not_pdf' }))
  vi.mocked(sourcesApi.createManualUrl).mockRejectedValueOnce(new TypeError('network')).mockResolvedValue({ id: 'article', space_id: 'own' } as never)
  vi.mocked(sourcesApi.prepareMaterial).mockResolvedValue({} as never)
  await open(false, undefined, 'link')
  fireEvent.change(screen.getByLabelText('Address'), { target: { value: 'https://example.org/post' } })
  fireEvent.click(screen.getByRole('button', { name: 'Add link' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Try https://example.org/post again' }))
  await waitFor(() => expect(row('https://example.org/post')).toHaveTextContent('Saved as an article'))
  expect(calls('file.import')).toHaveLength(1)
  const keys = vi.mocked(sourcesApi.createManualUrl).mock.calls.map(call => call[2])
  expect(keys).toHaveLength(2)
  expect(keys[0]).toBe(keys[1])
})

it('ends an upload that was taken back while it began, also when its id was lost on the way', async () => {
  let answer = (_: unknown) => {}, lose = (_: Error) => {}
  vi.mocked(sendFile).mockImplementation((sent, _target, _key, options) => new Promise((_, reject) => {
    if (sent.name === 'known.pdf') answer = () => { options.onBegun?.('known'); reject(new TypeError('network')) }
    else lose = reject
  }))
  commands['file.upload.begin'] = () => ({ upload_id: 'lost', upload_path: '', chunk_bytes: 1, expires_at: '' })
  await open()
  await choose(pdf('known.pdf'), pdf('lost.pdf'))
  fireEvent.click(await screen.findByRole('button', { name: 'Add 2 files' }))
  await waitFor(() => expect(sendFile).toHaveBeenCalledTimes(2))
  for (const name of ['known.pdf', 'lost.pdf']) fireEvent.click(screen.getByRole('button', { name: `Cancel ${name}` }))
  expect(screen.queryByTestId('add-row')).not.toBeInTheDocument()
  expect(calls('file.upload.cancel')).toEqual([])
  await act(async () => { answer(null); lose(new TypeError('network')) })
  await waitFor(() => expect(calls('file.upload.cancel').map(input => input.upload_id).sort()).toEqual(['known', 'lost']))
  const begun = vi.mocked(commandReceipt).mock.calls.filter(call => call[0] === 'file.upload.begin')
  expect(begun.map(call => call[2])).toEqual([vi.mocked(sendFile).mock.calls.find(([sent]) => sent.name === 'lost.pdf')![2]])
})

it('looks on through outputs that are no PDF, and never calls a list with more to come empty', async () => {
  const letter = (id: number) => ({ id: `w${id}`, title: 'Letter', has_file: true, artifact_type: 'document', mime_type: 'application/msword', created_at: '2026-01-01T00:00:00Z' })
  vi.mocked(artifactsApi.list).mockImplementation(async ({ offset = 0 } = {}) => ({
    total: 700, items: offset === 650 ? [{ ...letter(offset), title: 'Report', mime_type: 'application/pdf' }] : [letter(offset)] }) as never)
  await open(false, undefined, 'held')
  expect(await screen.findByText('Nothing found so far. There is more to look through.')).toBeInTheDocument()
  expect(artifactsApi.list).toHaveBeenCalledTimes(10)
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }))
  expect(await screen.findByRole('checkbox', { name: /Report/ })).toBeInTheDocument()
  expect(screen.queryByText(/Nothing found|No PDFs/)).not.toBeInTheDocument()
})

it('gives the space of a cancelled upload back, and forgets everything with the session', async () => {
  noted('half', pdf('half.pdf'))
  vi.mocked(uploadState).mockResolvedValue(state('half', { state: 'receiving', received_bytes: 4 }))
  await open()
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel half.pdf' }))
  await waitFor(() => expect(calls('file.upload.cancel')).toEqual([{ upload_id: 'half' }]))
  await waitFor(() => expect(screen.queryByTestId('add-row')).not.toBeInTheDocument())
  await choose(pdf('later.pdf'))
  act(() => clearTabResidue())
  await waitFor(() => expect(screen.queryByTestId('add-row')).not.toBeInTheDocument())
})
