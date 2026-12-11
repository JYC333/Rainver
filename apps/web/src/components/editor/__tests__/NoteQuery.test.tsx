import { act, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import type { NoteQueryResult } from '@rainver/protocol'
import { notesApi } from '../../../api/client'
import { NoteBlockReferenceScope } from '../NoteBlockReference'
import { defaultNoteQuery, NoteQueryPreview } from '../NoteQuery'

const item = (title: string): NoteQueryResult => ({
  items: [{ id: title, title, excerpt: `${title} summary`, status: 'active' }],
  has_more: false,
})

it('drops old results and aborts a previous Space request when the scope changes', async () => {
  let resolveOld!: (value: NoteQueryResult) => void
  const request = vi.spyOn(notesApi, 'evaluateQuery')
    .mockResolvedValueOnce(item('Old result'))
    .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
    .mockResolvedValueOnce(item('New result'))

  const current = () => true
  const view = (spaceId: string) => <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
    <NoteBlockReferenceScope.Provider value={{ spaceId, isCurrent: current, hostNoteId: 'host' }}>
      <NoteQueryPreview attrs={defaultNoteQuery} />
    </NoteBlockReferenceScope.Provider>
  </MemoryRouter>
  try {
    const { rerender } = render(view('first-space'))
    await screen.findByText('Old result summary')
    act(() => window.dispatchEvent(new Event('focus')))
    expect(screen.getByText('Old result summary')).toBeInTheDocument()
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    const oldSignal = request.mock.calls[1]?.[1].signal
    rerender(view('second-space'))
    expect(screen.queryByText('Old result summary')).toBeNull()
    await screen.findByRole('link', { name: 'New result' })
    expect(oldSignal?.aborted).toBe(true)
    await act(async () => resolveOld(item('Stale response')))
    expect(screen.queryByText('Stale response summary')).toBeNull()
    expect(request.mock.calls[2]?.[1].spaceId).toBe('second-space')
  } finally {
    request.mockRestore()
  }
})

it('shares identical reads, keeps results during revalidation and clears hidden or rejected results', async () => {
  const request = vi.spyOn(notesApi, 'evaluateQuery').mockResolvedValue(item('Shared result'))
  const current = () => true
  try {
    render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <NoteBlockReferenceScope.Provider value={{ spaceId: 'space', isCurrent: current, hostNoteId: 'host' }}>
        <NoteQueryPreview attrs={defaultNoteQuery} />
        <NoteQueryPreview attrs={{ ...defaultNoteQuery, view: 'table' }} />
      </NoteBlockReferenceScope.Provider>
    </MemoryRouter>)
    expect(await screen.findAllByText('Shared result summary')).toHaveLength(2)
    expect(request).toHaveBeenCalledTimes(1)

    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(screen.queryAllByText('Shared result summary')).toHaveLength(0)
    expect(request).toHaveBeenCalledTimes(1)

    visibility.mockReturnValue('visible')
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(await screen.findAllByText('Shared result summary')).toHaveLength(2)
    act(() => window.dispatchEvent(new Event('focus')))
    expect(request).toHaveBeenCalledTimes(2)

    request.mockRejectedValueOnce(new Error('denied'))
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(screen.queryAllByText('Shared result summary')).toHaveLength(0)
    expect(request).toHaveBeenCalledTimes(3)
  } finally {
    vi.restoreAllMocks()
  }
})
