import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { toast } from 'sonner'
import type { WorkDocAgentProblem, WorkDocAgentOptionDto, WorkDocsStateDto } from '@rainver/protocol'
import type { NoteCollection, NoteTreeEntry } from '../../../../types/api'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const api = vi.hoisted(() => ({
  state: vi.fn(), agents: vi.fn(), updateSettings: vi.fn(), ensureStructure: vi.fn(), consolidate: vi.fn(), backfill: vi.fn(), cancelBackfill: vi.fn(), resumeBackfill: vi.fn(),
  share: vi.fn(), resolve: vi.fn(), deprecate: vi.fn(), releaseDocuments: vi.fn(), liftConfidential: vi.fn(), exportZip: vi.fn(),
}))
vi.mock('../../../../api/client', () => ({ workDocsApi: api }))
vi.mock('../../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: 'space-1', spaces: [], personalSpaceId: 'personal-1' }) }))

import { makeState } from './workDocsFixture'
import { WorkDocsPanel } from '../WorkDocsPanel'
import { workDocExcerpt, workDocLabel, workDocName, workDocNumber } from '../workDocNames'
import { modelRefusal } from '../workDocsModelRefusal'
import { ApiRequestError } from '../../../../api/transport'
import { NotesListPane } from '../../../knowledge/NotesListPane'
import { ProjectDocumentsOverview, ProjectFolderEntry } from '../../../knowledge/notes-tree/ProjectDocuments'

const entry = (over: Partial<WorkDocsStateDto['entries'][number]>): WorkDocsStateDto['entries'][number] => ({
  id: 'e1', kind: 'decision', summary: 'Use BM25 as the recall baseline.', detail: null, topic: null, audience: 'project',
  status: 'pending', review_reason: null, suggestion: null,
  source: { kind: 'conversation', session_id: 's1', message_id: null, occurred_at: '2026-12-01T00:00:00.000Z' },
  applied_note_id: null, applied_version: null, created_at: '2026-12-01T00:00:00.000Z', restriction: null, shareable: null, ...over,
})

const folder = { id: 'f1', space_id: 'space-1', parent_id: 'root', name: '项目文档', system_role: 'normal', sort_order: 0, is_system: false, is_hidden: false, created_at: '', updated_at: '' } as NoteCollection
const note = (id: string, title: string) => ({ id, title, excerpt: null, placements: [], updated_at: '2026-12-02T00:00:00.000Z' }) as unknown as NoteTreeEntry
const notes = [note('n0', '00. 顶层：项目索引与阅读协议'), note('n1', '10. 检索：召回方案'), note('n2', '95. 旧稿：早期方案')]

/** The panel around the folder entry, folder status and document list it decorates in Project Notes. */
const renderPanel = (props: { onNotesChanged?: () => void; searching?: boolean } = {}) => render(
  <MemoryRouter><WorkDocsPanel projectId="p1" providers={[]} onNotesChanged={props.onNotesChanged}>
    <ProjectFolderEntry folder={folder} select={() => {}} />
    <ProjectDocumentsOverview folder={folder} />
    <NotesListPane loading={false} hasSpace hasCollections collection={folder} notes={notes} searching={props.searching ?? false} creating={false} canCreateNote
      onOpen={() => {}} onNew={() => {}} titleFor={id => notes.find(row => row.id === id)!.title} folderNamesFor={() => []} />
  </WorkDocsPanel></MemoryRouter>,
)
const openMenu = async () => {
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Folder actions for Project docs' }), { key: 'Enter' })
  return screen.findByRole('menu')
}
const openItem = async (name: string) => {
  fireEvent.click(within(await openMenu()).getByRole('menuitem', { name }))
  return screen.findByRole('dialog')
}
type Suggestion = NonNullable<WorkDocsStateDto['entries'][number]['suggestion']>
const suggestion = (over: Partial<Suggestion> = {}): Suggestion => ({ note_id: 'n0', text: 'Suggested text', reason: 'Change the positioning?', replaces: 0, target: { note_id: 'n0', title: '00. 顶层：项目索引与阅读协议', section: null, is_new: false, group_number: null }, current: null, entry_ids: ['e1'], ...over })
const waiting = (over: Partial<WorkDocsStateDto['entries'][number]> = {}) => entry({ status: 'needs_review', review_reason: 'suggestion', suggestion: suggestion(), ...over })
const doc = (note_id: string, slot_code: string, status: 'active' | 'deprecated' = 'active'): WorkDocsStateDto['documents'][number] => ({
  note_id, title: notes.find(row => row.id === note_id)!.title, slot_code, group_number: null, status, version: 1, updated_at: '2026-12-02T00:00:00.000Z', collection_id: null, superseded: false,
})
const agentRow = (over: Partial<WorkDocAgentOptionDto> = {}): WorkDocAgentOptionDto => ({
  agent_id: 'a1', runtime_profile_id: 'p1', agent_name: 'Archivist', profile_name: 'Default', runtime_name: 'Claude Code', model_name: null, host_name: 'Desk', billing: 'login', problem: null, models: [], ...over,
})
/** Settings organised by the Agent, with what stands in its way for this viewer. */
const byAgent = (problem: WorkDocAgentProblem | null = null, model: string | null = null) => {
  const { settings } = makeState()
  return { ...settings, executor: { kind: 'agent' as const, agent_id: 'a1', runtime_profile_id: 'p1', model }, executor_agent: agentRow({ problem }), executor_problem: problem }
}
const job = (status: WorkDocsStateDto['jobs'][number]['status']): WorkDocsStateDto['jobs'][number] => ({
  id: 'j1', kind: 'consolidate', status, run_id: 'r1', entry_count: 1, range_from: null, range_to: null, truncated_at: null, error_code: null, agent_model: null, backfill_id: null, created_at: '2026-12-02T00:00:00.000Z', finished_at: null,
})

describe('WorkDocsPanel', () => {
  beforeEach(() => { for (const fn of Object.values(api)) fn.mockReset() })
  afterEach(() => { vi.useRealTimers() })

  it('orders the folder menu and opens each entry on its own content', async () => {
    api.state.mockResolvedValue(makeState({ entries: [waiting(), entry({ id: 'e2', status: 'applied', summary: 'Already written.' })] }))
    renderPanel()
    const menu = await openMenu()
    expect(within(menu).getAllByRole('menuitem').map(item => item.textContent?.trim())).toEqual([
      'Changes to confirm (1)', 'AI organising log', 'Organise now', 'Backfill history', 'Export Markdown', 'Automatic organisation settings',
    ])
    expect(within(menu).getAllByRole('separator')).toHaveLength(2)
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Changes to confirm (1)' }))
    const review = await screen.findByRole('dialog', { name: 'Changes to confirm' })
    expect(within(review).getByLabelText(/^Text to write/)).toBeVisible()
    expect(within(review).queryByText('Already written.')).toBeNull()
    expect(within(review).queryByRole('tab')).toBeNull()
  })

  it('leads from the log to the document a record was written to, and says what a private one is', async () => {
    api.state.mockResolvedValue(makeState({ entries: [entry({ status: 'applied', applied_note_id: 'n0' }), entry({ id: 'e2', audience: 'private', summary: 'My own point.' }), entry({ id: 'e3', summary: 'Waits.' })] }))
    renderPanel()
    const log = await openItem('AI organising log')
    expect(within(log).getByRole('link', { name: 'Written to “00 Project summary”' })).toHaveAttribute('href', expect.stringMatching(/\/projects\/p1\/notes\/n0$/))
    const row = (text: string) => within(within(log).getByText(text).closest('li')!)
    expect(row('My own point.').getByText('Only you')).toBeVisible()
    expect(row('My own point.').queryByText('Waiting')).toBeNull()
    expect(row('Waits.').getByText('Waiting')).toBeVisible()
  })

  it('says why a record stays private, and what is confidential, lifted only by its own button', async () => {
    api.state.mockResolvedValue(makeState({
      entries: [entry({ audience: 'private', summary: 'The supplier quoted 4200.', restriction: 'mail_not_shared' })],
      confidential_marks: [{ id: 'm1', kind: 'excerpt', session_id: 's1', conversation_title: 'Pricing', preview: 'The floor price is 3900', created_at: '2026-12-03T00:00:00.000Z' }],
    }))
    api.liftConfidential.mockResolvedValue({ mark_id: 'm1' })
    renderPanel()
    const log = await openItem('AI organising log')
    expect(within(log).getByText(/owner has not allowed this Project .* allow the Project once under Connectors → Gmail/)).toBeVisible()
    expect(within(log).getByText('The floor price is 3900')).toBeVisible()
    expect(within(log).getByText(/^Passage · Pricing/)).toBeVisible()
    fireEvent.click(within(log).getByRole('button', { name: 'Lift the confidential mark: The floor price is 3900' }))
    await waitFor(() => expect(api.liftConfidential).toHaveBeenCalledWith('p1', 'm1', expect.any(String)))
  })

  it('counts an unsettled record nowhere, and lets the person settle it from the log', async () => {
    api.state.mockResolvedValue(makeState({ entries: [entry({ status: 'unplaced', review_reason: 'low_confidence', summary: 'First batch is 40 or 60.', suggestion: suggestion({ reason: 'Is the first batch 40 or 60?' }) })] }))
    api.resolve.mockResolvedValue({ status: 'applied', note_id: 'n0' })
    renderPanel()
    expect(within(await openMenu()).queryByRole('menuitem', { name: /Changes to confirm/ })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: 'AI organising log' }))
    const log = await screen.findByRole('dialog')
    expect(within(log).getByText('Place not settled')).toBeVisible()
    expect(within(log).getByText(/Is the first batch 40 or 60\? It keeps its words/)).toBeVisible()
    fireEvent.click(within(log).getByRole('button', { name: 'Settle it here' }))
    const review = await screen.findByRole('dialog', { name: 'Changes to confirm' })
    fireEvent.click(within(review).getByRole('button', { name: 'Confirm and write' }))
    await waitFor(() => expect(api.resolve).toHaveBeenCalledWith(expect.objectContaining({ entry_id: 'e1', decision: 'apply' }), expect.any(String)))
  })

  it('marks what only this person reads, and opens it to the Project only after they confirm the named documents', async () => {
    api.state.mockResolvedValue(makeState({ documents: [doc('n0', '00'), doc('n1', '10')], held: { note_ids: ['n1'], restorable: [], mail: true, others_read_project: true }, withheld_documents: 2 }))
    api.releaseDocuments.mockResolvedValue({ released: 1 })
    renderPanel()
    expect(await screen.findByText(/Only you can read 1 of these documents/)).toBeVisible()
    expect(screen.getByText(/Documents not listed for you: 2/)).toBeVisible()
    expect(screen.getAllByText('Only you can read this')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Let the Project read them' }))
    const confirm = await screen.findByRole('dialog', { name: 'Let everyone in the Project read these documents?' })
    expect(within(confirm).getByText('10 检索：召回方案')).toBeVisible()
    expect(api.releaseDocuments).not.toHaveBeenCalled()
    fireEvent.click(within(confirm).getByRole('button', { name: 'Let the Project read them' }))
    await waitFor(() => expect(api.releaseDocuments).toHaveBeenCalledWith('p1', ['n1'], expect.any(String)))
  })

  it('says that opening also tells the names deleted documents left, and counts only what is there as documents', async () => {
    api.state.mockResolvedValue(makeState({ documents: [doc('n0', '00'), doc('n1', '10')], held: { note_ids: ['n1', 'gone-1', 'gone-2'], restorable: [], mail: false, others_read_project: true } }))
    api.releaseDocuments.mockResolvedValue({ released: 1 })
    renderPanel()
    expect(await screen.findByText(/Only you can read 1 of these documents/)).toBeVisible()
    expect(screen.getByText(/Documents of yours that were deleted for good or moved out of the Project: 2/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Let the Project read them' }))
    const confirm = await screen.findByRole('dialog', { name: 'Let everyone in the Project read these documents?' })
    expect(within(confirm).getByText(/also opens the directory names.*: 2/)).toBeVisible()
    fireEvent.click(within(confirm).getByRole('button', { name: 'Let the Project read them' }))
    await waitFor(() => expect(api.releaseDocuments).toHaveBeenCalledWith('p1', ['n1', 'gone-1', 'gone-2'], expect.any(String)))
  })

  it('says that what is in the trash opens in full once it is restored, by its name, and never as only a name it left', async () => {
    api.state.mockResolvedValue(makeState({ documents: [doc('n0', '00')], held: { note_ids: ['t1'], restorable: [{ note_id: 't1', title: '12. 报价：供应商报价比较', slot_code: '12', superseded: false }], mail: false, others_read_project: true } }))
    renderPanel()
    expect(await screen.findByText(/In the trash or archived: 1/)).toBeVisible()
    expect(screen.queryByText(/deleted for good/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Let the Project read them' }))
    const confirm = await screen.findByRole('dialog', { name: 'Let everyone in the Project read these documents?' })
    expect(within(confirm).getByText(/opened in full as well: 1.*when they are restored/)).toBeVisible()
    expect(within(confirm).getByText('12 报价：供应商报价比较')).toBeVisible()
    expect(within(confirm).queryByText(/also opens the directory names/)).toBeNull()
  })

  it('asks about names alone when names are all that is left', async () => {
    api.state.mockResolvedValue(makeState({ documents: [doc('n0', '00')], held: { note_ids: ['gone-1'], restorable: [], mail: true, others_read_project: true } }))
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: 'Let the Project read them' }))
    const confirm = await screen.findByRole('dialog', { name: 'Let everyone in the Project see these names?' })
    expect(within(confirm).getByText(/No document text is/)).toBeVisible()
    expect(within(confirm).queryByText(/in full/)).toBeNull()
  })

  it('opens more than one request holds as exactly those confirmed, in several, and stops at the first that fails', async () => {
    const held = Array.from({ length: 450 }, (_, i) => `h${i}`)
    api.state.mockResolvedValue(makeState({ documents: [doc('n0', '00')], held: { note_ids: held, restorable: [], mail: false, others_read_project: true } }))
    api.releaseDocuments.mockResolvedValueOnce({ released: 0 }).mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ released: 0 })
    renderPanel()
    const confirm = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Let the Project read them' }))
      const dialog = await screen.findByRole('dialog', { name: 'Let everyone in the Project see these names?' })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Let the Project read them' }))
    }
    await confirm()
    await waitFor(() => expect(api.releaseDocuments).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Let the Project read them' })).toBeEnabled())
    expect(api.releaseDocuments).toHaveBeenCalledTimes(2)
    api.releaseDocuments.mockClear()
    await confirm()
    await waitFor(() => expect(api.releaseDocuments).toHaveBeenCalledTimes(3))
    // The state read since says all are held: the part without an answer goes first, as it was, then the others.
    expect(api.releaseDocuments.mock.calls.map(call => call[1])).toEqual([held.slice(200, 400), held.slice(0, 200), held.slice(400)])
  })

  it('is one release from the first request until the state is read again: nothing starts another, and it is read once', async () => {
    const held = Array.from({ length: 450 }, (_, i) => `h${i}`), notesChanged = vi.fn()
    const holding = (note_ids: string[]) => makeState({ documents: [doc('n0', '00')], held: { note_ids, restorable: [], mail: false, others_read_project: true } })
    const waits: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = []
    const later = () => new Promise<unknown>((resolve, reject) => { waits.push({ resolve, reject }) })
    const button = () => screen.getByRole('button', { name: 'Let the Project read them' })
    const confirm = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Let the Project read them' }))
      const yes = within(await screen.findByRole('dialog', { name: 'Let everyone in the Project see these names?' })).getByRole('button', { name: 'Let the Project read them' })
      // Twice in one go, before anything is drawn again.
      act(() => { yes.click(); yes.click() })
    }
    const answer = async (settle: () => void) => { await act(async () => { settle(); await Promise.resolve() }) }
    const sizes = () => api.releaseDocuments.mock.calls.map(call => call[1].length)
    api.state.mockResolvedValue(holding(held))
    api.releaseDocuments.mockImplementation(later)
    renderPanel({ onNotesChanged: notesChanged })
    await confirm()
    await waitFor(() => expect(waits).toHaveLength(1))
    const reads = api.state.mock.calls.length
    expect(sizes()).toEqual([200])
    expect(button()).toBeDisabled()

    // Between two requests, and while the second is out.
    await answer(() => waits[0]!.resolve({ released: 200 }))
    await waitFor(() => expect(waits).toHaveLength(2))
    expect(button()).toBeDisabled()
    fireEvent.click(button())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.state).toHaveBeenCalledTimes(reads)
    expect(notesChanged).not.toHaveBeenCalled()

    // The second fails: no third, and it is still held off until what was opened has been read again.
    api.state.mockImplementationOnce(later)
    await answer(() => waits[1]!.reject(new Error('offline')))
    await waitFor(() => expect(waits).toHaveLength(3))
    expect(sizes()).toEqual([200, 200])
    expect(api.state).toHaveBeenCalledTimes(reads + 1)
    expect(notesChanged).toHaveBeenCalledTimes(1)
    expect(button()).toBeDisabled()
    await answer(() => waits[2]!.resolve(holding(held.slice(200))))
    await waitFor(() => expect(button()).toBeEnabled())
    expect(screen.getByText(/deleted for good or moved out of the Project: 250/)).toBeVisible()

    // What is left goes as it is confirmed now; the part that got no answer keeps its key.
    const unanswered = api.releaseDocuments.mock.calls[1]!
    await confirm()
    await waitFor(() => expect(waits).toHaveLength(4))
    expect(api.releaseDocuments.mock.calls[2]).toEqual(unanswered)
    await answer(() => waits[3]!.resolve({ released: 200 }))
    await waitFor(() => expect(waits).toHaveLength(5))
    api.state.mockResolvedValue(holding([]))
    await answer(() => waits[4]!.resolve({ released: 50 }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Let the Project read them' })).toBeNull())
    expect(api.releaseDocuments.mock.calls.slice(2).flatMap(call => call[1])).toEqual(held.slice(200))
    expect(notesChanged).toHaveBeenCalledTimes(2)
  })

  describe('a release whose end could not be read', () => {
    const many = Array.from({ length: 450 }, (_, i) => `h${i}`)
    const holding = (note_ids: string[]) => makeState({ documents: [doc('n0', '00')], held: { note_ids, restorable: [], mail: false, others_read_project: true } })
    const down = () => new ApiRequestError('Unavailable', 503)
    const button = (name = 'Let the Project read them') => screen.getByRole('button', { name })
    const confirm = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Let the Project read them' }))
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Let the Project read them' }))
    }
    /** The first part is opened, the second gets no answer, and neither does the read after it. */
    const half = async (failure: Error = down()) => {
      api.state.mockResolvedValue(holding(many))
      api.releaseDocuments.mockResolvedValueOnce({ released: 200 }).mockRejectedValueOnce(failure).mockResolvedValue({ released: 0 })
      renderPanel()
      await screen.findByRole('button', { name: 'Let the Project read them' })
      api.state.mockRejectedValue(down())
      await confirm()
      await waitFor(() => expect(button()).toBeEnabled())
      expect(await screen.findByText(/The latest state could not be read/)).toBeVisible()
      expect(screen.getByText(/deleted for good or moved out of the Project: 250/)).toBeVisible()
      return api.releaseDocuments.mock.calls.slice()
    }
    const sent = () => api.releaseDocuments.mock.calls.slice(2)

    it('offers and sends only what is left: the part without an answer as it was under its key, the rest under another', async () => {
      const before = await half()
      await confirm()
      await waitFor(() => expect(sent()).toHaveLength(2))
      expect(sent()[0]).toEqual(before[1])
      expect(sent()[1]![1]).toEqual(many.slice(400))
      expect(new Set(api.releaseDocuments.mock.calls.map(call => call[2])).size).toBe(3)
      // Nothing is left to offer, though the state still cannot be read: that is said, once, and can be tried again.
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Let the Project read them' })).toBeNull())
      await waitFor(() => expect(button('Refresh')).toBeEnabled())
      expect(screen.getAllByText(/The latest state could not be read/)).toHaveLength(1)
      const said = vi.mocked(toast.error).mock.calls.length, reads = api.state.mock.calls.length
      fireEvent.click(button('Refresh'))
      await waitFor(() => expect(api.state).toHaveBeenCalledTimes(reads + 1))
      await waitFor(() => expect(button('Refresh')).toBeEnabled())
      expect(screen.getAllByText(/The latest state could not be read/)).toHaveLength(1)
      expect(toast.error).toHaveBeenCalledTimes(said)
      expect(screen.queryByRole('button', { name: 'Let the Project read them' })).toBeNull()
      api.state.mockResolvedValue(holding([]))
      fireEvent.click(button('Refresh'))
      await waitFor(() => expect(screen.queryByText(/The latest state could not be read/)).toBeNull())
      expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Let the Project read them' })).toBeNull()
      expect(sent()).toHaveLength(2)
    })

    it('reads again and lets go of the controls also when telling the notes page goes wrong', async () => {
      // The fault itself is not hidden: it surfaces as an unhandled rejection, caught here instead of by the runner.
      const listeners = process.listeners('unhandledRejection'), surfaced = vi.fn()
      process.removeAllListeners('unhandledRejection').on('unhandledRejection', surfaced)
      try {
        api.state.mockResolvedValue(holding(['h0', 'h1']))
        api.releaseDocuments.mockResolvedValue({ released: 2 })
        renderPanel({ onNotesChanged: () => { throw new Error('tree') } })
        await screen.findByRole('button', { name: 'Let the Project read them' })
        const reads = api.state.mock.calls.length
        api.state.mockResolvedValue(holding(['later']))
        await confirm()
        await waitFor(() => expect(surfaced).toHaveBeenCalledTimes(1))
        expect(surfaced.mock.calls[0]![0]).toEqual(new Error('tree'))
        expect(api.state).toHaveBeenCalledTimes(reads + 1)
        expect(button()).toBeEnabled()
        await confirm()
        await waitFor(() => expect(api.releaseDocuments).toHaveBeenLastCalledWith('p1', ['later'], expect.any(String)))
        await waitFor(() => expect(surfaced).toHaveBeenCalledTimes(2))
      } finally {
        process.removeAllListeners('unhandledRejection')
        for (const listener of listeners) process.on('unhandledRejection', listener)
      }
    })

    it('reads again when asked; what is held since is offered, and never goes with the part that had no answer', async () => {
      const before = await half()
      let answer!: (value: unknown) => void
      api.state.mockImplementation(() => new Promise(resolve => { answer = resolve }))
      fireEvent.click(button('Refresh'))
      await waitFor(() => expect(button('Refresh')).toBeDisabled())
      expect(button()).toBeDisabled()
      await act(async () => { answer(holding(['new-1', ...many.slice(200)])); await Promise.resolve() })
      await waitFor(() => expect(button()).toBeEnabled())
      expect(screen.queryByText(/The latest state could not be read/)).toBeNull()
      expect(screen.getByText(/deleted for good or moved out of the Project: 251/)).toBeVisible()
      api.state.mockResolvedValue(holding([]))
      await confirm()
      await waitFor(() => expect(sent()).toHaveLength(2))
      expect(sent()[0]).toEqual(before[1])
      expect(sent()[1]![1]).toEqual(['new-1', ...many.slice(400)])
    })

    it('sends nothing again that turns out to have been opened, and believes a later read that holds a document again', async () => {
      const before = await half()
      api.state.mockResolvedValue(holding(['h0', ...many.slice(400)]))
      fireEvent.click(button('Refresh'))
      expect(await screen.findByText(/moved out of the Project: 51/)).toBeVisible()
      await waitFor(() => expect(button()).toBeEnabled())
      await confirm()
      await waitFor(() => expect(sent()).toHaveLength(1))
      expect(sent()[0]![1]).toEqual(['h0', ...many.slice(400)])
      expect(before.map(call => call[2])).not.toContain(sent()[0]![2])
    })

    it('keeps the key while the first attempt is still being carried out, and takes a new one after a refusal', async () => {
      const before = await half(new ApiRequestError('In progress', 409, 'idempotency_in_progress'))
      api.releaseDocuments.mockReset()
      api.releaseDocuments.mockRejectedValueOnce(new ApiRequestError('Not allowed', 403)).mockResolvedValue({ released: 0 })
      await confirm()
      await waitFor(() => expect(button()).toBeEnabled())
      expect(api.releaseDocuments.mock.calls).toEqual([before[1]])
      await confirm()
      await waitFor(() => expect(api.releaseDocuments).toHaveBeenCalledTimes(3))
      expect(api.releaseDocuments.mock.calls[1]![1]).toEqual(many.slice(200, 400))
      expect(api.releaseDocuments.mock.calls[1]![2]).not.toBe(before[1]![2])
    })

    it('does not follow the person into another Project, which starts with its own', async () => {
      let answer!: (value: unknown) => void
      api.state.mockImplementation((id: string) => Promise.resolve(holding(id === 'p1' ? many : ['h0', 'other'])))
      api.releaseDocuments.mockImplementation(() => new Promise(resolve => { answer = resolve }))
      const panel = (id: string) => <MemoryRouter><WorkDocsPanel key={id} projectId={id} providers={[]}><ProjectDocumentsOverview folder={folder} /></WorkDocsPanel></MemoryRouter>
      const { rerender } = render(panel('p1'))
      await confirm()
      await waitFor(() => expect(api.releaseDocuments).toHaveBeenCalledTimes(1))
      rerender(panel('p2'))
      expect(await screen.findByText(/moved out of the Project: 2\./)).toBeVisible()
      expect(button()).toBeEnabled()
      await act(async () => { answer({ released: 200 }); await Promise.resolve() })
      expect(screen.getByText(/moved out of the Project: 2\./)).toBeVisible()
      api.releaseDocuments.mockClear()
      await confirm()
      await waitFor(() => expect(api.releaseDocuments).toHaveBeenCalledWith('p2', ['h0', 'other'], expect.any(String)))
    })
  })

  it('says which of two documents with one number is the earlier one; a directory opens on its present one', async () => {
    const directory = { id: 'd1', name: 'Evaluation platform', goal: 'A platform on its own', acceptance: 'Three teams use it', folder_id: 'f2', groups: [] }
    api.state.mockResolvedValue(makeState({ directories: [directory], documents: [{ ...doc('n2', '00'), collection_id: 'd1', superseded: true }, { ...doc('n1', '00'), collection_id: 'd1' }, { ...doc('n0', '00'), superseded: true }] }))
    renderPanel()
    expect(await screen.findByRole('link', { name: 'Evaluation platform' })).toHaveAttribute('href', expect.stringMatching(/notes\/n1$/))
    expect(screen.getByRole('heading', { name: '00 Project summary (earlier version)' })).toBeVisible()
  })

  it('lists a directory of its own with its goal, and offers its documents under its name', async () => {
    const directory = { id: 'd1', name: 'Evaluation platform', goal: 'A platform on its own', acceptance: 'Three teams use it', folder_id: 'f2', groups: [] }
    api.state.mockResolvedValue(makeState({ directories: [directory], documents: [doc('n0', '00'), { ...doc('n1', '00'), collection_id: 'd1' }], entries: [waiting()] }))
    renderPanel()
    expect(await screen.findByRole('link', { name: 'Evaluation platform' })).toHaveAttribute('href', expect.stringMatching(/notes\/n1$/))
    expect(screen.getByText('Goal: A platform on its own')).toBeVisible()
    expect(screen.getByText('Done when: Three teams use it')).toBeVisible()
  })

  it('leaves the confirmation entry out when nothing waits', async () => {
    api.state.mockResolvedValue(makeState())
    renderPanel()
    expect(within(await openMenu()).queryByRole('menuitem', { name: /Changes to confirm/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Changes to confirm/ })).toBeNull()
  })

  it('goes from the count beside the folder straight to what waits', async () => {
    api.state.mockResolvedValue(makeState({ entries: [waiting()] }))
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: 'Changes to confirm (1)' }))
    expect(within(await screen.findByRole('dialog', { name: 'Changes to confirm' })).getByRole('button', { name: 'Don’t use' })).toBeEnabled()
  })

  it('logs every point once and hands a waiting one over for confirmation', async () => {
    api.state.mockResolvedValue(makeState({ entries: [waiting(), entry({ id: 'e2', status: 'applied', summary: 'Already written.' })], jobs: [{ ...job('failed'), error_code: 'provider_error' }] }))
    api.resolve.mockResolvedValue({})
    renderPanel()
    const log = await openItem('AI organising log')
    expect(within(log).getByText('Already written.')).toBeVisible()
    expect(within(log).getByText('Failed')).toBeVisible()
    expect(within(log).getByText(/It did not finish; nothing was written/)).toBeVisible()
    expect(within(log).queryByText(/provider_error/)).toBeNull()
    expect(within(log).queryByLabelText(/^Text to write/)).toBeNull()
    fireEvent.click(within(log).getByRole('button', { name: 'Go confirm' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Don’t use' }))
    await waitFor(() => expect(api.resolve).toHaveBeenCalledWith({ project_id: 'p1', entry_id: 'e1', decision: 'discard' }, expect.any(String)))
  })

  const three = [
    waiting({ id: 'e1', summary: 'First point.', suggestion: suggestion({ text: 'First text', reason: 'r', entry_ids: ['e1'] }) }),
    waiting({ id: 'e2', summary: 'Second point.', suggestion: suggestion({ text: 'Second text', reason: 'r', entry_ids: ['e2'] }) }),
    waiting({ id: 'e3', summary: 'Third point.', suggestion: suggestion({ text: 'Third text', reason: 'r', entry_ids: ['e3'] }) }),
  ]
  const confirmFromLog = async (summary: string) => {
    const log = await openItem('AI organising log')
    fireEvent.click(within(within(log).getByText(summary).closest('li')!).getByRole('button', { name: 'Go confirm' }))
    return screen.findByRole('dialog', { name: 'Changes to confirm' })
  }

  it('confirms the very item the person came from, and no other one after it', async () => {
    api.state.mockResolvedValue(makeState({ entries: three }))
    api.resolve.mockImplementation(async () => { api.state.mockResolvedValue(makeState({ entries: [three[0]!, three[2]!] })); return { status: 'applied' } })
    renderPanel()
    const review = await confirmFromLog('Second point.')
    expect(within(review).getByLabelText(/^Text to write/)).toHaveValue('Second text')
    expect(within(review).queryByText('First point.')).toBeNull()
    expect(within(review).getByText('Second point.').closest('li')).toHaveFocus()
    fireEvent.click(within(review).getByRole('button', { name: 'Confirm and write' }))
    expect(await within(review).findByText('Written to the documents.')).toBeVisible()
    // Said once: what became of it, not also that it is gone.
    expect(within(review).queryByText(/no longer needs confirmation/)).toBeNull()
    expect(api.resolve.mock.calls.map(([input]) => input)).toEqual([{ project_id: 'p1', entry_id: 'e2', decision: 'apply', text: 'Second text' }])
    expect(within(review).queryByRole('button', { name: /^(Confirm and write|Don’t use)$/ })).toBeNull()
    fireEvent.click(within(review).getByRole('button', { name: 'Show all changes to confirm (2)' }))
    expect(within(review).getAllByRole('listitem').map(row => within(row).getByRole<HTMLTextAreaElement>('textbox').value)).toEqual(['First text', 'Third text'])
  })

  it('offers no other item when the chosen one is settled elsewhere meanwhile', async () => {
    api.state.mockResolvedValue(makeState({ entries: three }))
    renderPanel()
    const review = await confirmFromLog('Second point.')
    api.state.mockResolvedValue(makeState({ entries: [three[0]!, { ...three[1]!, status: 'discarded' }, three[2]!] }))
    fireEvent(document, new Event('visibilitychange'))
    expect(await within(review).findByText(/no longer needs confirmation/)).toBeVisible()
    expect(within(review).queryByRole('textbox')).toBeNull()
  })

  it.each(['count', 'menu'])('shows everything that waits from the %s after one item was open', async way => {
    api.state.mockResolvedValue(makeState({ entries: three }))
    renderPanel()
    fireEvent.keyDown(await confirmFromLog('Second point.'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    if (way === 'count') fireEvent.click(screen.getByRole('button', { name: 'Changes to confirm (3)' }))
    else await openItem('Changes to confirm (3)')
    const review = await screen.findByRole('dialog', { name: 'Changes to confirm' })
    expect(within(review).getAllByRole('listitem')).toHaveLength(3)
    expect(within(review).queryByRole('button', { name: /^Show all/ })).toBeNull()
  })

  it('turns recording off at the revision it shows, with a fresh key', async () => {
    api.state.mockResolvedValue(makeState())
    api.updateSettings.mockResolvedValue({})
    renderPanel()
    const settings = await openItem('Automatic organisation settings')
    expect(within(settings).queryByText(/better-notes|structure/)).toBeNull()
    expect(within(settings).getByText(/may incur model costs/)).toBeVisible()
    fireEvent.click(within(settings).getByRole('switch', { name: 'Record and organise automatically' }))
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledTimes(1))
    const [input, key] = api.updateSettings.mock.calls[0]!
    expect(input).toEqual({ project_id: 'p1', expected_revision: 3, enabled: false })
    expect(key).toMatch(/[0-9a-f-]{36}/)
  })

  it('switches to an Agent only once one is picked, and says what it costs and sees', async () => {
    api.state.mockResolvedValue(makeState())
    api.agents.mockResolvedValue({ items: [agentRow(), agentRow({ agent_id: 'a2', runtime_profile_id: 'p2', agent_name: 'Peer', host_name: 'Other desk', problem: 'agent_host_owner_only' }), agentRow({ agent_id: 'a3', runtime_profile_id: 'p3', agent_name: 'Sleeper', problem: 'agent_offline' })] })
    api.updateSettings.mockResolvedValue({})
    renderPanel()
    const dialog = await openItem('Automatic organisation settings')
    expect(within(dialog).getByRole('radio', { name: /API model/ })).toBeChecked()
    expect(within(dialog).getByRole('button', { name: 'Model provider' })).toBeVisible()
    fireEvent.click(within(dialog).getByRole('radio', { name: /Specified Agent/ }))
    expect(api.updateSettings).not.toHaveBeenCalled()
    expect(await within(dialog).findByText(/Until then the API model is used/)).toBeVisible()
    expect(within(dialog).queryByRole('button', { name: 'Model provider' })).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Agent' }))
    // Another person's computer cannot be chosen; one that is only offline can.
    expect(within(dialog).getByRole('option', { name: /Peer.*Owner only/ })).toHaveAttribute('aria-disabled', 'true')
    expect(within(dialog).getByRole('option', { name: /Sleeper.*Offline/ })).not.toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(within(dialog).getByRole('option', { name: /Archivist/ }))
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ project_id: 'p1', expected_revision: 3, executor: { kind: 'agent', agent_id: 'a1', runtime_profile_id: 'p1' } }, expect.any(String)))
  })

  it('says in every choice whether it uses a native login or the Agent’s own API provider, before anything is saved', async () => {
    api.state.mockResolvedValue(makeState())
    const row = (n: number, over: Partial<WorkDocAgentOptionDto>) => agentRow({ agent_id: `a${n}`, runtime_profile_id: `p${n}`, agent_name: `Agent ${n}`, ...over })
    api.agents.mockResolvedValue({ items: [
      row(1, {}), row(2, { billing: 'provider', model_name: 'acme-1' }), row(3, { billing: 'login_unshared' }), row(4, { billing: 'login_unknown' }),
      row(5, { billing: 'login_none' }), row(6, { billing: 'login_none', problem: 'agent_login_required' }),
    ] })
    renderPanel()
    const dialog = await openItem('Automatic organisation settings')
    fireEvent.click(within(dialog).getByRole('radio', { name: /Specified Agent/ }))
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Agent' }))
    const option = (name: RegExp) => within(dialog).getByRole('option', { name })
    expect(option(/Agent 1.*Native login \(signed in\)/)).not.toHaveAttribute('aria-disabled', 'true')
    expect(option(/Agent 2.*Agent’s own API provider/)).not.toHaveAttribute('aria-disabled', 'true')
    // Never called signed in where the Host did not say so.
    expect(option(/Agent 3.*models without sign-in only/)).not.toHaveTextContent('signed in')
    expect(option(/Agent 4.*login state not confirmed/)).not.toHaveTextContent('signed in')
    expect(option(/Agent 5.*not signed in/)).not.toHaveAttribute('aria-disabled', 'true')
    expect(option(/Agent 6.*No usable login/)).toHaveAttribute('aria-disabled', 'true')
    expect(api.updateSettings).not.toHaveBeenCalled()
  })

  it.each([
    ['the Project has no Agent', () => api.agents.mockResolvedValue({ items: [] }), /no Agent you can use yet/],
    ['none of them can be chosen', () => api.agents.mockResolvedValue({ items: [agentRow({ billing: 'login_none', problem: 'agent_login_required' })] }), /Only Agents on this Project/],
    ['the list did not load', () => api.agents.mockRejectedValue(new Error('down')), /Could not load the Agents/],
  ])('says the API model is still used when %s', async (_what, answer, seen) => {
    api.state.mockResolvedValue(makeState())
    answer()
    renderPanel()
    const dialog = await openItem('Automatic organisation settings')
    fireEvent.click(within(dialog).getByRole('radio', { name: /Specified Agent/ }))
    expect(await within(dialog).findByText(seen)).toBeVisible()
    expect(within(dialog).getByText('Nothing has switched: the API model is still used.')).toBeVisible()
    expect(within(dialog).queryByText(/This switches once you choose/)).toBeNull()
    expect(within(dialog).queryByText(/never used instead/)).toBeNull()
    expect(api.updateSettings).not.toHaveBeenCalled()
  })

  it.each([
    ['provider', /on the API provider bound to this Agent, which is billed/],
    ['login_unshared', /only models it lists without signing in/],
    ['login_unknown', /Whether an account is signed in is not confirmed/],
    ['login_none', /where no account is signed in/],
  ] as const)('explains a saved Agent that runs on %s without claiming a signed-in account', async (billing, said) => {
    const settings = byAgent()
    api.state.mockResolvedValue(makeState({ settings: { ...settings, executor_agent: agentRow({ billing }) } }))
    api.agents.mockResolvedValue({ items: [agentRow({ billing })] })
    renderPanel()
    const dialog = await openItem('Automatic organisation settings')
    expect(await within(dialog).findByText(said)).toBeVisible()
    expect(within(dialog).queryByText(/on the account signed in there/)).toBeNull()
  })

  it('shows the saved Agent with its account, and returns to the API model at once', async () => {
    api.state.mockResolvedValue(makeState({ settings: byAgent() }))
    api.agents.mockResolvedValue({ items: [agentRow()] })
    api.updateSettings.mockResolvedValue({})
    renderPanel()
    const dialog = await openItem('Automatic organisation settings')
    expect(within(dialog).getByRole('radio', { name: /Specified Agent/ })).toBeChecked()
    expect(await within(dialog).findByText(/on the account signed in there/)).toBeVisible()
    expect(within(dialog).getByText(/cannot use tools/)).toBeVisible()
    fireEvent.click(within(dialog).getByRole('radio', { name: /API model/ }))
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ project_id: 'p1', expected_revision: 3, executor: { kind: 'api' } }, expect.any(String)))
  })

  it('still shows the Agent when returning to the API model was refused', async () => {
    api.state.mockResolvedValue(makeState({ settings: byAgent() }))
    api.agents.mockResolvedValue({ items: [agentRow()] })
    api.updateSettings.mockRejectedValue(new Error('conflict'))
    renderPanel()
    const dialog = await openItem('Automatic organisation settings')
    fireEvent.click(within(dialog).getByRole('radio', { name: /API model/ }))
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalled())
    await waitFor(() => expect(within(dialog).getByRole('radio', { name: /Specified Agent/ })).toBeEnabled())
    expect(within(dialog).getByRole('radio', { name: /Specified Agent/ })).toBeChecked()
    expect(within(dialog).getByRole('radio', { name: /API model/ })).not.toBeChecked()
  })

  describe('the model for organising', () => {
    const models = [{ value: 'fast', name: 'Fast', group: null }, { value: 'deep', name: 'Deep', group: null }]
    const openWith = async (settings: ReturnType<typeof byAgent>, row: Partial<WorkDocAgentOptionDto> = {}, jobs: WorkDocsStateDto['jobs'] = []) => {
      api.state.mockResolvedValue(makeState({ settings, jobs }))
      api.agents.mockResolvedValue({ items: [agentRow({ models, ...row }), agentRow({ agent_id: 'a2', runtime_profile_id: 'p2', agent_name: 'Peer', models })] })
      api.updateSettings.mockResolvedValue({})
      renderPanel()
      const dialog = await openItem('Automatic organisation settings')
      return { dialog, picker: () => within(dialog).findByRole('button', { name: 'Model for organising' }) }
    }
    const saved = () => api.updateSettings.mock.calls.map(([input]) => (input as { executor: unknown }).executor)

    it('offers the runtime’s models beside the Agent’s default, and saves the picked one with its Agent', async () => {
      const { dialog, picker } = await openWith(byAgent(), { })
      expect(await picker()).toHaveTextContent('Use the Agent’s default (decided by its runtime)')
      expect(within(dialog).queryByRole('button', { name: 'Reset to default' })).toBeNull()
      fireEvent.click(await picker())
      expect(within(dialog).getAllByRole('option').map(option => option.textContent)).toEqual(['Use the Agent’s default (decided by its runtime)', 'Fast', 'Deep'])
      fireEvent.click(within(dialog).getByRole('option', { name: 'Deep' }))
      await waitFor(() => expect(saved()).toEqual([{ kind: 'agent', agent_id: 'a1', runtime_profile_id: 'p1', model: 'deep' }]))
    })

    it('shows the saved one, resets it at once, and leaves it behind when another Agent is picked', async () => {
      const { dialog, picker } = await openWith(byAgent(null, 'deep'))
      expect(await picker()).toHaveTextContent('Deep')
      fireEvent.click(within(dialog).getByRole('button', { name: 'Reset to default' }))
      await waitFor(() => expect(saved()).toEqual([{ kind: 'agent', agent_id: 'a1', runtime_profile_id: 'p1', model: null }]))
      await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Agent' })).toBeEnabled())
      // The same Agent again is no change, so it keeps its model.
      fireEvent.click(within(dialog).getByRole('button', { name: 'Agent' }))
      fireEvent.click(within(dialog).getByRole('option', { name: /Archivist/ }))
      fireEvent.click(within(dialog).getByRole('button', { name: 'Agent' }))
      fireEvent.click(within(dialog).getByRole('option', { name: /Peer/ }))
      await waitFor(() => expect(saved().slice(1)).toEqual([{ kind: 'agent', agent_id: 'a2', runtime_profile_id: 'p2' }]))
    })

    it('says a runtime without a choice runs on the Agent’s default', async () => {
      const { dialog } = await openWith(byAgent(), { models: [] })
      expect(await within(dialog).findByText(/Claude Code offers no models to choose from here/)).toBeVisible()
      expect(within(dialog).queryByRole('button', { name: 'Model for organising' })).toBeNull()
    })

    it('keeps showing a chosen model that is gone, says nothing stands in, and can be reset', async () => {
      const { dialog, picker } = await openWith(byAgent('agent_model_unavailable', 'old-model'))
      expect(await picker()).toHaveTextContent('old-model (no longer offered)')
      expect(within(dialog).getByText(/can no longer be used on this runtime.*no other model is used/)).toBeVisible()
      expect(within(dialog).getByRole('button', { name: 'Reset to default' })).toBeEnabled()
      fireEvent.keyDown(dialog, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(within(await openMenu()).getByRole('menuitem', { name: /Organise now.*Model unavailable/ })).toHaveAttribute('aria-disabled', 'true')
    })

    it('tells an earlier choice from the same model offered after the runtime changed, and saves that one once when picked', async () => {
      const { dialog, picker } = await openWith(byAgent('agent_model_unavailable', 'deep'))
      await waitFor(async () => expect(await picker()).toHaveTextContent('deep (chosen before the change, no longer valid)'))
      expect(within(dialog).getByText(/can no longer be used on this runtime/)).toBeVisible()
      expect(within(dialog).getByText(/Claude Code also offers “Deep” here.*pick it once more/)).toBeVisible()
      expect(within(dialog).getByRole('button', { name: 'Reset to default' })).toBeEnabled()
      fireEvent.click(await picker())
      const earlier = within(dialog).getByRole('option', { name: /^deep \(chosen before/ }), offered = within(dialog).getByRole('option', { name: 'Deep' })
      expect(earlier).toBeDisabled()
      expect(earlier).toHaveAttribute('aria-selected', 'true')
      expect(offered).toHaveAttribute('aria-selected', 'false')
      fireEvent.click(earlier)
      expect(saved()).toEqual([])
      api.state.mockResolvedValue(makeState({ settings: byAgent(null, 'deep') }))
      fireEvent.click(offered)
      await waitFor(async () => expect((await picker()).textContent).toBe('Deep'))
      expect(within(dialog).queryByText(/also offers/)).toBeNull()
      // Confirmed, it is an ordinary choice: picking it again changes nothing.
      await waitFor(async () => expect(await picker()).toBeEnabled())
      fireEvent.click(await picker())
      fireEvent.click(within(dialog).getByRole('option', { name: 'Deep' }))
      expect(await picker()).toBeEnabled()
      expect(saved()).toEqual([{ kind: 'agent', agent_id: 'a1', runtime_profile_id: 'p1', model: 'deep' }])
    })

    it('says when the runtime refused it last time, until another model or a later job', async () => {
      const refused = { ...job('failed'), error_code: 'agent_model_refused', agent_model: 'deep' }
      const { dialog } = await openWith(byAgent(null, 'deep'), {}, [refused])
      expect(await within(dialog).findByText(/did not accept the chosen model/)).toBeVisible()
      fireEvent.keyDown(dialog, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(screen.getByText(/did not accept the chosen model/)).toBeVisible()
      const log = await openItem('AI organising log')
      expect(within(log).getByText(/deep · The runtime did not accept the chosen model/)).toBeVisible()
      expect(modelRefusal(makeState({ settings: byAgent(null, 'fast'), jobs: [refused] }))).toBeNull()
      expect(modelRefusal(makeState({ settings: byAgent(null, 'deep'), jobs: [{ ...job('succeeded'), agent_model: 'deep' }, refused] }))).toBeNull()
    })
  })

  it('says an offline Agent keeps what waits, and stops organising and backfilling by hand', async () => {
    api.state.mockResolvedValue(makeState({ settings: byAgent('agent_offline'), entries: [entry({}), entry({ id: 'e2', audience: 'private' })] }))
    api.agents.mockResolvedValue({ items: [agentRow({ problem: 'agent_offline' })] })
    renderPanel()
    expect(await screen.findByText(/Entries waiting to be organised: 1\. The chosen Agent’s computer is offline/)).toBeVisible()
    expect(screen.getByRole('img', { name: /computer is offline/ })).toBeVisible()
    const menu = await openMenu()
    expect(within(menu).getByRole('menuitem', { name: /Organise now.*Agent offline/ })).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Backfill history' }))
    const dialog = await screen.findByRole('dialog', { name: 'Backfill history' })
    expect(within(dialog).getByText(/count against its login or provider/)).toBeVisible()
    expect(within(dialog).getByText(/computer is offline/)).toBeVisible()
    expect(within(dialog).getByRole('button', { name: 'Start backfill' })).toBeDisabled()
  })

  it('applies a review item with the words the person edited', async () => {
    api.state.mockResolvedValue(makeState({ entries: [waiting()] }))
    api.resolve.mockResolvedValue({})
    renderPanel()
    await openItem('Changes to confirm (1)')
    const box = await screen.findByLabelText(/^Text to write/)
    expect(box).toHaveValue('Suggested text')
    expect(screen.queryByRole('button', { name: 'Replace the original' })).toBeNull()
    fireEvent.change(box, { target: { value: 'Edited by me' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and write' }))
    await waitFor(() => expect(api.resolve).toHaveBeenCalledWith({ project_id: 'p1', entry_id: 'e1', decision: 'apply', text: 'Edited by me' }, expect.any(String)))
  })

  it('shows the words as they stand beside the proposed ones, and replaces exactly those', async () => {
    api.state.mockResolvedValue(makeState({ entries: [waiting({ suggestion: suggestion({ text: 'Next: roll out to 5%.', reason: 'Is 5% still right?', replaces: 1, current: 'Next: roll out to 20%.' }) })] }))
    api.resolve.mockResolvedValue({ status: 'applied', note_id: 'n0' })
    renderPanel()
    const review = await openItem('Changes to confirm (1)')
    expect(within(review).getByRole('heading', { name: 'Is 5% still right?' })).toBeVisible()
    expect(within(review).getByTestId('work-docs-current-text')).toHaveTextContent('Next: roll out to 20%.')
    expect(within(review).getByLabelText(/^Proposed wording/)).toHaveValue('Next: roll out to 5%.')
    expect(within(review).getByTestId('work-docs-outcome')).toHaveTextContent(/in place of this passage in “00 Project summary”/)
    fireEvent.click(within(review).getByRole('button', { name: 'Replace the original' }))
    await waitFor(() => expect(api.resolve).toHaveBeenCalledWith({ project_id: 'p1', entry_id: 'e1', decision: 'apply', mode: 'replace', text: 'Next: roll out to 5%.' }, expect.any(String)))
    // It leads straight to where the words are now.
    expect(await within(review).findByText('Written to “00 Project summary”')).toBeVisible()
    expect(within(review).getByRole('link', { name: 'Open document' })).toHaveAttribute('href', expect.stringMatching(/\/projects\/p1\/notes\/n0$/))
  })

  it('does not offer to replace a passage that changed since', async () => {
    api.state.mockResolvedValue(makeState({ entries: [waiting({ suggestion: suggestion({ replaces: 1, current: null }) })] }))
    renderPanel()
    const review = await openItem('Changes to confirm (1)')
    expect(within(review).getByText(/has been changed since, so it cannot be replaced/)).toBeVisible()
    expect(within(review).queryByRole('button', { name: 'Replace the original' })).toBeNull()
    expect(within(review).getByRole('button', { name: 'Confirm and write' })).toBeEnabled()
  })

  it('asks once for one suggestion that rests on several entries', async () => {
    const shared = suggestion({ entry_ids: ['e1', 'e2'] })
    api.state.mockResolvedValue(makeState({ entries: [waiting({ suggestion: shared }), waiting({ id: 'e2', summary: 'Said again.', suggestion: shared }), waiting({ id: 'e3', summary: 'Another place.', suggestion: suggestion({ entry_ids: ['e3'] }) })] }))
    api.resolve.mockResolvedValue({ status: 'applied', note_id: 'n0' })
    renderPanel()
    const review = await openItem('Changes to confirm (2)')
    expect(within(review).getAllByRole('textbox')).toHaveLength(2)
    expect(within(review).getByRole('button', { name: 'Based on 2 entries' })).toBeVisible()
    fireEvent.click(within(review).getAllByRole('button', { name: 'Confirm and write' })[0]!)
    await waitFor(() => expect(api.resolve).toHaveBeenCalledTimes(1))
  })

  describe('where a decision goes', () => {
    const groups: WorkDocsStateDto['settings']['groups'] = [{ number: 1, title: 'Recall', status: 'closed' }, { number: 2, title: 'Ranking', status: 'open' }]
    const openOn = async (over: Partial<Suggestion>) => {
      api.state.mockResolvedValue(makeState({ settings: { ...makeState().settings, groups }, documents: [doc('n0', '00'), { ...doc('n1', '10'), group_number: 1 }, doc('n2', '95', 'deprecated')], entries: [waiting({ suggestion: suggestion(over) })] }))
      api.resolve.mockResolvedValue({ status: 'applied', note_id: 'n1' })
      renderPanel()
      const review = await openItem('Changes to confirm (1)')
      const pick = (name: RegExp | string) => { fireEvent.click(within(review).getByRole('button', { name: 'Where it goes' })); fireEvent.click(within(review).getByRole('option', { name })) }
      return { review, pick, confirm: () => within(review).getByRole('button', { name: 'Confirm and write' }), outcome: () => within(review).getByTestId('work-docs-outcome') }
    }

    it('names the suggested place, and writes to another document only when the person picks it', async () => {
      const { pick, confirm, outcome, review } = await openOn({ replaces: 1, current: 'As it was.' })
      pick('10 检索：召回方案')
      expect(outcome()).toHaveTextContent('It is added to “10 检索：召回方案”')
      // Elsewhere there is nothing of it to replace.
      expect(within(review).queryByRole('button', { name: 'Replace the original' })).toBeNull()
      fireEvent.click(confirm())
      await waitFor(() => expect(api.resolve).toHaveBeenCalledWith({ project_id: 'p1', entry_id: 'e1', decision: 'apply', text: 'Suggested text', target: { note_id: 'n1' } }, expect.any(String)))
    })

    it('creates a named document in the stage the person chooses, without asking for a number', async () => {
      const { review, pick, confirm, outcome } = await openOn({ note_id: null, target: { note_id: null, title: '21. 排序：重排方案的取舍', section: null, is_new: true, group_number: 2 } })
      expect(outcome()).toHaveTextContent('A new document “排序：重排方案的取舍” is created with it in the stage “Ranking”.')
      pick('Another new document…')
      expect(confirm()).toBeDisabled()
      fireEvent.change(within(review).getByLabelText('Document name'), { target: { value: 'Evaluation set' } })
      fireEvent.click(within(review).getByRole('button', { name: 'Stage' }))
      fireEvent.click(within(review).getByRole('option', { name: 'Recall' }))
      expect(outcome()).toHaveTextContent('“Evaluation set” is created with it in the stage “Recall”')
      fireEvent.click(confirm())
      await waitFor(() => expect(api.resolve).toHaveBeenCalledWith(expect.objectContaining({ target: { new_document_title: 'Evaluation set', group_number: 1 } }), expect.any(String)))
    })

    it('has a place chosen when the suggested document is gone, and never offers a deprecated one', async () => {
      const { review, confirm, outcome } = await openOn({ note_id: 'gone', target: null })
      expect(within(review).getByText(/was deprecated or deleted, or you cannot read it/)).toBeVisible()
      expect(outcome()).toHaveTextContent('Choose where it goes first.')
      expect(confirm()).toBeDisabled()
      fireEvent.click(within(review).getByRole('button', { name: 'Where it goes' }))
      expect(within(review).getAllByRole('option').map(option => option.textContent)).toEqual(['00 Project summary', '10 检索：召回方案', 'Another new document…'])
    })

    it('keeps what the person typed when the document changed meanwhile, and says nothing was written', async () => {
      const { review, confirm } = await openOn({ replaces: 1, current: 'As it was.' })
      fireEvent.change(within(review).getByRole('textbox'), { target: { value: 'My wording' } })
      api.resolve.mockRejectedValue(new ApiRequestError('The passage changed since this suggestion', 409))
      api.state.mockResolvedValue(makeState({ entries: [waiting({ suggestion: suggestion({ replaces: 1, current: null }) })] }))
      fireEvent.click(within(review).getByRole('button', { name: 'Replace the original' }))
      expect(await within(review).findByText(/Nothing was written: the passage, place or access this depends on just changed/)).toBeVisible()
      expect(within(review).getByRole('textbox')).toHaveValue('My wording')
      expect(within(review).queryByRole('button', { name: 'Replace the original' })).toBeNull()
      expect(confirm()).toBeEnabled()
    })
  })

  it.each([
    ['provider_required', /another provider is never used instead/],
    ['model_required', /none is guessed/],
  ] as const)('says why nothing runs with %s, and leads to the setting', async (provider_problem, message) => {
    api.state.mockResolvedValue(makeState({ settings: { ...makeState().settings, provider_configured: false, provider_source: null, provider_problem, executor_problem: provider_problem } }))
    renderPanel()
    expect(within(await openMenu()).getByRole('menuitem', { name: /Organise now.*Needs a model/ })).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Backfill history' }))
    const backfill = await screen.findByRole('dialog', { name: 'Backfill history' })
    expect(within(backfill).getByText(message)).toBeVisible()
    expect(within(backfill).getByRole('button', { name: 'Start backfill' })).toBeDisabled()
    expect(within(backfill).queryByRole('switch')).toBeNull()
    fireEvent.click(within(backfill).getByRole('button', { name: 'Open settings' }))
    expect(await screen.findByRole('dialog', { name: 'Automatic organisation settings' })).toBeVisible()
  })

  it('backfills the chosen range in one scope and says who sees the result', async () => {
    api.state.mockResolvedValue(makeState())
    api.backfill.mockResolvedValue({ outcome: 'queued', message_count: 2, skipped_conversations: 0 })
    renderPanel()
    const backfill = await openItem('Backfill history')
    expect(within(backfill).getByText(/visible to everyone who reads the Project/)).toBeVisible()
    expect(within(backfill).getByText(/sent to the organiser model and may incur model costs/)).toBeVisible()
    expect(within(backfill).getByText(/batch by batch, by itself.*You can stop at any time/)).toBeVisible()
    expect(within(backfill).getByRole('button', { name: 'Start backfill' })).toBeDisabled()
    fireEvent.click(within(backfill).getByRole('button', { name: 'From' }))
    fireEvent.click(within(backfill).getByRole('button', { name: /^\w+ 1, \d{4}$/ }))
    fireEvent.click(within(backfill).getByRole('button', { name: 'Start backfill' }))
    await waitFor(() => expect(api.backfill).toHaveBeenCalledWith(expect.objectContaining({ project_id: 'p1', scope: 'project' }), expect.any(String)))
  })

  describe('a backfill under way', () => {
    const backfill = (over: Partial<WorkDocsStateDto['backfills'][number]>): WorkDocsStateDto['backfills'][number] => ({
      id: 'b1', scope: 'project', range_from: '2026-11-01T00:00:00.000Z', range_to: '2026-12-01T00:00:00.000Z', status: 'active', reason: null, error_code: null, messages_total: 200, messages_done: 80,
      batches_done: 1, batches_left: 2, entries_found: 5, skipped_conversations: 1, reached_at: '2026-11-10T00:00:00.000Z', current_job_id: null, next_attempt_at: null, can_cancel: true, can_resume: false,
      created_at: '2026-12-02T00:00:00.000Z', finished_at: null, ...over,
    })

    it('shows how far it is, can be stopped, and takes no second range meanwhile', async () => {
      api.state.mockResolvedValue(makeState({ backfills: [backfill({})] }))
      api.cancelBackfill.mockImplementation(async () => { api.state.mockResolvedValue(makeState({ backfills: [backfill({ status: 'cancelled', reason: 'run_cancelled', can_cancel: false, can_resume: true })] })); return {} })
      renderPanel()
      const dialog = await openItem('Backfill history')
      expect(within(dialog).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40')
      expect(within(dialog).getByText(/80 of 200 messages read · about 2 batches left · 5 points found/)).toBeVisible()
      expect(within(dialog).queryByRole('button', { name: 'Start backfill' })).toBeNull()
      fireEvent.click(within(dialog).getByRole('button', { name: 'Stop' }))
      await waitFor(() => expect(api.cancelBackfill).toHaveBeenCalledWith('p1', 'b1', expect.any(String)))
      expect(await within(dialog).findByText(/go on from where it stopped/)).toBeVisible()
      expect(within(dialog).getByRole('button', { name: 'Go on' })).toBeEnabled()
      expect(within(dialog).getByRole('button', { name: 'Start backfill' })).toBeVisible()
    })

    it('goes on with another account only when the person says so', async () => {
      api.state.mockResolvedValue(makeState({ backfills: [backfill({ status: 'stopped', reason: 'execution_changed', can_cancel: false, can_resume: true })] }))
      api.resumeBackfill.mockResolvedValue({ status: 'active' })
      renderPanel()
      const dialog = await openItem('Backfill history')
      expect(within(dialog).getByText(/Another account, model or payer would now be used/)).toBeVisible()
      expect(api.resumeBackfill).not.toHaveBeenCalled()
      fireEvent.click(within(dialog).getByRole('button', { name: 'Go on with current settings' }))
      await waitFor(() => expect(api.resumeBackfill).toHaveBeenCalledWith('p1', 'b1', expect.any(String)))
    })

    it.each([
      [{ status: 'waiting', reason: 'batch_failed', error_code: 'provider_http_529', next_attempt_at: '2026-12-02T01:00:00.000Z', can_resume: true }, /tried again by itself.*nothing was written/],
      [{ status: 'waiting', reason: 'disabled' }, /goes on by itself once that is on again/],
      [{ status: 'waiting', reason: 'agent_offline', can_resume: true }, /computer is offline/],
      [{ status: 'stopped', reason: 'batch_failed', can_cancel: false, can_resume: true }, /failed several times, so it paused/],
    ] as const)('says why it waits or paused, never a code: %o', async (over, said) => {
      api.state.mockResolvedValue(makeState({ backfills: [backfill(over)] }))
      renderPanel()
      const dialog = await openItem('Backfill history')
      expect(within(dialog).getByText(said)).toBeVisible()
      expect(dialog).not.toHaveTextContent(/provider_http|batch_failed|agent_offline/)
    })
  })

  it('follows a running job while closed and reloads the notes once it finishes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const onNotesChanged = vi.fn()
    api.state.mockResolvedValueOnce(makeState({ jobs: [job('running')] })).mockResolvedValue(makeState({ jobs: [job('succeeded')] }))
    renderPanel({ onNotesChanged })
    await waitFor(() => expect(api.state).toHaveBeenCalledTimes(1))
    expect(onNotesChanged).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    await waitFor(() => expect(api.state).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(onNotesChanged).toHaveBeenCalledTimes(1))
    await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
    expect(api.state).toHaveBeenCalledTimes(2)
  })

  it('reloads the notes as soon as a job is queued (its admission may just have created the structure)', async () => {
    const onNotesChanged = vi.fn()
    api.state.mockResolvedValueOnce(makeState({ documents: [] })).mockResolvedValue(makeState({ jobs: [job('queued')] }))
    renderPanel({ onNotesChanged })
    await waitFor(() => expect(api.state).toHaveBeenCalledTimes(1))
    expect(onNotesChanged).not.toHaveBeenCalled()
    await openItem('AI organising log')
    await waitFor(() => expect(api.state).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(onNotesChanged).toHaveBeenCalledTimes(1))
  })

  it('shares a private entry only after the owner confirms the words to share', async () => {
    api.state.mockResolvedValue(makeState({ entries: [entry({ audience: 'private', shareable: true })] }))
    api.share.mockResolvedValue({})
    renderPanel()
    await openItem('AI organising log')
    fireEvent.click(await screen.findByRole('button', { name: 'Share to Project' }))
    expect(api.share).not.toHaveBeenCalled()
    const dialog = await screen.findByRole('dialog', { name: 'Share this entry with the Project?' })
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Shared wording' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Share' }))
    await waitFor(() => expect(api.share).toHaveBeenCalledWith({ project_id: 'p1', entry_id: 'e1', text: 'Shared wording', confirm: true }, expect.any(String)))
  })

  it('opens on where the work stands and what the person decides, before any document', async () => {
    api.state.mockResolvedValue(makeState({
      current: { note_id: 'n0', text: 'Rolling out to 5%, waiting for the launch check.', truncated: false, updated_at: '2026-12-02T00:00:00.000Z', outdated: [] }, entries: [waiting()],
      settings: { ...makeState().settings, groups: [{ number: 1, title: 'Recall', status: 'closed' }, { number: 2, title: 'Ranking', status: 'open', started_at: '2026-11-20T00:00:00.000Z' }] },
    }))
    renderPanel()
    expect(await screen.findByRole('heading', { name: 'Where things stand' })).toBeVisible()
    expect(await screen.findByText(/waiting for the launch check/)).toBeVisible()
    expect(screen.getByText('Current stage: Ranking')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open 00 Project summary' })).toHaveAttribute('href', expect.stringMatching(/\/projects\/p1\/notes\/n0$/))
    expect(screen.getByText('Change the positioning?')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Review and decide' }))
    expect(await screen.findByRole('dialog', { name: 'Changes to confirm' })).toBeVisible()
  })

  it('shows progress as looked up, and which recorded passage has been overtaken by a merge', async () => {
    api.state.mockResolvedValue(makeState({
      current: { note_id: 'n0', text: 'Switching accounts is done, waiting to merge.', truncated: false, updated_at: '2026-12-02T00:00:00.000Z', outdated: [{ text: 'Switching accounts is done, waiting to merge.', target: 'dev', landed_at: '2026-12-03T00:00:00.000Z' }] },
      progress: { tasks: { in_progress: 6, waiting_for_review: 0, blocked: 1, items: [{ task_id: 't1', title: 'Choose accounts by itself', status: 'blocked' }] },
        unmerged: { count: 1, items: [{ workspace_id: 'w1', title: null, state: 'saved' }] }, merged: [{ workspace_id: 'w2', title: 'Account switching', target: 'dev', landed_at: '2026-12-03T00:00:00.000Z' }] },
    }))
    renderPanel()
    expect(await screen.findByText(/“Switching accounts is done, waiting to merge\.” may be out of date: .*merged into dev on/)).toBeVisible()
    const progress = within(screen.getByTestId('work-docs-progress'))
    expect(progress.getByRole('link', { name: 'Choose accounts by itself' })).toHaveAttribute('href', expect.stringMatching(/\/projects\/p1\/tasks\/t1$/))
    expect(progress.getByText('Blocked')).toBeVisible()
    expect(progress.getByRole('link', { name: '6 more on the Board' })).toBeVisible()
    expect(progress.getByText('Untitled work')).toBeVisible()
    expect(progress.getByText('Saved privately, not merged')).toBeVisible()
    expect(progress.getByRole('link', { name: 'View all (1)' })).toHaveAttribute('href', expect.stringMatching(/\/projects\/p1\/files\/workspaces$/))
    expect(progress.getByText(/^merged into dev on/)).toBeVisible()
  })

  it('says that only the latest part of a long position is shown, and where the full text is', async () => {
    api.state.mockResolvedValue(makeState({ current: { note_id: 'n0', text: '…Rolling out to 5%.', truncated: true, updated_at: '2026-12-02T00:00:00.000Z', outdated: [] } }))
    renderPanel()
    expect(await screen.findByText(/only the latest part is shown; the full text is in 00 Project summary/)).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open 00 Project summary' })).toHaveAttribute('href', expect.stringMatching(/\/projects\/p1\/notes\/n0$/))
  })

  it('names missing documents by number and name and restores them on request', async () => {
    api.state.mockResolvedValue(makeState({ missing_required: ['02', '90'] }))
    api.ensureStructure.mockResolvedValue({})
    renderPanel()
    // Only what is still in the trash has its content to give back.
    expect(await screen.findByText(/Missing documents: 02 Scope and boundaries, 90 Retrospective\. What is in the trash comes back with its content; what was permanently deleted can only be created again\./)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Restore now' }))
    await waitFor(() => expect(api.ensureStructure).toHaveBeenCalledTimes(1))
  })

  it.each([
    ['credential_changed', /earlier permission does not carry over to another account/],
    ['execution_changed', /Another model, provider or payer would now be used/],
    ['attempts_exhausted', /no longer tried automatically/],
  ] as const)('waits for a new request after %s, and says so', async (reason, said) => {
    api.state.mockResolvedValue(makeState({ settings: { ...makeState().settings, recovery: { state: 'stopped', reason, next_at: null } }, entries: [entry({})] }))
    api.consolidate.mockResolvedValue({ outcome: 'queued' })
    renderPanel()
    expect(await screen.findByText(said)).toHaveTextContent('Entries waiting to be organised: 1.')
    expect(api.consolidate).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Organise with current settings' }))
    await waitFor(() => expect(api.consolidate).toHaveBeenCalledTimes(1))
  })

  it('says when a failed organisation is tried again by itself', async () => {
    api.state.mockResolvedValue(makeState({ settings: { ...makeState().settings, recovery: { state: 'scheduled', reason: 'failed', next_at: '2026-12-02T01:00:00.000Z' } }, entries: [entry({})] }))
    renderPanel()
    expect(await screen.findByText(/It is tried again at .*2026/)).toBeVisible()
    expect(screen.queryByRole('img', { name: /tried again/ })).toBeNull()
  })

  it('browses documents by number and name under the Project’s stages, and keeps the rules out of sight', async () => {
    api.state.mockResolvedValue(makeState({ documents: [doc('n0', '00'), { ...doc('n1', '10'), group_number: 1 }, doc('n2', '95', 'deprecated')], settings: { ...makeState().settings, groups: [{ number: 1, title: 'Recall', status: 'open' }] } }))
    const { container } = renderPanel()
    expect(await screen.findByRole('heading', { name: '00 Project summary' })).toBeVisible()
    expect(screen.getAllByRole('heading', { level: 3 }).map(node => node.textContent)).toEqual(['About the Project', 'RecallIn progress', 'No longer valid'])
    expect(screen.getByRole('heading', { name: '10 检索：召回方案' })).toBeVisible()
    // Each number once, beside the name and never in it.
    expect([...container.querySelectorAll('[data-document-number]')].map(node => node.textContent?.trim())).toEqual(['00', '10', '95'])
    expect(container).not.toHaveTextContent(/阅读协议|\b(00|10|95)\./)
  })

  it('numbers a document among search results, where one without a number takes no column', async () => {
    api.state.mockResolvedValue(makeState({ documents: [doc('n0', '00'), doc('n1', 'P')] }))
    const { container } = renderPanel({ searching: true })
    expect(await screen.findByRole('heading', { name: '00 Project summary' })).toBeVisible()
    // The last one is no work document here: its title is the person's own.
    expect(screen.getByRole('heading', { name: '95. 旧稿：早期方案' })).toBeVisible()
    expect([...container.querySelectorAll('[data-document-number]')].map(node => node.textContent?.trim())).toEqual(['00'])
  })

  it('takes only a document’s own number out of its name, and leaves what a person wrote as it is', () => {
    const t = (key: string) => key
    expect(workDocName('00. 顶层：项目索引与阅读协议', t, '00')).toBe('work_docs.name.00')
    expect(workDocName('00. 我的总览', t, '00')).toBe('我的总览')
    expect(workDocName('112. 召回 V2：第二版方案', t, '112')).toBe('召回 V2：第二版方案')
    expect(workDocName('261202-评审：方案评审记录', t, 'P')).toBe('评审：方案评审记录 · 2026-12-02')
    expect(workDocName('2026 年计划', t)).toBe('2026 年计划')
    expect(['2026 年计划', '12.5% 灰度', '12 个问题', '13. 别的编号', '261202-评审'].map(title => workDocName(title, t, '12'))).toEqual(['2026 年计划', '12.5% 灰度', '12 个问题', '13. 别的编号', '261202-评审'])
    expect(workDocName('12. 5 个结论', t, '12')).toBe('5 个结论')
    // A number is what the system assigned, as written; an internal code is none.
    expect(['00', '01', '90', '112', 'P', ''].map(workDocNumber)).toEqual(['00', '01', '90', '112', null, null])
    expect(workDocLabel({ title: '02. 边界：范围约束与不做事项', slot_code: '02' }, t)).toBe('02 work_docs.name.02')
    expect(workDocLabel({ title: '没有编号的标题', slot_code: '12' }, t)).toBe('12 没有编号的标题')
    expect(workDocLabel({ title: '261202-评审：方案评审记录', slot_code: 'P' }, t)).toBe('评审：方案评审记录 · 2026-12-02')
    expect(workDocName('12. 评测集：相关事实与结论', t)).toBe('评测集')
    expect(workDocExcerpt('定位 检索方案的统领文档。 使用方式 你和 Agent 都可以直接编辑本文。系统会补充新内容')).toBe('检索方案的统领文档。')
    expect(workDocExcerpt('结论 （结论前置：最重要的复盘结论写在这里。） 定位 本阶段的复盘。 使用方式 你和 Agent 都可以直接编辑本文。')).toBe('本阶段的复盘。')
    expect(workDocExcerpt('用 BM25 做召回基线。')).toBe('用 BM25 做召回基线。')
  })

  it('deprecates a document from its own menu, never a required or deprecated one', async () => {
    api.state.mockResolvedValue(makeState({ documents: [doc('n0', '00'), doc('n1', '10'), doc('n2', '95', 'deprecated')] }))
    api.deprecate.mockResolvedValue({})
    renderPanel()
    fireEvent.keyDown(await screen.findByRole('button', { name: 'Actions for 10 检索：召回方案' }), { key: 'Enter' })
    expect(screen.getAllByRole('button', { name: /^Actions for/, hidden: true })).toHaveLength(1)
    expect(screen.getByText('Deprecated')).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Deprecate' }))
    expect(api.deprecate).not.toHaveBeenCalled()
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Deprecate this document?' })).getByRole('button', { name: 'Deprecate' }))
    await waitFor(() => expect(api.deprecate).toHaveBeenCalledWith('p1', 'n1', expect.any(String)))
  })

  it('shows a reader the log, export and setting without any writer controls', async () => {
    api.state.mockResolvedValue(makeState({ can_write: false, entries: [waiting()], documents: [doc('n0', '00'), doc('n1', '10')],
      settings: { ...makeState().settings, groups: [{ number: 1, title: 'Recall', status: 'open' }] } }))
    renderPanel()
    expect(await screen.findByText('Current stage: Recall')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Review and decide' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Changes to confirm|^Actions for/ })).toBeNull()
    const menu = await openMenu()
    expect(within(menu).getAllByRole('menuitem').map(item => item.textContent?.trim())).toEqual(['AI organising log', 'Export Markdown', 'Automatic organisation settings'])
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Automatic organisation settings' }))
    const settings = await screen.findByRole('dialog')
    expect(within(settings).getByRole('switch')).toBeDisabled()
    expect(within(settings).getByText(/Only Project editors/)).toBeVisible()
    expect(within(settings).queryByRole('combobox')).toBeNull()
    fireEvent.keyDown(settings, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const log = await openItem('AI organising log')
    expect(within(log).getByText('Waiting for a Project editor to confirm.')).toBeVisible()
    expect(within(log).queryByRole('button', { name: 'Go confirm' })).toBeNull()
  })
})
