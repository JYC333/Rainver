import { act, fireEvent, render, screen } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes, useMatch, useNavigate } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AskSpacePage from '../AskSpacePage'
import { toast } from 'sonner'
import { clearSessionResidue } from '../../../lib/sessionResidue'
import type { AskSpaceResponse } from '../../../types/api'
import { askSpaceApi, knowledgeApi } from '../../../api/client'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: useMatch('/spaces/:spaceId/*')?.params.spaceId, userId: 'reader' }),
}))

vi.mock('../../../api/client', () => ({
  askSpaceApi: { think: vi.fn() },
  knowledgeApi: { claimCandidatePacket: vi.fn(), maintenanceScan: vi.fn() },
}))

function answer(space: string): AskSpaceResponse {
  return {
    space_id: space, generated_at: '2026-01-01T00:00:00Z', query: 'Question',
    requested_domains: ['knowledge'], domains: [{ domain: 'knowledge', object_types: [], brief: null, items: [], total: 0, artifact_id: 'brief' }],
    combined_answer: `Answer from ${space}`, synthesized: true, canonical_write_performed: false,
    session_artifact_id: 'session', provenance: [], claim_trajectories: [],
    follow_ups: [{ kind: 'maintenance_scan', label: 'Run scan', source_artifact_ids: [] }],
    gap_summary: { stale_count: 0, thin_count: 0, low_coverage_domains: [],
      uncited_claim_count: 0, contradiction_count: 0, missing_topic_count: 0 },
  }
}

function TestRoutes() {
  const navigate = useNavigate()
  return <>
    <Link to="/spaces/B/ask-space">Switch to B</Link>
    <Link to="/spaces/A/ask-space">New A entry</Link>
    <button onClick={() => navigate(-1)}>Back</button>
    <Routes>
      <Route path="/spaces/:spaceId/ask-space" element={<AskSpacePage />} />
      <Route path="/spaces/:spaceId/artifacts/:id" element={<h1>Artifact detail</h1>} />
    </Routes>
  </>
}

function renderPage() {
  return render(<MemoryRouter initialEntries={['/spaces/A/ask-space']}
    future={{ v7_relativeSplatPath: true, v7_startTransition: true }}><TestRoutes /></MemoryRouter>)
}

function submit(question: string) {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: question } })
  fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
}

describe('AskSpacePage', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    clearSessionResidue()
  })

  it('sends one question while it is in flight, however often Enter is pressed', () => {
    vi.mocked(askSpaceApi.think).mockImplementation(() => new Promise(() => {}))
    renderPage()
    const question = screen.getByPlaceholderText(/What do you want to know/)
    fireEvent.change(question, { target: { value: 'What did we decide?' } })

    fireEvent.keyDown(question, { key: 'Enter' })
    fireEvent.keyDown(question, { key: 'Enter' })

    expect(askSpaceApi.think).toHaveBeenCalledTimes(1)
  })

  it.each(['success', 'error'])('isolates a late %s after switching from A to B', async outcome => {
    let resolve!: (value: AskSpaceResponse) => void
    let reject!: (error: Error) => void
    vi.mocked(askSpaceApi.think)
      .mockResolvedValueOnce(answer('A'))
      .mockImplementationOnce(() => new Promise((ok, fail) => { resolve = ok; reject = fail }))
      .mockResolvedValueOnce(answer('B'))
    renderPage()
    submit('First A question')
    await screen.findByText('Answer from A')
    const scan = screen.getByRole('button', { name: 'Run scan' })
    let failScan!: (error: Error) => void
    vi.mocked(knowledgeApi.maintenanceScan).mockImplementationOnce(() => new Promise((_, fail) => { failScan = fail }))
    fireEvent.click(scan)
    expect(knowledgeApi.maintenanceScan).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ spaceId: 'A' }))
    submit('Second A question')
    const options = vi.mocked(askSpaceApi.think).mock.calls[1][2]
    expect(options?.spaceId).toBe('A')
    fireEvent.click(screen.getByText('Switch to B'))
    expect(options?.signal?.aborted).toBe(true)
    expect(screen.getByRole('textbox')).toHaveValue('')
    expect(screen.queryByText('Answer from A')).toBeNull()
    expect(screen.queryByText('Run scan')).toBeNull()
    expect(screen.queryByText('Session')).toBeNull()
    expect(screen.queryByText('Brief')).toBeNull()
    submit('Question in B')
    await screen.findByText('Answer from B')
    await act(async () => {
      if (outcome === 'success') resolve(answer('A'))
      else reject(new Error('A failed'))
      failScan(new Error('A scan failed'))
    })
    expect(screen.queryByText('Answer from A')).toBeNull()
    expect(screen.getByText('Answer from B')).toBeVisible()
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('restores the originating history entry without replaying the question or a follow-up', async () => {
    vi.mocked(askSpaceApi.think).mockResolvedValueOnce(answer('A'))
    renderPage()
    fireEvent.click(screen.getByText('Memory'))
    fireEvent.click(screen.getByLabelText('Combined answer'))
    fireEvent.click(screen.getByLabelText('Include Memory in combined answer'))
    fireEvent.click(screen.getByLabelText('Claim trajectory'))
    const storageWrite = vi.spyOn(Storage.prototype, 'setItem')
    submit('Original question')
    const session = await screen.findByRole('link', { name: 'Session' })
    expect(session).toHaveAttribute('href', '/spaces/A/artifacts/session')
    fireEvent.click(screen.getByLabelText(/Save \(enables/))
    fireEvent.click(session)
    expect(screen.getByText('Artifact detail')).toBeVisible()
    fireEvent.click(screen.getByText('New A entry'))
    expect(screen.getByRole('textbox')).toHaveValue('')
    expect(screen.queryByText('Answer from A')).toBeNull()
    fireEvent.click(screen.getByText('Back'))
    fireEvent.click(screen.getByText('Back'))
    expect(screen.getByRole('textbox')).toHaveValue('Original question')
    expect(screen.getByText('Answer from A')).toBeVisible()
    expect(screen.getByLabelText(/Save \(enables/)).not.toBeChecked()
    expect(screen.getByLabelText('Combined answer')).toBeChecked()
    expect(screen.getByLabelText('Include Memory in combined answer')).toBeEnabled()
    expect(screen.getByLabelText('Include Memory in combined answer')).toBeChecked()
    expect(screen.getByLabelText('Claim trajectory')).toBeChecked()
    expect(askSpaceApi.think).toHaveBeenCalledTimes(1)
    expect(knowledgeApi.claimCandidatePacket).not.toHaveBeenCalled()
    expect(knowledgeApi.maintenanceScan).not.toHaveBeenCalled()
    expect(storageWrite).not.toHaveBeenCalled()
    storageWrite.mockRestore()
    fireEvent.click(screen.getByRole('link', { name: 'Brief' }))
    act(() => clearSessionResidue())
    fireEvent.click(screen.getByText('Back'))
    expect(screen.getByRole('textbox')).toHaveValue('')
    expect(screen.queryByText('Answer from A')).toBeNull()
  })
})
