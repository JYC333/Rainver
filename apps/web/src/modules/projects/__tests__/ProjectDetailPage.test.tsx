import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import ProjectDetailPage from '../ProjectDetailPage'
import { focusAreasApi, projectsApi, spacesApi, ApiRequestError } from '../../../api/client'

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), dismiss: vi.fn() },
}))

vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({
    activeSpaceId: 'space-1',
    activeSpaceName: 'Space One',
    userId: 'user-1',
    spaces: [{ id: 'space-1', role: 'member' }],
  }),
}))

vi.mock('../../../api/client', () => ({
  ApiRequestError: class ApiRequestError extends Error {
    constructor(message: string, readonly status: number, readonly code?: string) { super(message) }
  },
  focusAreasApi: { list: vi.fn().mockResolvedValue([]), setForProject: vi.fn().mockResolvedValue(undefined) },
  spacesApi: { members: vi.fn() },
  // The bundled Project-level plugin's binding card and Pulse slot read plugin state; nothing is bound here.
  pluginsApi: { effective: vi.fn().mockResolvedValue([]), list: vi.fn().mockResolvedValue({ items: [] }) },
  queryOperation: vi.fn().mockResolvedValue({ status: 'succeeded', data: { project_id: 'project-1', can_manage: false, items: [] } }),
  callOperation: vi.fn(),
  projectsApi: {
    members: vi.fn(), addMember: vi.fn(), removeMember: vi.fn(),
    get: vi.fn(),
    publicSummaryEditor: vi.fn(),
    savePublicSummaryDraft: vi.fn(),
    generatePublicSummaryDraft: vi.fn(),
    publishPublicSummary: vi.fn(),
    revokePublicSummary: vi.fn(),
    getOverview: vi.fn(),
    operations: vi.fn(),
    update: vi.fn(),
    createBriefVersion: vi.fn(),
    listBriefVersions: vi.fn(),
    submitBriefForReview: vi.fn(),
    publishBrief: vi.fn(),
    listInstructionVersions: vi.fn(),
    createInstructionVersion: vi.fn(),
    submitInstructionForReview: vi.fn(),
    publishInstruction: vi.fn(),
    archive: vi.fn(),
    getMovingCards: vi.fn(),
    getBoard: vi.fn(),
    conversations: vi.fn(),
    updates: vi.fn(),
  },
}))

const project: Awaited<ReturnType<typeof projectsApi.get>> = {
  id: 'project-1',
  space_id: 'space-1',
  owner_user_id: 'user-1',
  name: 'Project One',
  current_user_can_write: true,
  description: null,
  status: 'active',
  current_focus: null as string | null,
  settings_json: null,
  active_brief_version_id: null,
  created_at: '2026-06-30T00:00:00.000Z',
  updated_at: '2026-06-30T00:00:00.000Z',
  archived_at: null,
}

const BRIEF_AGGREGATE = {
  project_status: 'active',
  current_focus: null,
  confirmed_decisions: [] as string[],
  workspace_identity: {},
  workspace_boundary: {},
  source_refs: [] as Array<Record<string, unknown>>,
}

function setup(overrides: {
  project?: Partial<typeof project>
  overview?: Partial<Awaited<ReturnType<typeof projectsApi.getOverview>>>
} = {}) {
  vi.mocked(focusAreasApi.list).mockResolvedValue([])
  vi.mocked(projectsApi.get).mockResolvedValue({ ...project, ...overrides.project } as never)
  vi.mocked(projectsApi.getOverview).mockResolvedValue({
    project: { id: 'project-1', name: 'Project One', status: 'active' },
    brief: { version: '1', goal: 'Understand agent evidence use', scope_included: null, success_definition: null },
    attention: [{ id: 'attention-1', attention_class: 'gate', title: 'Screening gate waiting', summary: null, href: '/projects/project-1/research?tab=runs&open=op-1' }],
    ...overrides.overview,
  } as never)
  vi.mocked(projectsApi.getMovingCards).mockResolvedValue({
    project: { id: 'project-1', name: 'Project One' },
    columns: [], cards: [], viewer_user_id: 'user-1', viewer_can_write: true,
    filters: { all: 0, mine: 0, agent_held: 0, needs_me: 0 },
  } as never)
  vi.mocked(projectsApi.updates).mockResolvedValue({ items: [], next_cursor: null, viewer_can_write: true } as never)
  vi.mocked(projectsApi.listBriefVersions).mockResolvedValue([])
  vi.mocked(projectsApi.listInstructionVersions).mockResolvedValue([])
  vi.mocked(projectsApi.publicSummaryEditor).mockResolvedValue({
    project_id: 'project-1', draft: null, published: null, can_publish: false,
  })
}

/** Every read parses a new response body, as `fetch` does: same content, new objects. */
function freshReadEachTime() {
  const projectRead = vi.mocked(projectsApi.get).getMockImplementation()
  const overviewRead = vi.mocked(projectsApi.getOverview).getMockImplementation()
  vi.mocked(projectsApi.get).mockImplementation(async (...args) => structuredClone(await projectRead!(...args)))
  vi.mocked(projectsApi.getOverview).mockImplementation(async (...args) => structuredClone(await overviewRead!(...args)))
}

/** Every other read of the overview answered, with nothing in it. */
function nothingYet() {
  vi.mocked(projectsApi.getBoard).mockResolvedValue({ project: { id: 'project-1', name: 'Project One' }, columns: [], cards: [], viewer_user_id: 'user-1', viewer_can_write: true } as never)
  vi.mocked(projectsApi.conversations).mockResolvedValue({ items: [], empty_rooms: [], total: 0, limit: 3, offset: 0, viewer_can_write: true } as never)
}

/** Lets a background read that already started resolve and render. */
async function settle() {
  for (let i = 0; i < 3; i += 1) await act(() => new Promise(resolve => setTimeout(resolve, 0)))
}

function SourcesLocation() {
  const location = useLocation()
  return <output aria-label="Source management route">{location.pathname + location.search}</output>
}

function renderPage(search = '') {
  return render(
    <MemoryRouter
      initialEntries={['/spaces/space-1/projects/project-1' + search]}
      future={{ v7_relativeSplatPath: true, v7_startTransition: true }}
    >
      <Routes>
        <Route path="/spaces/:spaceId/projects/:projectId" element={<ProjectDetailPage />} />
        <Route path="/spaces/:spaceId/projects/:projectId/sources" element={<SourcesLocation />} />
      </Routes>
    </MemoryRouter>,
  )
}

/** Occasional actions live in the menu beside the Project's name. */
async function chooseFromMenu(name: string) {
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Project options' }), { key: 'Enter' })
  fireEvent.click(await screen.findByRole('menuitem', { name }))
  await screen.findByRole('dialog')
}

/** The goal row opens on its description, Domain and editing. */
async function openGoal() {
  fireEvent.click(await screen.findByRole('button', { name: 'Show goal and details' }))
}
async function openPublicSummary() {
  fireEvent.click(await screen.findByRole('button', { name: 'Public summary' }))
}

/**
 * Pulse: the header and goal line are the page's own; the situation comes
 * from `ProjectPulse`. Nothing here duplicates the sidebar or an Area.
 */
describe('ProjectDetailPage (Pulse)', () => {
  beforeEach(() => vi.clearAllMocks())
  it.each([new TypeError('Failed to fetch'), new ApiRequestError('Upstream not found', 502)])(
    'offers retry when the Project request fails temporarily (%s)',
    async error => {
      setup()
      vi.mocked(projectsApi.get).mockRejectedValueOnce(error)
      renderPage()
      expect(await screen.findByText('Could not load project')).toBeInTheDocument()
      expect(screen.queryByText('Project not found')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(await screen.findByRole('heading', { name: 'Project One' })).toBeInTheDocument()
    },
  )

  it('shows the missing Project state for a 404', async () => {
    setup()
    vi.mocked(projectsApi.get).mockRejectedValueOnce(new ApiRequestError('Missing', 404))
    renderPage()
    expect(await screen.findByText('Project not found')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('shows an access explanation for a Space member without requesting internal content', async () => {
    setup({ project: { owner_user_id: 'other', current_user_can_read: false, current_user_grantable_member_role: null } })
    renderPage()
    expect(await screen.findByText('Project access required')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Project One' })).toBeInTheDocument()
    expect(screen.queryByText('Project not found')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Project options' })).not.toBeInTheDocument()
    expect(projectsApi.getOverview).not.toHaveBeenCalled()
  })

  it('keeps a read-only Project member out of member management and edit controls', async () => {
    setup({ project: { owner_user_id: 'other', current_user_can_read: true, current_user_can_write: false, current_user_grantable_member_role: null } })
    renderPage()
    await openGoal()
    expect(await screen.findByRole('heading', { name: 'Project One' })).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('button', { name: 'Project options' }), { key: 'Enter' })
    expect((await screen.findAllByRole('menuitem')).map(item => item.textContent)).toEqual(['Runtime settings', 'Notifications', 'Shared resources'])
    expect(screen.queryByRole('button', { name: 'Edit goal' })).not.toBeInTheDocument()
    expect(screen.queryByText('Project access required')).not.toBeInTheDocument()
  })

  it.each([403, 404])('preserves public metadata if internal access is revoked between the two reads (%i)', async status => {
    setup({ project: { current_user_can_read: true } })
    vi.mocked(projectsApi.getOverview).mockRejectedValueOnce(new ApiRequestError('Project not accessible', status))
    renderPage()
    expect(await screen.findByText('Project access required')).toBeInTheDocument()
    expect(screen.queryByText('Project not found')).not.toBeInTheDocument()
  })

  it('lets the owner add a Space member, change their role and remove only Project access', async () => {
    setup({ project: { current_user_can_read: true, current_user_grantable_member_role: 'owner' } })
    const member = { id: 'membership', space_id: 'space-1', project_id: 'project-1', user_id: 'user-2', role: 'member' as const, status: 'active' as const, created_at: '', updated_at: '' }
    vi.mocked(spacesApi.members).mockResolvedValue([{ user_id: 'user-1', display_name: 'Owner', email: 'owner@example.test' }, { user_id: 'user-2', display_name: 'Teammate', email: 'team@example.test' }] as never)
    vi.mocked(projectsApi.members).mockResolvedValueOnce([]).mockResolvedValue([member])
    vi.mocked(projectsApi.addMember).mockResolvedValue(member)
    vi.mocked(projectsApi.removeMember).mockResolvedValue(undefined)
    renderPage()
    await chooseFromMenu('Members')
    fireEvent.click(await screen.findByRole('button', { name: 'Space member' }))
    fireEvent.click(screen.getByRole('option', { name: 'Teammate (team@example.test)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add member' }))
    await waitFor(() => expect(projectsApi.addMember).toHaveBeenCalledWith('project-1', { user_id: 'user-2', role: 'member' }))
    const roleSelect = await screen.findByRole('button', { name: 'Role for Teammate (team@example.test)' })
    fireEvent.click(roleSelect)
    fireEvent.click(screen.getByRole('option', { name: 'Viewer' }))
    await waitFor(() => expect(projectsApi.addMember).toHaveBeenLastCalledWith('project-1', { user_id: 'user-2', role: 'viewer' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove Teammate (team@example.test)' })).toBeEnabled())
    vi.mocked(projectsApi.members).mockResolvedValue([])
    fireEvent.click(screen.getByRole('button', { name: 'Remove Teammate (team@example.test)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(projectsApi.removeMember).toHaveBeenCalledWith('project-1', 'user-2'))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove Teammate (team@example.test)' })).not.toBeInTheDocument())
  })

  it('offers management to a Space admin without making internal content readable', async () => {
    setup({ project: { owner_user_id: 'user-2', current_user_can_read: false, current_user_grantable_member_role: 'member' } })
    vi.mocked(spacesApi.members).mockResolvedValue([{ user_id: 'user-1', display_name: 'Admin', email: 'admin@example.test' }, { user_id: 'user-2', display_name: 'Creator', email: 'creator@example.test' }] as never)
    vi.mocked(projectsApi.members).mockResolvedValue([])
    renderPage()
    await chooseFromMenu('Members')
    expect(await screen.findByText('Project access required')).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: 'Project role' }))
    expect(screen.queryByRole('option', { name: 'Owner' })).not.toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Member' })).toBeInTheDocument()
    expect(projectsApi.getOverview).not.toHaveBeenCalled()
  })

  it('files a writable Project in a Domain from its own page', async () => {
    setup({ project: { focus_area_id: 'domain-1', current_user_can_write: true } })
    vi.mocked(focusAreasApi.list).mockResolvedValue([
      { id: 'domain-1', name: 'Work', archived_at: null },
      { id: 'domain-2', name: 'Health', archived_at: null },
    ] as never)
    renderPage()
    await openGoal()

    const selector = await screen.findByRole('button', { name: 'Domain' })
    await waitFor(() => expect(selector).toHaveTextContent('Work'))
    fireEvent.click(selector)
    fireEvent.click(screen.getByRole('option', { name: 'Health' }))
    await waitFor(() => expect(focusAreasApi.setForProject).toHaveBeenCalledWith('project-1', 'domain-2'))
    expect(selector).toHaveTextContent('Health')
  })

  it('shows a Project Domain read-only when this viewer cannot write the Project', async () => {
    setup({ project: { focus_area_id: 'domain-1', current_user_can_write: false } })
    vi.mocked(focusAreasApi.list).mockResolvedValue([{ id: 'domain-1', name: 'Work', archived_at: null }] as never)
    renderPage()
    await openGoal()

    const selector = await screen.findByRole('button', { name: 'Domain' })
    await waitFor(() => expect(selector).toHaveTextContent('Work'))
    expect(selector).toBeDisabled()
    expect(focusAreasApi.setForProject).not.toHaveBeenCalled()
  })
  /**
   * The public summary has two sides and they are shown apart: the draft a
   * writer edits, and the snapshot other projects read. Publishing is offered
   * only with owner-level authority, and only for the saved draft version.
   */
  it('shows the public summary draft beside what is published, and offers publish only to owner-level viewers', async () => {
    setup({ project: { current_user_can_write: true } })
    vi.mocked(projectsApi.publicSummaryEditor).mockResolvedValue({
      project_id: 'project-1',
      draft: {
        id: 'draft-1', space_id: 'space-1', project_id: 'project-1', project_name: 'Project One',
        summary_text: 'Draft text, not yet reviewed.', topics: ['Drafting'], highlights: [], source_refs: [],
        redaction_version: 'v1', draft_version: 2, updated_by_user_id: 'user-1', generated_by_run_id: null,
        created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-02T00:00:00.000Z',
      },
      published: {
        id: 'pub-1', space_id: 'space-1', project_id: 'project-1', project_name: 'Project One',
        summary_text: 'Published text everyone sees.', topics: ['Public'], highlights: [], source_refs: [],
        redaction_version: 'v1', source_draft_version: 1, published_by_user_id: 'owner-1', published_at: '2026-01-01T12:00:00.000Z',
      },
      can_publish: false,
    })
    renderPage()
    await openPublicSummary()
    expect(await screen.findByDisplayValue('Draft text, not yet reviewed.')).toBeInTheDocument()
    expect(screen.getByText('Published text everyone sees.')).toBeInTheDocument()
    expect(screen.getByText(/the draft has changed since/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /publish/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /unpublish/i })).not.toBeInTheDocument()
  })

  it('sends the edited version and reloads the draft after a version conflict', async () => {
    setup({ project: { current_user_can_write: true } })
    const draft = {
      id: 'draft-1', space_id: 'space-1', project_id: 'project-1', project_name: 'Project One',
      summary_text: 'Opened draft.', topics: [], highlights: [], source_refs: [],
      redaction_version: 'v1', draft_version: 2, updated_by_user_id: 'user-1', generated_by_run_id: null,
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-02T00:00:00.000Z',
    }
    const current = { project_id: 'project-1', draft, published: null, can_publish: true }
    vi.mocked(projectsApi.publicSummaryEditor).mockResolvedValueOnce(current).mockResolvedValue({
      ...current, draft: { ...draft, draft_version: 3, summary_text: 'New generation.' },
    })
    vi.mocked(projectsApi.savePublicSummaryDraft).mockRejectedValueOnce(Object.assign(new Error('Conflict'), {
      payload: { error: { code: 'operation_conflict', metadata: { code: 'project_public_summary_draft_changed' } } },
    }))
    renderPage()
    await openPublicSummary()
    fireEvent.change(await screen.findByDisplayValue('Opened draft.'), { target: { value: 'Old edited text.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    expect(await screen.findByDisplayValue('New generation.')).toBeInTheDocument()
    expect(projectsApi.savePublicSummaryDraft).toHaveBeenCalledWith('project-1', expect.objectContaining({
      summary_text: 'Old edited text.', expected_draft_version: 2,
    }))
  })

  it('publishes the saved draft version and shows the reader snapshot it produced', async () => {
    setup({ project: { current_user_can_write: true } })
    const draft = {
      id: 'draft-1', space_id: 'space-1', project_id: 'project-1', project_name: 'Project One',
      summary_text: 'Reviewed draft.', topics: [], highlights: [], source_refs: [],
      redaction_version: 'v1', draft_version: 3, updated_by_user_id: 'user-1', generated_by_run_id: null,
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-02T00:00:00.000Z',
    }
    vi.mocked(projectsApi.publicSummaryEditor).mockResolvedValue({ project_id: 'project-1', draft, published: null, can_publish: true })
    vi.mocked(projectsApi.publishPublicSummary).mockResolvedValue({
      id: 'pub-1', space_id: 'space-1', project_id: 'project-1', project_name: 'Project One',
      summary_text: 'Reviewed draft.', topics: [], highlights: [], source_refs: [],
      redaction_version: 'v1', source_draft_version: 3, published_by_user_id: 'user-1', published_at: '2026-01-03T00:00:00.000Z',
    })
    renderPage()
    await openPublicSummary()
    expect(await screen.findByText('Nothing is published. Other projects cannot see a summary of this one yet.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))

    await waitFor(() => expect(projectsApi.publishPublicSummary).toHaveBeenCalledWith('project-1', 3))
    expect(await screen.findByText(/Draft version 3, published/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Unpublish' })).toBeInTheDocument()
  })

  it('shows the goal and the situation, and fetches nothing an Area owns', async () => {
    setup()
    renderPage()

    expect(await screen.findByText('Project One')).toBeInTheDocument()
    expect(screen.getByText('Understand agent evidence use')).toBeInTheDocument()
    // The same attention list the sidebar shows, unfiltered, so the two cannot
    // disagree about whether anything is pending.
    expect(await screen.findByText('Screening gate waiting')).toBeInTheDocument()
    await waitFor(() => {
      expect(projectsApi.get).toHaveBeenCalledWith('project-1')
      expect(projectsApi.getMovingCards).toHaveBeenCalledWith('project-1')
    })
    expect(projectsApi.operations).not.toHaveBeenCalled()
  })

  it('leads an empty Project without a goal with defining it, and opens the goal editor from there', async () => {
    setup({ overview: { brief: null, attention: [], in_progress: [], definition_status: { status: 'needs_definition', basis: 'missing_published_brief_goal', goal_or_problem: null } } as never })
    nothingYet()
    renderPage()
    await screen.findByTestId('overview-empty')
    const filled = () => [...document.querySelectorAll('a, button')].filter(node => node.className.split(' ').includes('bg-primary')).map(node => node.textContent)
    // One action leads; adding the first Task is offered beside it, quietly.
    expect(filled()).toEqual(['Define the goal'])
    expect(screen.getByRole('link', { name: 'Add the first task' })).toBeInTheDocument()
    expect(screen.queryByText('Nothing is waiting on you.')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Define the goal' }))
    expect(await screen.findByRole('dialog')).toHaveTextContent(/goal/i)
  })

  it('leads an empty Project whose goal is set with its first Task, and offers a reader neither', async () => {
    setup({ overview: { attention: [], in_progress: [] } as never })
    nothingYet()
    const writer = renderPage()
    expect((await screen.findByRole('link', { name: 'Add the first task' })).className.split(' ')).toContain('bg-primary')
    expect(screen.queryByRole('button', { name: 'Define the goal' })).not.toBeInTheDocument()
    writer.unmount()
    setup({ project: { current_user_can_write: false }, overview: { brief: null, attention: [], in_progress: [], definition_status: { status: 'needs_definition', basis: 'missing_published_brief_goal', goal_or_problem: null } } as never })
    renderPage()
    await screen.findByTestId('overview-empty')
    expect(screen.queryByRole('link', { name: 'Add the first task' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Define the goal' })).not.toBeInTheDocument()
  })

  it('carries none of the Overview workbench blocks', async () => {
    setup()
    renderPage()
    expect(await screen.findByText('Project One')).toBeInTheDocument()
    // Those headings are not on this page. Do not put the sidebar's Areas,
    // the raw-material queue, or another Room door on the front page.
    expect(screen.queryByRole('heading', { name: 'Next' })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Recent activity' })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'In this project' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Define a question to research' })).toBeNull()
    expect(screen.queryByRole('link', { name: /Research workflows/ })).toBeNull()
    // The Room has its own ways in (the sidecar, the Rooms Area). Do not add
    // another door on the front page.
    expect(screen.queryByRole('link', { name: 'Rooms' })).toBeNull()
  })

  it('offers no Project type to set, anywhere', async () => {
    // A Project has no type field (ADR 0019): what kind of work it is shows
    // in its goal and in what it comes to hold, not in a Settings dropdown.
    setup()
    renderPage()
    expect(await screen.findByText('Project One')).toBeInTheDocument()
    await chooseFromMenu('Settings')
    expect(screen.queryByLabelText('How this Project advances')).toBeNull()
  })

  /**
   * Each of these has a dedicated Area with its own route. Do not render them
   * here. The front page would be a second, weaker copy of four other pages,
   * and every Project visit would pay for their data.
   */
  it('hosts no surface that a dedicated Area owns', async () => {
    setup()
    renderPage()

    expect(await screen.findByText('Project One')).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'Standing overview' })).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Focus workbench' })).toBeNull()
    expect(screen.queryByRole('heading', { name: /^sources$/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /^link source$/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /^save url$/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /^new folder$/i })).toBeNull()
    expect(screen.queryByText('Saved intake configuration')).toBeNull()
  })

  it('keeps project current_focus visibly separate from the Inquiry-owned research question', async () => {
    setup({ project: { current_focus: 'How should agents use source evidence?' } })
    renderPage()
    await openGoal()

    expect(await screen.findByText('How should agents use source evidence?')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /edit question/i })).toBeNull()
    expect(screen.getByRole('button', { name: /edit focus/i })).toBeInTheDocument()
  })

  it('uses the unified confirmation dialog before archiving a project', async () => {
    setup()
    vi.mocked(projectsApi.archive).mockResolvedValueOnce({} as never)
    renderPage()

    await chooseFromMenu('Archive')
    expect(screen.getByRole('heading', { name: /archive “project one”/i })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /archive project/i }))

    await waitFor(() => expect(projectsApi.archive).toHaveBeenCalledWith('project-1'))
  })

  it('edits name, description, and focus without offering Area-owned settings', async () => {
    setup()
    vi.mocked(projectsApi.update).mockResolvedValueOnce({ ...project, name: 'Renamed' } as never)
    renderPage()

    await chooseFromMenu('Settings')
    expect(screen.getByRole('link', { name: 'Information monitoring and sources' })).toHaveAttribute('href', '/spaces/space-1/projects/project-1/sources?tab=settings&from=settings')
    expect(screen.getByLabelText('Current focus')).toBeInTheDocument()
    expect(screen.queryByText('Saved intake configuration')).toBeNull()
    expect(screen.queryByLabelText('New item limit')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /save changes/i }))
    await waitFor(() => expect(projectsApi.update).toHaveBeenCalledWith('project-1', {
      name: 'Project One',
      description: null,
      current_focus: null,
    }))
  })

  it('keeps unsaved settings while Pulse refreshes the Project in the background', async () => {
    setup()
    freshReadEachTime()
    renderPage()

    await chooseFromMenu('Settings')
    fireEvent.change(screen.getByLabelText('Current focus'), { target: { value: 'Half-typed focus' } })
    const reads = vi.mocked(projectsApi.get).mock.calls.length
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => expect(vi.mocked(projectsApi.get).mock.calls.length).toBeGreaterThan(reads))

    await settle()
    expect(screen.getByLabelText('Current focus')).toHaveValue('Half-typed focus')
  })

  it('keeps an unsaved goal and a correction in progress while Pulse refreshes the overview', async () => {
    const draft = {
      id: 'brief-2', space_id: 'space-1', project_id: 'project-1', version: 'v2',
      goal: 'Unsent draft goal', scope_included: null, scope_excluded: null,
      success_definition: null, constraints: null, assumptions: null,
      ...BRIEF_AGGREGATE,
      status: 'draft' as const, reviewed_by_user_id: null, reviewed_at: null,
      published_by_user_id: null, published_at: null, created_by_user_id: 'user-1',
      created_at: '2026-06-30T00:00:00.000Z',
    }
    setup()
    freshReadEachTime()
    vi.mocked(projectsApi.listBriefVersions).mockResolvedValue([draft])
    renderPage()
    await openGoal()

    fireEvent.click(await screen.findByRole('button', { name: 'Edit goal' }))
    expect(await screen.findByDisplayValue('Unsent draft goal')).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Create corrected version' }))
    fireEvent.change(screen.getByLabelText('Goal'), { target: { value: 'Half-typed correction' } })
    const reads = vi.mocked(projectsApi.getOverview).mock.calls.length
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => expect(vi.mocked(projectsApi.getOverview).mock.calls.length).toBeGreaterThan(reads))

    await settle()
    expect(screen.getByLabelText('Goal')).toHaveValue('Half-typed correction')
    expect(screen.getByLabelText('Goal')).toBeEnabled()
    expect(projectsApi.listBriefVersions).toHaveBeenCalledTimes(1)
  })

  it('edits the goal and carries forward fields from the version list when the Overview is stale', async () => {
    const brief = {
      id: 'brief-2',
      space_id: 'space-1',
      project_id: 'project-1',
      version: 'v2',
      goal: 'Understand agent evidence use',
      scope_included: 'Managed runs',
      scope_excluded: 'Vendor internals',
      success_definition: 'Evidence is traceable',
      constraints: 'No ambient credentials',
      assumptions: 'Providers may fail over',
      ...BRIEF_AGGREGATE,
      status: 'published' as const,
      reviewed_by_user_id: 'user-1',
      reviewed_at: '2026-06-30T00:00:00.000Z',
      published_by_user_id: 'user-1',
      published_at: '2026-06-30T00:00:00.000Z',
      created_by_user_id: 'user-1',
      created_at: '2026-06-30T00:00:00.000Z',
    }
    const updated = { ...brief, id: 'brief-3', version: 'v3', goal: 'Make evidence traceable', status: 'draft' as const, reviewed_by_user_id: null, reviewed_at: null, published_by_user_id: null, published_at: null }
    const reviewed = { ...updated, status: 'in_review' as const, reviewed_by_user_id: 'user-1', reviewed_at: '2026-06-30T00:05:00.000Z' }
    const published = { ...reviewed, status: 'published' as const, published_by_user_id: 'user-1', published_at: '2026-06-30T00:06:00.000Z' }
    setup({ overview: { brief: { ...brief, id: 'brief-1', version: 'v1', goal: 'Old goal', constraints: 'Old constraints' } } })
    let loadVersions!: (versions: Awaited<ReturnType<typeof projectsApi.listBriefVersions>>) => void
    vi.mocked(projectsApi.listBriefVersions).mockReturnValueOnce(new Promise(resolve => { loadVersions = resolve }))
    vi.mocked(projectsApi.createBriefVersion).mockResolvedValueOnce(updated)
    vi.mocked(projectsApi.submitBriefForReview).mockResolvedValueOnce(reviewed)
    vi.mocked(projectsApi.publishBrief).mockResolvedValueOnce(published)
    renderPage()
    await openGoal()

    fireEvent.click(await screen.findByRole('button', { name: 'Edit goal' }))
    expect(screen.getByRole('button', { name: 'Save goal' })).toBeDisabled()
    expect(screen.getByLabelText('Goal')).toBeDisabled()
    loadVersions([
      { ...updated, id: 'stale-draft', version: 'v8', expected_active_brief_version_id: 'brief-1' },
      brief,
    ])
    expect(await screen.findByDisplayValue(brief.goal)).toBeEnabled()
    expect(screen.getByLabelText('Goal')).toBeEnabled()
    fireEvent.change(screen.getByLabelText('Goal'), { target: { value: '  Make evidence traceable  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save goal' }))

    await waitFor(() => expect(projectsApi.createBriefVersion).toHaveBeenCalledWith('project-1', {
      base_brief_version_id: 'brief-2',
      expected_active_brief_version_id: 'brief-2',
      goal: 'Make evidence traceable',
      scope_included: 'Managed runs',
      scope_excluded: 'Vendor internals',
      success_definition: 'Evidence is traceable',
      constraints: 'No ambient credentials',
      assumptions: 'Providers may fail over',
      confirmed_decisions: [],
      workspace_identity: {},
      workspace_boundary: {},
      source_refs: [],
    }))
    fireEvent.click(await screen.findByRole('button', { name: 'Submit for review' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Publish' }))
    await waitFor(() => expect(projectsApi.publishBrief).toHaveBeenCalledWith('project-1', 'brief-3'))
  })

  it('ignores a save that finishes while a reopened Brief editor is still loading', async () => {
    const pending = {
      id: 'saved-draft', space_id: 'space-1', project_id: 'project-1', version: 'v2',
      goal: 'Saved draft', scope_included: null, scope_excluded: null,
      success_definition: null, constraints: null, assumptions: null,
      ...BRIEF_AGGREGATE,
      status: 'draft' as const, reviewed_by_user_id: null, reviewed_at: null,
      published_by_user_id: null, published_at: null, created_by_user_id: 'user-1',
      created_at: '2026-06-30T00:00:00.000Z',
    }
    setup()
    let finishSave!: (result: typeof pending) => void
    let finishReload!: (result: Array<typeof pending>) => void
    vi.mocked(projectsApi.createBriefVersion).mockReturnValueOnce(new Promise(resolve => { finishSave = resolve }))
    vi.mocked(projectsApi.listBriefVersions).mockResolvedValueOnce([])
      .mockReturnValueOnce(new Promise(resolve => { finishReload = resolve }))
    renderPage()
    await openGoal()

    fireEvent.click(await screen.findByRole('button', { name: 'Edit goal' }))
    const save = await screen.findByRole('button', { name: 'Save goal' })
    await waitFor(() => expect(save).toBeEnabled())
    fireEvent.click(save)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Edit goal' }))
    await act(async () => finishSave(pending))
    expect(screen.getByRole('button', { name: 'Save goal' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Submit for review' })).not.toBeInTheDocument()
    await act(async () => finishReload([pending]))
    expect(screen.getByDisplayValue('Saved draft')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Submit for review' })).toBeEnabled()
  })

  it('retries a failed Brief versions read inside the open editor', async () => {
    setup()
    vi.mocked(projectsApi.listBriefVersions).mockRejectedValueOnce(new Error('Brief versions are temporarily unavailable'))
    renderPage()
    await openGoal()

    fireEvent.click(await screen.findByRole('button', { name: 'Edit goal' }))
    const dialog = within(screen.getByRole('dialog'))
    expect(await dialog.findByRole('alert')).toHaveTextContent('Brief versions are temporarily unavailable')
    expect(dialog.getByRole('button', { name: 'Save goal' })).toBeDisabled()
    fireEvent.click(dialog.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(dialog.getByRole('button', { name: 'Save goal' })).toBeEnabled())
    expect(dialog.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('lets an owner reopen a submitted Brief and complete the publish handoff', async () => {
    const submitted = {
      id: 'brief-2', space_id: 'space-1', project_id: 'project-1', version: 'v2',
      goal: 'Ready for owner review', scope_included: null, scope_excluded: null,
      success_definition: null, constraints: null, assumptions: null,
      ...BRIEF_AGGREGATE,
      status: 'in_review' as const, reviewed_by_user_id: 'user-2',
      reviewed_at: '2026-06-30T00:05:00.000Z', published_by_user_id: null,
      published_at: null, created_by_user_id: 'user-2', created_at: '2026-06-30T00:00:00.000Z',
    }
    const published = { ...submitted, status: 'published' as const, published_by_user_id: 'user-1', published_at: '2026-06-30T00:06:00.000Z' }
    setup()
    vi.mocked(projectsApi.listBriefVersions).mockResolvedValueOnce([submitted])
    vi.mocked(projectsApi.publishBrief).mockResolvedValueOnce(published)
    renderPage()
    await openGoal()

    fireEvent.click(await screen.findByRole('button', { name: 'Edit goal' }))
    expect(await screen.findByDisplayValue('Ready for owner review')).toBeDisabled()
    fireEvent.click(await screen.findByRole('button', { name: 'Publish' }))

    await waitFor(() => expect(projectsApi.publishBrief).toHaveBeenCalledWith('project-1', 'brief-2'))
  })

  it('restores a draft based on the active version even when the Overview is stale', async () => {
    const draft = {
      id: 'brief-3', space_id: 'space-1', project_id: 'project-1', version: 'v3',
      goal: 'Unsent draft goal', scope_included: 'Pending scope', scope_excluded: 'Pending exclusion',
      success_definition: 'Pending success', constraints: 'Pending constraint', assumptions: 'Pending assumption',
      ...BRIEF_AGGREGATE,
      status: 'draft' as const, reviewed_by_user_id: null, reviewed_at: null,
      expected_active_brief_version_id: 'brief-2',
      published_by_user_id: null, published_at: null, created_by_user_id: 'user-1',
      created_at: '2026-06-30T00:00:00.000Z',
    }
    const active = { ...draft, id: 'brief-2', version: 'v2', status: 'published' as const, expected_active_brief_version_id: undefined }
    setup({ overview: { brief: { ...active, id: 'brief-1', version: 'v1' } } })
    vi.mocked(projectsApi.listBriefVersions).mockResolvedValueOnce([draft, active])
    vi.mocked(projectsApi.createBriefVersion).mockResolvedValueOnce({ ...draft, id: 'brief-4', version: 'v4', goal: 'Corrected draft goal' })
    renderPage()
    await openGoal()

    fireEvent.click(await screen.findByRole('button', { name: 'Edit goal' }))
    expect(await screen.findByDisplayValue('Unsent draft goal')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Submit for review' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save goal' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Create corrected version' }))
    expect(screen.getByDisplayValue('Unsent draft goal')).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Save goal' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Goal'), { target: { value: 'Corrected draft goal' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save goal' }))
    await waitFor(() => expect(projectsApi.createBriefVersion).toHaveBeenCalledWith('project-1', {
      base_brief_version_id: 'brief-3',
      expected_active_brief_version_id: 'brief-2',
      goal: 'Corrected draft goal',
      scope_included: 'Pending scope',
      scope_excluded: 'Pending exclusion',
      success_definition: 'Pending success',
      constraints: 'Pending constraint',
      assumptions: 'Pending assumption',
      confirmed_decisions: [],
      workspace_identity: {},
      workspace_boundary: {},
      source_refs: [],
    }))
  })

  it('restores a submitted Project Instruction so the owner can publish it', async () => {
    const submitted = {
      id: 'instruction-2', space_id: 'space-1', project_id: 'project-1', version: 'v2',
      title: 'Delivery rules', instruction_text: 'Use the release checklist.',
      status: 'in_review' as const, reviewed_by_user_id: 'user-1',
      reviewed_at: '2026-06-30T00:05:00.000Z', published_by_user_id: null,
      published_at: null, created_by_user_id: 'user-1', created_at: '2026-06-30T00:00:00.000Z',
    }
    vi.mocked(projectsApi.listInstructionVersions).mockResolvedValueOnce([submitted])
    vi.mocked(projectsApi.publishInstruction).mockResolvedValueOnce({
      ...submitted, status: 'published', published_by_user_id: 'user-1', published_at: '2026-06-30T00:06:00.000Z',
    })
    setup()
    renderPage()
    await openGoal()

    fireEvent.click(await screen.findByRole('button', { name: 'Instruction' }))
    expect(await screen.findByDisplayValue('Delivery rules')).toBeDisabled()
    expect(screen.getByDisplayValue('Use the release checklist.')).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))

    await waitFor(() => expect(projectsApi.publishInstruction).toHaveBeenCalledWith('project-1', 'instruction-2'))
  })

  it('does not offer Project Instruction mutation to an ordinary member', async () => {
    setup({ project: { owner_user_id: 'user-2' } })
    renderPage()

    await screen.findByText('Project One')
    expect(screen.queryByRole('button', { name: 'Instruction' })).not.toBeInTheDocument()
  })

  it('offers Project Instruction mutation to an active Project co-owner', async () => {
    setup({ project: { owner_user_id: 'user-2', current_user_can_approve_context: true } })
    renderPage()
    await openGoal()

    expect(await screen.findByRole('button', { name: 'Instruction' })).toBeInTheDocument()
  })
})

it('reopens Project settings when returning from source management', async () => {
  setup()
  renderPage('?settings=project')
  expect(await screen.findByRole('dialog')).toBeInTheDocument()
  expect(screen.getByRole('link', {name: 'Information monitoring and sources'})).toHaveAttribute('href', '/spaces/space-1/projects/project-1/sources?tab=settings&from=settings')
})

describe('Project settings link to Source management', () => {
  beforeEach(() => vi.clearAllMocks())
  const sourcesRoute = '/spaces/space-1/projects/project-1/sources?tab=settings&from=settings'

  async function openSettingsWithDraft() {
    setup()
    renderPage()
    await chooseFromMenu('Settings')
    const settings = screen.getByRole('dialog', { name: 'Project settings' })
    fireEvent.change(within(settings).getByDisplayValue('Project One'), { target: { value: 'Unsaved name' } })
    fireEvent.click(within(settings).getByRole('link', { name: 'Information monitoring and sources' }))
    return screen.findByRole('dialog', { name: 'Discard unsaved project changes?' })
  }

  it('keeps the dialog and its draft when the person chooses to keep editing', async () => {
    const confirm = await openSettingsWithDraft()
    fireEvent.click(within(confirm).getByRole('button', { name: 'Keep editing' }))

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Discard unsaved project changes?' })).toBeNull())
    const settings = screen.getByRole('dialog', { name: 'Project settings' })
    expect(within(settings).getByDisplayValue('Unsaved name')).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Source management route' })).toBeNull()
    expect(projectsApi.update).not.toHaveBeenCalled()
  })

  it('opens Source management in the same Space and Project only after discarding, without saving', async () => {
    const confirm = await openSettingsWithDraft()
    expect(screen.queryByRole('status', { name: 'Source management route' })).toBeNull()
    fireEvent.click(within(confirm).getByRole('button', { name: 'Discard and open sources' }))

    expect(await screen.findByRole('status', { name: 'Source management route' })).toHaveTextContent(sourcesRoute)
    expect(projectsApi.update).not.toHaveBeenCalled()
  })

  it('opens Source management directly from unchanged settings', async () => {
    setup()
    renderPage()
    await chooseFromMenu('Settings')
    fireEvent.click(screen.getByRole('link', { name: 'Information monitoring and sources' }))

    expect(await screen.findByRole('status', { name: 'Source management route' })).toHaveTextContent(sourcesRoute)
    expect(screen.queryByRole('dialog', { name: 'Discard unsaved project changes?' })).toBeNull()
    expect(projectsApi.update).not.toHaveBeenCalled()
  })

  it('stays in settings while a save is in flight', async () => {
    setup()
    let finishSave!: (value: never) => void
    vi.mocked(projectsApi.update).mockReturnValueOnce(new Promise(resolve => { finishSave = resolve }))
    renderPage()
    await chooseFromMenu('Settings')
    const settings = screen.getByRole('dialog', { name: 'Project settings' })
    fireEvent.change(within(settings).getByDisplayValue('Project One'), { target: { value: 'Saved name' } })
    fireEvent.click(within(settings).getByRole('button', { name: /save changes/i }))
    const link = within(settings).getByRole('link', { name: 'Information monitoring and sources' })
    expect(link).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(link)

    expect(screen.queryByRole('dialog', { name: 'Discard unsaved project changes?' })).toBeNull()
    expect(screen.queryByRole('status', { name: 'Source management route' })).toBeNull()
    await act(async () => finishSave({ ...project, name: 'Saved name' } as never))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Project settings' })).toBeNull())
    expect(screen.queryByRole('status', { name: 'Source management route' })).toBeNull()
  })
})
