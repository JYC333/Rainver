import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {toast} from 'sonner'
import { activityApi, captureApi } from '../../../api/client'
import { ApiRequestError } from '../../../api/transport'
import { clearTabResidue } from '../../../lib/sessionResidue'
import CapturePage from '../CapturePage'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ personalSpaceId: 'personal-1' }) }))
vi.mock('../../../api/client', () => ({ activityApi: { upload: vi.fn() }, captureApi: { create: vi.fn() } }))

const track = { stop: vi.fn() }
const recorders: Array<{ stop: () => void; ondataavailable: (event: { data: Blob }) => void }> = []

beforeEach(() => {
  recorders.length = 0
  vi.stubGlobal('navigator', {
    ...navigator,
    mediaDevices: { getUserMedia: vi.fn(async () => ({ getTracks: () => [track] })) },
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function stubRecorder(construct: () => void = () => {}) {
  vi.stubGlobal('MediaRecorder', vi.fn(function (this: Record<string, unknown>) {
    construct()
    this.state = 'inactive'
    this.mimeType = 'audio/webm'
    this.start = vi.fn(() => { this.state = 'recording' })
    this.stop = vi.fn(() => {
      this.state = 'inactive'
      ;(this.onstop as (() => void) | null)?.()
    })
    recorders.push(this as never)
  }))
}

function renderPage() {
  return render(<MemoryRouter initialEntries={['/capture']}><CapturePage /><LocationProbe /></MemoryRouter>)
}

function LocationProbe() {
  return <output aria-label="Current route">{useLocation().pathname}</output>
}

const receipt = {
  activity_id: 'captured-1', destination: 'personal_inbox', space_id: 'personal-1',
  project_id: null, visibility: 'private', status: 'raw', note_id: null, note_title: null, block_id: null,
} as const

it('replays the same private URL capture after a lost response, then opens the saved record', async () => {
  vi.mocked(captureApi.create).mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(receipt)
  renderPage()
  fireEvent.change(screen.getByRole('textbox', { name: 'Text or link to capture' }), { target: { value: ' https://example.com/article ' } })
  fireEvent.click(screen.getByRole('button', { name: 'Capture' }))
  await waitFor(() => expect(toast.error).toHaveBeenCalled())

  const first = vi.mocked(captureApi.create).mock.calls[0]
  expect(first).toEqual([{ text: 'https://example.com/article', destination: 'personal_inbox' }, expect.any(String), 'personal-1'])
  fireEvent.click(screen.getByRole('button', { name: 'Capture' }))
  await waitFor(() => expect(screen.getByLabelText('Current route')).toHaveTextContent('/spaces/personal-1/activity/captured-1'))
  expect(vi.mocked(captureApi.create).mock.calls[1]).toEqual(first)
})

it('clears the draft on session invalidation and ignores the old save receipt', async () => {
  let finish!: (value: typeof receipt) => void
  vi.mocked(captureApi.create).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  renderPage()
  fireEvent.change(screen.getByRole('textbox', { name: 'Text or link to capture' }), { target: { value: 'Private draft' } })
  fireEvent.click(screen.getByRole('button', { name: 'Capture' }))
  expect(captureApi.create).toHaveBeenCalledOnce()
  act(() => clearTabResidue())
  await act(async () => finish(receipt))
  expect(screen.getByRole('textbox', { name: 'Text or link to capture' })).toHaveValue('')
  expect(screen.getByLabelText('Current route')).toHaveTextContent('/capture')
  expect(toast.success).not.toHaveBeenCalled()
})

it('retains a pending text key when a different draft is refused', async () => {
  vi.mocked(captureApi.create)
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockRejectedValueOnce(new ApiRequestError('Refused', 422))
    .mockResolvedValueOnce(receipt)
  renderPage()
  const input = screen.getByRole('textbox', { name: 'Text or link to capture' })
  const submit = screen.getByRole('button', { name: 'Capture' })
  for (const value of ['Draft A', 'Draft B']) {
    fireEvent.change(input, { target: { value } })
    fireEvent.click(submit)
    await waitFor(() => expect(submit).toBeEnabled())
  }
  fireEvent.change(input, { target: { value: ' Draft A ' } })
  fireEvent.click(submit)
  await waitFor(() => expect(screen.getByLabelText('Current route')).toHaveTextContent('/activity/captured-1'))
  const [first, second, third] = vi.mocked(captureApi.create).mock.calls
  expect(second?.[1]).not.toBe(first?.[1])
  expect(third).toEqual(first)
})

it.each([404, 410])('keeps the original text key when recovery of an invalid receipt returns %s', async status => {
  vi.mocked(captureApi.create)
    .mockResolvedValueOnce(undefined as never)
    .mockRejectedValueOnce(new ApiRequestError('Receipt unavailable', status))
    .mockResolvedValueOnce(receipt)
  renderPage()
  fireEvent.change(screen.getByRole('textbox', { name: 'Text or link to capture' }), { target: { value: 'My draft' } })
  const submit = screen.getByRole('button', { name: 'Capture' })
  for (const callCount of [1, 2]) {
    fireEvent.click(submit)
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(callCount))
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Current route')).toHaveTextContent('/capture')
  }
  fireEvent.click(submit)
  await waitFor(() => expect(screen.getByLabelText('Current route')).toHaveTextContent('/activity/captured-1'))
  const calls = vi.mocked(captureApi.create).mock.calls
  expect(calls).toEqual([calls[0], calls[0], calls[0]])
})

describe('CapturePage voice recording', () => {
  it.each([false, true])('only uploads a recording when Stop & save was used (%s)', async shouldSave => {
    stubRecorder()
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: /Record voice/ }))
    const save = await screen.findByRole('button', { name: /Stop & save/ })
    recorders[0]!.ondataavailable({ data: new Blob(['voice']) })
    if (shouldSave) fireEvent.click(save)
    else act(() => { recorders[0]!.stop() })

    if (shouldSave) {
      await waitFor(() => expect(activityApi.upload).toHaveBeenCalledWith(expect.any(File), { kind: 'voice', spaceId: 'personal-1', key: expect.any(String) }))
    } else {
      expect(activityApi.upload).not.toHaveBeenCalled()
      expect(toast.error).toHaveBeenCalledWith('Recording stopped before it was saved')
      expect(screen.getByRole('button', { name: /Record voice/ })).toBeEnabled()
    }
  })

  it('releases the microphone when the page is left mid-recording, saving nothing', async () => {
    stubRecorder()
    const view = renderPage()
    fireEvent.click(screen.getByRole('button', { name: /Record voice/ }))
    await screen.findByText(/Recording/)

    view.unmount()

    expect(recorders[0]!.stop).toHaveBeenCalled()
    expect(track.stop).toHaveBeenCalled()
    expect(activityApi.upload).not.toHaveBeenCalled()
  })

  it('releases late permission after leaving and requests it only once', async () => {
    stubRecorder()
    let grant!: (stream: MediaStream) => void
    vi.mocked(navigator.mediaDevices.getUserMedia).mockReturnValue(
      new Promise(resolve => { grant = resolve }),
    )
    const view = renderPage()
    const button = screen.getByRole('button', { name: /Record voice/ })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1)
    view.unmount()
    grant({ getTracks: () => [track] } as unknown as MediaStream)
    await waitFor(() => expect(track.stop).toHaveBeenCalledTimes(1))
    expect(recorders).toHaveLength(0)
    expect(activityApi.upload).not.toHaveBeenCalled()
  })

  it('blocks text and file submission while waiting for the microphone', async () => {
    stubRecorder()
    let grant!: (stream: MediaStream) => void
    vi.mocked(navigator.mediaDevices.getUserMedia).mockReturnValueOnce(new Promise(resolve => { grant = resolve }))
    const view = renderPage()
    fireEvent.change(screen.getByRole('textbox', { name: 'Text or link to capture' }), { target: { value: 'A note' } })
    fireEvent.click(screen.getByRole('button', { name: 'Record voice' }))
    expect(screen.getByRole('button', { name: 'Capture' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Attach file' })).toBeDisabled()
    fireEvent.submit(view.container.querySelector('form')!)
    fireEvent.change(view.container.querySelector('input[type=file]')!, { target: { files: [new File(['text'], 'notes.txt')] } })
    expect(captureApi.create).not.toHaveBeenCalled()
    expect(activityApi.upload).not.toHaveBeenCalled()
    await act(async () => grant({ getTracks: () => [track] } as unknown as MediaStream))
    expect(await screen.findByRole('button', { name: 'Stop & save' })).toBeEnabled()
  })

  it('retries the original recording and request key after a lost response', async () => {
    stubRecorder()
    vi.mocked(activityApi.upload)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ job_id: 'job', activity_id: 'activity', status: 'queued' })
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Record voice' }))
    const stop = await screen.findByRole('button', { name: 'Stop & save' })
    recorders[0]!.ondataavailable({ data: new Blob(['first voice data']) })
    fireEvent.click(stop)
    const retry = await screen.findByRole('button', { name: 'Retry upload' })
    expect(screen.getByRole('button', { name: 'Record voice' })).toBeDisabled()
    fireEvent.click(retry)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Upload queued for Activity Inbox'))
    const [first, second] = vi.mocked(activityApi.upload).mock.calls
    expect(second?.[0]).toBe(first?.[0])
    expect(second?.[1]).toEqual(first?.[1])
  })

  it('releases the microphone when the recorder cannot be created', async () => {
    stubRecorder(() => { throw new Error('unsupported mime type') })
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: /Record voice/ }))

    await waitFor(() => expect(track.stop).toHaveBeenCalled())
  })
})

it('describes an admitted upload as queued before opening the Activity Inbox',async()=>{
 const file=new File(['capture'],'notes.bin',{type:'application/octet-stream'});
 vi.mocked(activityApi.upload).mockResolvedValue({job_id:'job',activity_id:'activity',status:'queued'});
 const view=renderPage();
 fireEvent.change(view.container.querySelector('input[type=file]')!,{target:{files:[file]}});
 await waitFor(()=>expect(toast.success).toHaveBeenCalledWith('Upload queued for Activity Inbox'));
 expect(activityApi.upload).toHaveBeenCalledWith(file,{kind:'file',spaceId:'personal-1',key:expect.any(String)});
});

it('keeps retrying a malformed upload receipt with the same file and key after a replay refusal', async () => {
  const file = new File(['capture'], 'notes.txt', { type: 'text/plain' })
  vi.mocked(activityApi.upload)
    .mockResolvedValueOnce(undefined as never)
    .mockRejectedValueOnce(new ApiRequestError('Receipt unavailable', 410))
    .mockResolvedValueOnce({ job_id: 'job', activity_id: 'activity', status: 'queued' })
  const view = renderPage()
  fireEvent.change(view.container.querySelector('input[type=file]')!, { target: { files: [file] } })
  for (const callCount of [1, 2]) {
    const retry = await screen.findByRole('button', { name: 'Retry upload' })
    expect(toast.error).toHaveBeenCalledTimes(callCount)
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Current route')).toHaveTextContent('/capture')
    fireEvent.click(retry)
  }
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Upload queued for Activity Inbox'))
  const calls = vi.mocked(activityApi.upload).mock.calls
  expect(calls).toEqual([calls[0], calls[0], calls[0]])
})

it('lets the user replace a file rejected for exceeding the upload limit', async () => {
  vi.mocked(activityApi.upload).mockRejectedValueOnce(new ApiRequestError('Upload too large', 413))
  const view = renderPage()
  fireEvent.change(view.container.querySelector('input[type=file]')!, {
    target: { files: [new File(['capture'], 'large.txt', { type: 'text/plain' })] },
  })
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('25 MB')))
  expect(screen.getByRole('button', { name: 'Attach file' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'Retry upload' })).not.toBeInTheDocument()
})
