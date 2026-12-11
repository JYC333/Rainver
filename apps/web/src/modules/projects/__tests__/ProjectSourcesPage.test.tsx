import { toast } from 'sonner'
import { waitForJobResult } from '../../../api/jobReads'
// This acquisition-surface fixture is an ordinary reader; method maintenance has its own scope/entry tests.
vi.mock('../../../contexts/SpaceContext',()=>({useSpace:()=>({activeSpaceId:'space-1'})}))
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import ProjectSourcesPage from '../ProjectSourcesPage'
import { projectSourceOptions } from '../sourcesArea/SaveProjectUrlDialog'
import { projectResearchApi, projectsApi, readerApi, sourcesApi } from '../../../api/client'

vi.mock('../../../api/jobReads', () => ({ waitForJobResult: vi.fn().mockResolvedValue({ status: 'completed' }) }))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

vi.mock('../../../core/spaceNav', () => ({
  SpaceLink: ({ to, children, ...props }: { to: string; children: ReactNode }) => (
    <a href={to} {...props}>{children}</a>
  ),
}))

vi.mock('../../../api/client', () => ({
  projectsApi: {
    get: vi.fn(),
    corpus: vi.fn(),
    updateCorpusItem: vi.fn(),
    backfillCorpusFromSources: vi.fn(),
    sourceBindings: vi.fn(),
    sourceExtractionProfiles: vi.fn(),
    sourceHealth: vi.fn(),
    backfillSourceBinding: vi.fn(),
    updateSourceBinding: vi.fn(),
    deleteSourceBinding: vi.fn(),
    createSourceBinding: vi.fn(),
    proposeSourceBinding: vi.fn(),
    createOperation:vi.fn(),
    proposeBindingBackfill:vi.fn(),
  },
  projectResearchApi: {
    screeningCriteria: vi.fn(),
    upsertScreeningCriteria: vi.fn(),
  },
  readerApi: {
    listByProject: vi.fn(),
  },
  sourcesApi: {
    channels: vi.fn(),
    evidence: vi.fn(),
    postProcessingDecisions: vi.fn(),
    createManualUrl: vi.fn(),
    updateItem: vi.fn(),
    projectSourceBindings: vi.fn(),
    projectSourceHealth: vi.fn(),
    projectItems: vi.fn(),
    createProjectSourceBinding: vi.fn(),
    backfillProjectSourceBinding: vi.fn(),
    scanChannel: vi.fn(),
    runJob: vi.fn(),
    updateProjectSourceBinding: vi.fn(),
    deleteProjectSourceBinding: vi.fn(),
    channelBackfillPlans: vi.fn(),
  },
}))

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(projectResearchApi.screeningCriteria).mockResolvedValue({
    id: null,
    project_id: 'project-1',
    include_keywords: [],
    exclude_keywords: [],
    domain_criteria: {},
    available_domain_criteria: [],
    date_range_start: null,
    date_range_end: null,
    source_restrictions: [],
    required_evidence_fields: [],
    created_at: null,
    updated_at: null,
  })
  vi.mocked(projectResearchApi.upsertScreeningCriteria).mockImplementation(async (_projectId, body) => ({ ...{
    id: null,
    project_id: 'project-1',
    include_keywords: [],
    exclude_keywords: [],
    domain_criteria: {},
    available_domain_criteria: [],
    date_range_start: null,
    date_range_end: null,
    source_restrictions: [],
    required_evidence_fields: [],
    created_at: null,
    updated_at: null,
  }, ...body }))
  vi.mocked(projectsApi.get).mockResolvedValue({
    id: 'project-1',
    space_id: 'space-1',
    owner_user_id: 'user-1',
    name: 'Research Project',
    description: null,
    status: 'active',
    current_focus: null,
    settings_json: {},
    active_brief_version_id: null,
    archived_at: null,
    created_at: '2026-07-01T00:00:00.000Z',
    updated_at: '2026-07-01T00:00:00.000Z',
  })
  vi.mocked(projectsApi.sourceExtractionProfiles).mockResolvedValue([{
    key: 'generic_document_v1', display_name: 'Generic document', entity_type: 'document',
    domain_criteria_keys: [], graph_lens_id: null, is_default: true,
  }, {
    key: 'academic_paper_v1', display_name: 'Academic paper', entity_type: 'academic_paper',
    domain_criteria_keys: ['methods'], graph_lens_id: 'academic_citation_v1', is_default: false,
  }])
  vi.mocked(sourcesApi.channels).mockResolvedValue([{
    id: 'channel-1',
    space_id: 'space-1',
    source_connection_id: 'conn-1',
    source_name: 'RSS feeds',
    name: 'Research feed',
    channel_type: 'feed',
    endpoint_url: 'https://example.test/feed.xml',
    query: {},
    provider_query: {},
    query_fingerprint: 'fingerprint-1',
    status: 'active',
    fetch_frequency: 'daily',
    schedule_rule: null,
    provider: { key: 'generic_rss', display_name: 'RSS' },
    connection_status: 'active',
    capture_policy: 'reference_only',
    scan_state: { status: 'active', cursor: {}, watermark: {}, next_run_at: null, last_run_at: null },
  }])
  vi.mocked(sourcesApi.channelBackfillPlans).mockResolvedValue([])
  vi.mocked(projectsApi.proposeBindingBackfill).mockResolvedValue({operation:{id:'operation-1'},plan:{id:'plan-1'},proposal:{id:'proposal-1'}} as never)
  vi.mocked(projectsApi.sourceBindings).mockResolvedValue([{
    id: 'binding-1',
    space_id: 'space-1',
    project_id: 'project-1',
    source_channel_id: 'channel-1',
    binding_key: 'default',
    status: 'active',
    priority: 0,
    delivery_scope: 'project_members',
    collection_notifications_enabled: true,
    standing_comparison_enabled: false,
    filters_json: {},
    routing_policy_json: {},
    extraction_policy_json: { profile_key: 'generic_document_v1' },
    extraction_profile: { key: 'generic_document_v1', display_name: 'Generic document', entity_type: 'document', graph_lens_id: null },
    created_by_user_id: 'user-1',
    created_at: '2026-07-01T00:00:00.000Z',
    updated_at: '2026-07-01T00:00:00.000Z',
  }])
  vi.mocked(projectsApi.sourceHealth).mockResolvedValue([{
    binding_id: 'binding-1',
    project_id: 'project-1',
    source_connection_id: 'conn-1',
    source_channel_id: 'channel-1',
    source_name: 'Research feed',
    status: 'healthy',
    last_success_at: '2026-07-01T00:00:00.000Z',
    last_failure_at: null,
    last_error: 'A previous scan failed',
    next_run_at: '2026-07-02T00:00:00.000Z',
    queued_jobs: 0,
    running_jobs: 0,
    recent_new_items: 1,
    consecutive_failures: 0,
  }])
  vi.mocked(sourcesApi.projectItems).mockResolvedValue({
    items: [{
      id: 'project-item-1',
      space_id: 'space-1',
      project_id: 'project-1',
      project_source_binding_id: 'binding-1',
      source_channel_id: 'channel-1',
      source_connection_id: 'conn-1',
      source_item_id: 'item-1',
      status: 'active',
      matched_at: '2026-07-01T00:00:00.000Z',
      match_reason: 'project_source_binding:binding-1',
      created_at: '2026-07-01T00:00:00.000Z',
      updated_at: '2026-07-01T00:00:00.000Z',
      item: {
        id: 'item-1',
        space_id: 'space-1',
        connection_id: 'conn-1',
        item_type: 'external_url',
        source_object_type: null,
        source_object_id: null,
        created_by_user_id: null,
        title: 'Collected paper',
        source_uri: 'https://example.test/paper',
        canonical_uri: 'https://example.test/paper',
        source_domain: 'example.test',
        source_external_id: null,
        author: null,
        occurred_at: null,
        first_seen_at: '2026-07-01T00:00:00.000Z',
        last_seen_at: '2026-07-01T00:00:00.000Z',
        content_hash: null,
        excerpt: 'A collected item',
        library_status: 'new',
        read_status: 'unread',
        content_state: 'metadata_only',
        retention_policy: 'metadata_only',
        relevance_score: null,
        novelty_score: null,
        raw_artifact_id: null,
        extracted_artifact_id: null,
        summary_artifact_id: null,
        search_index_ref: null,
        embedding_index_ref: null,
        metadata_json: null,
        created_at: '2026-07-01T00:00:00.000Z',
        updated_at: '2026-07-01T00:00:00.000Z',
      },
    }],
    total: 1,
    limit: 50,
    offset: 0,
  })
  vi.mocked(projectsApi.corpus).mockResolvedValue({
    items: [{
      id: 'corpus-1',
      space_id: 'space-1',
      project_id: 'project-1',
      object_id: null,
      source_item_id: 'item-1',
      evidence_id: null,
      source_connection_id: 'conn-1',
      source_decision_id: null,
      role: 'candidate',
      status: 'active',
      triage_status: 'new',
      read_status: 'unread',
      relevance: null,
      confidence: null,
      reason: 'project_source_binding:binding-1',
      added_by_user_id: null,
      metadata_json: {},
      created_at: '2026-07-01T00:00:00.000Z',
      updated_at: '2026-07-01T00:00:00.000Z',
      last_reviewed_at: null,
      last_read_at: null,
      object: null,
      source_item: {
        id: 'item-1',
        item_type: 'external_url',
        title: 'Collected paper',
        source_uri: 'https://example.test/paper',
        source_domain: 'example.test',
        excerpt: 'A collected item',
      },
      evidence: null,
    }],
    total: 1,
    limit: 50,
    offset: 0,
  })
  vi.mocked(projectsApi.updateCorpusItem).mockImplementation((_projectId, _corpusItemId, patch) => Promise.resolve({
    id: 'corpus-1',
    space_id: 'space-1',
    project_id: 'project-1',
    object_id: null,
    source_item_id: 'item-1',
    evidence_id: null,
    source_connection_id: 'conn-1',
    source_decision_id: null,
    role: 'candidate',
    status: 'active',
    triage_status: patch.triage_status ?? 'new',
    read_status: patch.read_status ?? 'unread',
    relevance: null,
    confidence: null,
    reason: 'project_source_binding:binding-1',
    added_by_user_id: null,
    metadata_json: {},
    created_at: '2026-07-01T00:00:00.000Z',
    updated_at: '2026-07-01T00:00:00.000Z',
    last_reviewed_at: patch.triage_status ? '2026-07-01T00:00:00.000Z' : null,
    last_read_at: patch.read_status ? '2026-07-01T00:00:00.000Z' : null,
    object: null,
    source_item: {
      id: 'item-1',
      item_type: 'external_url',
      title: 'Collected paper',
      source_uri: 'https://example.test/paper',
      source_domain: 'example.test',
      excerpt: 'A collected item',
    },
    evidence: null,
  }))
  vi.mocked(projectsApi.backfillCorpusFromSources).mockResolvedValue({
    project_id: 'project-1',
    source_items: 1,
    source_objects: 0,
    evidence_items: 0,
    evidence_objects: 0,
    source_decisions: 0,
    archived_source_items: 0,
  })
  vi.mocked(projectsApi.backfillSourceBinding).mockResolvedValue({
    binding_id: 'binding-1',
    project_id: 'project-1',
    source_channel_id: 'conn-1',
    created_links: 1,
    reactivated_links: 0,
    archived_links: 0,
    evidence_links: 1,
  })
  vi.mocked(sourcesApi.scanChannel).mockResolvedValue({ id: 'job-1' } as never)
  vi.mocked(sourcesApi.evidence).mockResolvedValue({ items: [], total: 0, limit: 5, offset: 0 } as never)
  vi.mocked(sourcesApi.postProcessingDecisions).mockResolvedValue({ items: [], total: 0, limit: 20, offset: 0 } as never)
  vi.mocked(readerApi.listByProject).mockResolvedValue({ items: [] } as never)
  vi.mocked(sourcesApi.updateItem).mockImplementation(async (id, patch) => ({
    ...manualUrlItem, id, ...patch,
  }) as never)
  vi.mocked(sourcesApi.createManualUrl).mockResolvedValue({
    ...manualUrlItem, id: 'item-new', title: 'Saved URL', connection_id: 'conn-1',
  } as never)
})

/** A URL a person saved by hand: no monitor collected it, so its Project
 *  source is reassignable afterwards. */
const manualUrlItem = {
  id: 'item-manual',
  space_id: 'space-1',
  connection_id: 'conn-1',
  item_type: 'external_url',
  source_object_type: null,
  source_object_id: null,
  created_by_user_id: 'user-1',
  title: 'Saved URL',
  source_uri: 'https://example.test/saved',
  canonical_uri: 'https://example.test/saved',
  source_domain: 'example.test',
  source_external_id: null,
  author: null,
  occurred_at: null,
  first_seen_at: '2026-07-01T00:00:00.000Z',
  last_seen_at: '2026-07-01T00:00:00.000Z',
  content_hash: null,
  excerpt: null,
  library_status: 'new',
  read_status: 'unread',
  content_state: 'metadata_only',
  retention_policy: 'metadata_only',
  relevance_score: null,
  novelty_score: null,
  raw_artifact_id: null,
  extracted_artifact_id: null,
  summary_artifact_id: null,
  search_index_ref: null,
  embedding_index_ref: null,
  metadata_json: { created_by: 'manual_url' },
  created_at: '2026-07-01T00:00:00.000Z',
  updated_at: '2026-07-01T00:00:00.000Z',
}

function renderPage(initialEntry = '/spaces/space-1/projects/project-1/sources') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/spaces/:spaceId/projects/:projectId/sources" element={<ProjectSourcesPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('ProjectSourcesPage', () => {
  it.each(['Add source', 'Save URL'])('closes the %s dialog when the retained manager is hidden', async name => {
    const page = (visible: boolean) => (
      <MemoryRouter initialEntries={['/spaces/space-1/projects/project-1/sources']}>
        <Routes>
          <Route path="/spaces/:spaceId/projects/:projectId/sources" element={<ProjectSourcesPage visible={visible} />} />
        </Routes>
      </MemoryRouter>
    )
    const { rerender } = render(page(true))
    fireEvent.click((await screen.findAllByRole('button', { name }))[0]!)
    expect(await screen.findByRole('dialog')).toBeVisible()

    rerender(page(false))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    rerender(page(true))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shows the items of the latest search, not of a slower earlier one', async () => {
    const basePage = await sourcesApi.projectItems({ project_id: 'project-1' })
    const pageWith = (id: string, title: string) => ({
      ...basePage,
      items: [{ ...basePage.items[0]!, id, source_item_id: id, item: { ...basePage.items[0]!.item, id, title } }],
    })
    let answerFirst: (value: typeof basePage) => void = () => {}
    vi.mocked(sourcesApi.projectItems).mockImplementation((params) => params.q === 'm'
      ? new Promise(resolve => { answerFirst = resolve })
      : params.q === 'ml'
        ? Promise.resolve(pageWith('item-ml', 'Machine learning paper'))
        : Promise.resolve(basePage))
    renderPage()

    const search = await screen.findByPlaceholderText('Search items')
    fireEvent.change(search, { target: { value: 'm' } })
    fireEvent.change(search, { target: { value: 'ml' } })
    expect(await screen.findByText('Machine learning paper')).toBeInTheDocument()

    answerFirst(pageWith('item-m', 'Mystery paper'))
    await waitFor(() => expect(sourcesApi.projectItems).toHaveBeenCalledWith(expect.objectContaining({ q: 'm' })))
    expect(screen.getByText('Machine learning paper')).toBeInTheDocument()
    expect(screen.queryByText('Mystery paper')).not.toBeInTheDocument()
  })

  it('retries the current item filter after its first load fails', async () => {
    const basePage = await sourcesApi.projectItems({ project_id: 'project-1' })
    const item = basePage.items[0]!
    vi.mocked(sourcesApi.projectItems)
      .mockResolvedValueOnce(basePage)
      .mockRejectedValueOnce(new Error('Filtered items unavailable'))
      .mockResolvedValueOnce({ ...basePage, total: 75, items: [
        { ...item, item: { ...item.item, title: 'Filtered paper' } },
      ] })
    renderPage()

    expect(await screen.findByText('Collected paper')).toBeVisible()
    fireEvent.change(screen.getByPlaceholderText('Search items'), { target: { value: 'filter' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not refresh source settings')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

    expect(await screen.findByText('Filtered paper')).toBeVisible()
    expect(screen.queryByText('Collected paper')).not.toBeInTheDocument()
    expect(screen.getByText('Collected items', { selector: 'span' }).parentElement?.parentElement).toHaveTextContent('75')
    expect(screen.getByRole('button', { name: /next page/i })).toBeEnabled()
    expect(sourcesApi.projectItems).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'filter', offset: 0 }))
  })

  it('retries the second page without losing the current item filter', async () => {
    const basePage = await sourcesApi.projectItems({ project_id: 'project-1' })
    const item = basePage.items[0]!
    const firstPage = { ...basePage, total: 75 }
    vi.mocked(sourcesApi.projectItems)
      .mockResolvedValueOnce(basePage)
      .mockResolvedValueOnce(firstPage)
      .mockRejectedValueOnce(new Error('Second page unavailable'))
      .mockResolvedValueOnce({ ...firstPage, offset: 50, items: [
        { ...item, item: { ...item.item, title: 'Second page paper' } },
      ] })
    renderPage()

    const search = await screen.findByPlaceholderText('Search items')
    fireEvent.change(search, { target: { value: 'filter' } })
    fireEvent.click(await screen.findByRole('button', { name: /next page/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not refresh source settings')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

    expect(await screen.findByText('Second page paper')).toBeVisible()
    expect(screen.queryByText('Collected paper')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /previous page/i })).toHaveAttribute('aria-disabled', 'false')
    expect(screen.getByRole('button', { name: /next page/i })).toHaveAttribute('aria-disabled', 'true')
    expect(sourcesApi.projectItems).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'filter', offset: 50 }))
  })

  it('renders project source bindings and project items from project APIs', async () => {
    renderPage()

    expect(await screen.findByText('Research Project')).toBeInTheDocument()
    expect(screen.getByText(/Monitor: Research feed/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'RSS feeds' })).toHaveAttribute('href', '/sources/conn-1')
    expect(screen.queryByText(/a previous scan failed/i)).not.toBeInTheDocument()
    expect(screen.getByText('Collected paper')).toBeInTheDocument()
    const readerHref = new URL(screen.getByRole('link',{name:'Open reader'}).getAttribute('href')!, 'https://app.test')
    expect(readerHref.searchParams.get('from')).toBe('project')
    expect(readerHref.searchParams.get('returnTo')).toBe('/projects/project-1/sources?tab=settings')
    expect(screen.queryByText('Project corpus')).not.toBeInTheDocument()

    await waitFor(() => {
      expect(projectsApi.sourceBindings).toHaveBeenCalledWith('project-1')
      expect(sourcesApi.projectItems).toHaveBeenCalledWith(expect.objectContaining({ project_id: 'project-1', limit: 50 }))
      expect(projectsApi.corpus).not.toHaveBeenCalled()
    })
  })

  it('derives the graph lens from an active extraction profile, not Template provenance', async () => {
    vi.mocked(projectsApi.get).mockResolvedValueOnce({
      id: 'project-1',
      space_id: 'space-1',
      owner_user_id: 'user-1',
      name: 'Academic Project',
      description: null,
      status: 'active',
      current_focus: null,
      settings_json: null,
      active_brief_version_id: null,
      archived_at: null,
      created_at: '2026-07-01T00:00:00.000Z',
      updated_at: '2026-07-01T00:00:00.000Z',
    })
    vi.mocked(projectsApi.sourceBindings).mockResolvedValueOnce([{
      id: 'binding-academic', space_id: 'space-1', project_id: 'project-1', source_channel_id: 'channel-1',
      binding_key: 'default', status: 'active', priority: 0, delivery_scope: 'project_members',
      collection_notifications_enabled: true, standing_comparison_enabled: true,
      filters_json: {}, routing_policy_json: {}, extraction_policy_json: { profile_key: 'academic_paper_v1' },
      extraction_profile: { key: 'academic_paper_v1', display_name: 'Academic paper', entity_type: 'academic_paper', graph_lens_id: 'academic_citation_v1' },
      created_by_user_id: 'user-1', created_at: '2026-07-01T00:00:00.000Z', updated_at: '2026-07-01T00:00:00.000Z',
    }])
    renderPage()

    const graphLink = await screen.findByRole('link', { name: /open graph/i })
    expect(graphLink).toHaveAttribute('href', '/graph?project_id=project-1&lens_id=academic_citation_v1')
    expect(screen.getByRole('link', { name: /create reusable source/i })).toHaveAttribute(
      'href',
      '/sources',
    )
    expect(screen.getByText('Sources')).toBeInTheDocument()
    expect(screen.getByText('Advanced monitor state')).toBeInTheDocument()
    expect(screen.getByText(/Cursor empty · watermark/)).toBeInTheDocument()
    expect(projectsApi.get).toHaveBeenCalledWith('project-1')
  })

  it('pages through collected items and resets the page when the date changes', async () => {
    vi.mocked(sourcesApi.projectItems).mockImplementation(async ({ offset = 0 }) => ({
      items: [], total: 75, offset, limit: 50,
    }))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }))
    expect(await screen.findByText('51–75 of 75')).toBeInTheDocument()
    expect(sourcesApi.projectItems).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 50 }))
    fireEvent.change(screen.getByLabelText('Collected date'), { target: { value: '2026-07-02' } })
    await waitFor(() => expect(sourcesApi.projectItems).toHaveBeenLastCalledWith(expect.objectContaining({
      matched_date: '2026-07-02', offset: 0,
    })))
  })

  it('uses the activity date query as a project item filter', async () => {
    renderPage('/spaces/space-1/projects/project-1/sources?date=2026-07-01')

    expect(await screen.findByLabelText('Collected date')).toHaveValue('2026-07-01')
    await waitFor(() => {
      expect(sourcesApi.projectItems).toHaveBeenCalledWith(expect.objectContaining({
        project_id: 'project-1',
        matched_date: '2026-07-01',
        matched_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }))
    })
  })

  it('keeps the notification date in UTC until the user selects a new date', async () => {
    renderPage('/spaces/space-1/projects/project-1/sources?date=2026-07-01&date_zone=UTC')
    const date = await screen.findByLabelText('Collected date')
    expect(sourcesApi.projectItems).toHaveBeenCalledWith(expect.objectContaining({
      matched_date: '2026-07-01', matched_timezone: 'UTC',
    }))
    fireEvent.change(date, { target: { value: '2026-07-02' } })
    await waitFor(() => expect(sourcesApi.projectItems).toHaveBeenLastCalledWith(expect.objectContaining({
      matched_date: '2026-07-02', matched_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    })))
  })

  it('runs scan and backfill from binding actions', async () => {
    vi.mocked(sourcesApi.channels).mockResolvedValue([{
      id: 'channel-1',
      space_id: 'space-1',
      source_connection_id: 'conn-1',
      source_name: 'arXiv',
      name: 'Research feed',
      channel_type: 'search',
      endpoint_url: 'https://export.arxiv.org/api/query',
      query: { search_query: 'all:research' },
      provider_query: { search_query: 'all:research' },
      query_fingerprint: 'fingerprint-1',
      status: 'active',
      fetch_frequency: 'daily',
      schedule_rule: null,
      provider: { key: 'arxiv', display_name: 'arXiv' },
      connection_status: 'active',
      capture_policy: 'extract_text',
      scan_state: { status: 'active', cursor: {}, watermark: {}, next_run_at: null, last_run_at: null },
    }])
    renderPage()

    let finishJob!: () => void
    vi.mocked(waitForJobResult).mockImplementationOnce(() => new Promise(resolve => {
      finishJob = () => resolve({ status: 'completed' } as never)
    }))
    let finishDispatch!: () => void
    vi.mocked(sourcesApi.runJob).mockImplementationOnce(() => new Promise(resolve => {
      finishDispatch = () => resolve({
        job_id: 'dispatch-1', status: 'pending', source_channel_id: null,
        extraction_job_id: 'job-1', extraction_status: 'pending',
      })
    }))
    fireEvent.click(await screen.findByRole('button', { name: /run scan/i }))
    await waitFor(() => expect(sourcesApi.runJob).toHaveBeenCalledWith('job-1', { spaceId: 'space-1' }))
    expect(sourcesApi.scanChannel).toHaveBeenCalledWith('channel-1', { spaceId: 'space-1' })
    expect(toast.success).not.toHaveBeenCalled()
    finishDispatch()
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Monitor scan queued'))
    const scan = screen.getByRole('button', { name: /run scan/i })
    expect(scan).toBeDisabled()
    expect(screen.getByRole('button', { name: /^(enable|disable) standing$/i })).toBeEnabled()
    expect(screen.getByRole('button', { name: /import history/i })).toBeEnabled()
    fireEvent.click(scan)
    expect(sourcesApi.scanChannel).toHaveBeenCalledTimes(1)
    await act(async () => finishJob())
    await waitFor(() => expect(screen.getByRole('button', { name: /run scan/i })).toBeEnabled())

    fireEvent.click(await screen.findByRole('button', { name: /import history/i }))
    await waitFor(() => expect(projectsApi.proposeBindingBackfill).toHaveBeenCalledWith('project-1','binding-1',expect.objectContaining({strategy:expect.objectContaining({window_unit:'date_window'})})))
    expect(projectsApi.get).toHaveBeenCalledTimes(1)
  })

  it('uses the product confirmation dialog before removing a binding', async () => {
    vi.mocked(projectsApi.deleteSourceBinding).mockResolvedValue({ id: 'binding-1', status: 'archived' })
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: /^remove$/i }))
    expect(screen.getByRole('heading', { name: /remove source from project/i })).toBeInTheDocument()
    expect(projectsApi.deleteSourceBinding).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /remove source/i }))
    await waitFor(() => expect(projectsApi.deleteSourceBinding).toHaveBeenCalledWith('project-1', 'binding-1'))
  })

  it('keeps a second removal dialog open when an earlier removal finishes', async () => {
    const [binding] = await projectsApi.sourceBindings('project-1')
    vi.mocked(projectsApi.sourceBindings).mockResolvedValue([binding!, { ...binding!, id: 'binding-2' }])
    let finishFirst!: () => void
    vi.mocked(projectsApi.deleteSourceBinding)
      .mockImplementationOnce(() => new Promise(resolve => {
        finishFirst = () => resolve({ id: 'binding-1', status: 'archived' })
      }))
      .mockResolvedValueOnce({ id: 'binding-2', status: 'archived' })
    const page = (visible: boolean) => (
      <MemoryRouter initialEntries={['/spaces/space-1/projects/project-1/sources']}>
        <Routes>
          <Route path="/spaces/:spaceId/projects/:projectId/sources" element={<ProjectSourcesPage visible={visible} />} />
        </Routes>
      </MemoryRouter>
    )
    const { rerender } = render(page(true))
    fireEvent.click((await screen.findAllByRole('button', { name: 'Remove' }))[0]!)
    fireEvent.click(screen.getByRole('button', { name: 'Remove source' }))
    expect(projectsApi.deleteSourceBinding).toHaveBeenCalledWith('project-1', 'binding-1')

    rerender(page(false))
    rerender(page(true))
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[1]!)
    await act(async () => finishFirst())

    fireEvent.click(screen.getByRole('button', { name: 'Remove source' }))
    await waitFor(() => expect(projectsApi.deleteSourceBinding).toHaveBeenLastCalledWith('project-1', 'binding-2'))
  })

  it('keeps add-source choices when an earlier removal refreshes configuration', async () => {
    const [channel] = await sourcesApi.channels()
    const [binding] = await projectsApi.sourceBindings('project-1')
    const alternative = { ...channel!, id: 'channel-2', name: 'Alternative source' }
    vi.mocked(sourcesApi.channels).mockResolvedValue([channel!, alternative])
    vi.mocked(projectsApi.sourceBindings).mockResolvedValueOnce([binding!]).mockResolvedValue([])
    let finishRemoval!: () => void
    vi.mocked(projectsApi.deleteSourceBinding).mockImplementationOnce(() => new Promise(resolve => {
      finishRemoval = () => resolve({ id: 'binding-1', status: 'archived' })
    }))
    vi.mocked(projectsApi.createSourceBinding).mockResolvedValueOnce({ id: 'binding-new' } as never)
    const page = (visible: boolean) => (
      <MemoryRouter initialEntries={['/spaces/space-1/projects/project-1/sources']}>
        <Routes>
          <Route path="/spaces/:spaceId/projects/:projectId/sources" element={<ProjectSourcesPage visible={visible} />} />
        </Routes>
      </MemoryRouter>
    )
    const { rerender } = render(page(true))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove source' }))
    rerender(page(false))
    rerender(page(true))

    fireEvent.click(screen.getByRole('button', { name: 'Add source' }))
    expect(screen.getByText('Alternative source')).toBeVisible()
    fireEvent.click(screen.getByRole('checkbox', { name: /Backfill existing items/ }))
    await act(async () => finishRemoval())

    expect(screen.getByText('Alternative source')).toBeVisible()
    expect(screen.getByRole('checkbox', { name: /Backfill existing items/ })).not.toBeChecked()
    fireEvent.click(screen.getAllByRole('button', { name: 'Add source' }).at(-1)!)
    await waitFor(() => expect(projectsApi.createSourceBinding).toHaveBeenCalledWith('project-1', expect.objectContaining({
      source_channel_id: 'channel-2',
      backfill_history: false,
    })))
  })

  it('keeps the reopened add-source draft when the prior submission succeeds', async () => {
    vi.mocked(projectsApi.sourceBindings).mockResolvedValue([])
    let finishFirst!: () => void
    vi.mocked(projectsApi.createSourceBinding).mockImplementationOnce(() => new Promise(resolve => {
      finishFirst = () => resolve({ id: 'binding-new' } as never)
    }))
    renderPage()

    fireEvent.click((await screen.findAllByRole('button', { name: 'Add source' }))[0]!)
    fireEvent.click(screen.getAllByRole('button', { name: 'Add source' }).at(-1)!)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Add source' }).at(-1)!)
    fireEvent.click(screen.getByRole('checkbox', { name: /Backfill existing items/ }))
    await act(async () => finishFirst())

    expect(screen.getByRole('dialog')).toBeVisible()
    expect(screen.getByRole('checkbox', { name: /Backfill existing items/ })).not.toBeChecked()
    expect(screen.getAllByRole('button', { name: 'Add source' }).at(-1)!).toBeEnabled()
  })

  it.each(['success', 'failure'])('prompts for a new source after configuration refresh: %s', async outcome => {
    const [channel] = await sourcesApi.channels()
    const [binding] = await projectsApi.sourceBindings('project-1')
    vi.mocked(sourcesApi.channels).mockResolvedValue([channel!, { ...channel!, id: 'channel-2', name: 'Alternative source' }])
    let finishRefresh!: () => void
    vi.mocked(projectsApi.sourceBindings).mockResolvedValueOnce([]).mockImplementationOnce(() => new Promise((resolve, reject) => {
      finishRefresh = () => {
        if (outcome === 'failure') reject(new Error('Bindings unavailable'))
        else resolve([binding!])
      }
    })).mockResolvedValue([binding!])
    let finishFirst!: () => void
    vi.mocked(projectsApi.createSourceBinding).mockImplementationOnce(() => new Promise(resolve => {
      finishFirst = () => resolve({ id: 'binding-1' } as never)
    }))
    renderPage()

    fireEvent.click((await screen.findAllByRole('button', { name: 'Add source' }))[0]!)
    fireEvent.click(screen.getAllByRole('button', { name: 'Add source' }).at(-1)!)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Add source' })[0]!)
    fireEvent.click(screen.getByRole('checkbox', { name: /Backfill existing items/ }))
    await act(async () => finishFirst())

    const saving = screen.getByRole('button', { name: 'Adding...' })
    expect(saving).toBeDisabled()
    fireEvent.click(saving)
    expect(projectsApi.createSourceBinding).toHaveBeenCalledTimes(1)
    await act(async () => finishRefresh())

    if (outcome === 'failure') {
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not refresh source settings')
      const submit = screen.getAllByRole('button', { name: 'Add source' }).at(-1)!
      expect(submit).toBeDisabled()
      fireEvent.click(submit)
      expect(projectsApi.createSourceBinding).toHaveBeenCalledTimes(1)
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    }
    expect(await screen.findByText(/Choose another source/)).toBeVisible()
    const select = screen.getByRole('button', { name: 'Source' })
    expect(select).not.toHaveTextContent('channel-1')
    expect(screen.getAllByRole('button', { name: 'Add source' }).at(-1)!).toBeDisabled()
    fireEvent.click(select)
    fireEvent.click(screen.getByRole('option', { name: 'Alternative source' }))
    expect(screen.getAllByRole('button', { name: 'Add source' }).at(-1)!).toBeEnabled()
    expect(screen.getByRole('checkbox', { name: /Backfill existing items/ })).not.toBeChecked()
  })

  it('binds a Source without implicitly opting into Standing deep research', async () => {
    vi.mocked(projectsApi.sourceBindings).mockResolvedValueOnce([])
    vi.mocked(projectsApi.createSourceBinding).mockResolvedValue({ id: 'binding-new' } as never)
    renderPage()

    fireEvent.click((await screen.findAllByRole('button', { name: /add source/i }))[0]!)
    const addSourceButtons = screen.getAllByRole('button', { name: /add source/i })
    fireEvent.click(addSourceButtons[addSourceButtons.length - 1]!)

    await waitFor(() => expect(projectsApi.createSourceBinding).toHaveBeenCalledWith('project-1', expect.objectContaining({
      source_channel_id: 'channel-1',
      delivery_scope: 'project_members',
      backfill_history: true,
      standing_comparison_enabled: false,
      extraction_policy: { profile_key: 'generic_document_v1' },
    })))
    expect(projectsApi.proposeSourceBinding).not.toHaveBeenCalled()
  })

  it('shows and persists each binding profile and Standing setting', async () => {
    vi.mocked(projectsApi.updateSourceBinding).mockResolvedValue({ id: 'binding-1' } as never)
    renderPage()

    expect(await screen.findByText('Generic document')).toBeInTheDocument()
    expect(screen.getByText('Standing off')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Enable standing' }))
    await waitFor(() => expect(projectsApi.updateSourceBinding).toHaveBeenCalledWith(
      'project-1',
      'binding-1',
      { standing_comparison_enabled: true },
    ))
  })

  it('keeps Standing disabled until the newer of two overlapping refreshes finishes', async () => {
    const [binding] = await projectsApi.sourceBindings('project-1')
    const second = { ...binding!, id: 'binding-2' }
    const enabled = { ...binding!, standing_comparison_enabled: true }
    let finishOlder!: () => void
    let finishNewer!: () => void
    vi.mocked(projectsApi.sourceBindings)
      .mockResolvedValueOnce([binding!, second])
      .mockImplementationOnce(() => new Promise(resolve => {
        finishOlder = () => resolve([enabled, second])
      }))
      .mockImplementationOnce(() => new Promise(resolve => {
        finishNewer = () => resolve([enabled, { ...second, status: 'paused' }])
      }))
    vi.mocked(projectsApi.updateSourceBinding).mockResolvedValue(enabled)
    renderPage()

    const enable = (await screen.findAllByRole('button', { name: 'Enable standing' }))[0]!
    fireEvent.click(enable)
    await waitFor(() => expect(finishOlder).toBeDefined())
    fireEvent.click(screen.getAllByRole('button', { name: 'Pause' })[1]!)
    await waitFor(() => expect(finishNewer).toBeDefined())
    await act(async () => finishOlder())

    expect(enable).toBeDisabled()
    fireEvent.click(enable)
    expect(projectsApi.updateSourceBinding).toHaveBeenCalledTimes(2)
    await act(async () => finishNewer())
    expect(screen.getByRole('button', { name: 'Disable standing' })).toBeEnabled()
  })

  it.each(['page', 'dialog'])('recovers an initial catalog failure from the %s retry', async entry => {
    vi.mocked(projectsApi.sourceExtractionProfiles).mockRejectedValueOnce(new Error('Profiles unavailable'))
    renderPage()

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not refresh source settings')
    if (entry === 'dialog') {
      fireEvent.click(screen.getAllByRole('button', { name: 'Add source' })[0]!)
      expect(screen.getByRole('dialog')).toBeVisible()
    }
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    if (entry === 'dialog') {
      const select = await screen.findByRole('button', { name: 'Extraction profile' })
      await waitFor(() => expect(select).toHaveTextContent('Generic document'))
      fireEvent.click(select)
      expect(screen.getByRole('option', { name: 'Academic paper' })).toBeVisible()
      fireEvent.click(screen.getByRole('option', { name: 'Academic paper' }))
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    }
    const profile = await screen.findByRole('button', { name: /Extraction profile for/ })
    expect(profile).toBeEnabled()
    fireEvent.click(profile)
    expect(screen.getByRole('option', { name: 'Academic paper' })).toBeVisible()
    expect(projectsApi.sourceExtractionProfiles).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('heading', { name: 'Research Project' })).toBeVisible()
    expect(screen.getByText('Collected items', { selector: 'span' }).parentElement?.parentElement).toHaveTextContent('1')
  })

  it('shows the saved extraction profile when refreshing materials fails', async () => {
    const [binding] = await projectsApi.sourceBindings('project-1')
    const saved = {
      ...binding!,
      extraction_policy_json: { profile_key: 'academic_paper_v1' },
      extraction_profile: { key: 'academic_paper_v1', display_name: 'Academic paper', entity_type: 'academic_paper', graph_lens_id: null },
    }
    vi.mocked(projectsApi.sourceBindings).mockResolvedValueOnce([binding!]).mockResolvedValueOnce([saved])
    vi.mocked(projectsApi.updateSourceBinding).mockResolvedValueOnce(saved)
    renderPage()

    const profile = await screen.findByRole('button', { name: /Extraction profile for/ })
    vi.mocked(sourcesApi.projectItems).mockRejectedValueOnce(new Error('Materials unavailable'))
    fireEvent.click(profile)
    fireEvent.click(screen.getByRole('option', { name: 'Academic paper' }))

    await waitFor(() => expect(profile).toHaveTextContent('Academic paper'))
    expect(screen.getByRole('button', { name: 'Enable standing' })).toBeEnabled()
    expect(screen.queryByText(/Could not refresh source settings/)).not.toBeInTheDocument()
  })

  it('blocks stale Standing changes until configuration reloads', async () => {
    const [binding] = await projectsApi.sourceBindings('project-1')
    const enabled = { ...binding!, standing_comparison_enabled: true }
    vi.mocked(projectsApi.sourceBindings)
      .mockResolvedValueOnce([binding!])
      .mockRejectedValueOnce(new Error('Bindings unavailable'))
      .mockResolvedValue([enabled])
    vi.mocked(projectsApi.updateSourceBinding).mockResolvedValue(enabled)
    renderPage()

    const enable = await screen.findByRole('button', { name: 'Enable standing' })
    fireEvent.click(enable)
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not refresh source settings')
    expect(enable).toBeDisabled()
    fireEvent.click(enable)
    expect(projectsApi.updateSourceBinding).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    const disable = await screen.findByRole('button', { name: 'Disable standing' })
    expect(disable).toBeEnabled()
    fireEvent.click(disable)
    expect(projectsApi.updateSourceBinding).toHaveBeenLastCalledWith('project-1', 'binding-1', {
      standing_comparison_enabled: false,
    })
  })

  it('shows domain screening fields only when a bound profile declares them', async () => {
    vi.mocked(projectResearchApi.screeningCriteria).mockResolvedValueOnce({
      ...{
    id: null,
    project_id: 'project-1',
    include_keywords: [],
    exclude_keywords: [],
    domain_criteria: {},
    available_domain_criteria: [],
    date_range_start: null,
    date_range_end: null,
    source_restrictions: [],
    required_evidence_fields: [],
    created_at: null,
    updated_at: null,
  },
      domain_criteria: { methods: ['randomized'] },
      available_domain_criteria: ['methods'],
    })
    renderPage()

    expect(await screen.findByLabelText('Methods')).toHaveValue('randomized')
    expect(screen.queryByLabelText('sample size')).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Methods'), { target: { value: 'randomized, observational' } })
    fireEvent.click(screen.getByRole('button', { name: /save criteria/i }))

    await waitFor(() => expect(projectResearchApi.upsertScreeningCriteria).toHaveBeenCalledWith(
      'project-1',
      expect.objectContaining({ domain_criteria: { methods: ['randomized', 'observational'] } }),
    ))
  })

  it('lets a screening list be typed key by key, with spaces and commas', async () => {
    const user = userEvent.setup({ delay: null })
    renderPage()
    const include = await screen.findByLabelText('Include keywords or concepts')
    await waitFor(() => expect(include).toBeEnabled())

    await user.type(include, 'agent memory, retrieval')
    expect(include).toHaveValue('agent memory, retrieval')
    fireEvent.click(screen.getByRole('button', { name: /save criteria/i }))

    await waitFor(() => expect(projectResearchApi.upsertScreeningCriteria).toHaveBeenCalledWith(
      'project-1',
      expect.objectContaining({ include_keywords: ['agent memory', 'retrieval'] }),
    ))
  })

  it('keeps domain screening fields absent when no active profile declares one', async () => {
    renderPage()
    await screen.findByText('Screening criteria')
    expect(screen.queryByLabelText('Methods')).not.toBeInTheDocument()
  })

  it('keeps corpus review controls out of the acquisition surface', async () => {
    renderPage()
    await screen.findByText('Collected paper')
    expect(screen.queryByRole('button', { name: /sync corpus/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^new$/i })).not.toBeInTheDocument()
    expect(projectsApi.backfillCorpusFromSources).not.toHaveBeenCalled()
    expect(projectsApi.updateCorpusItem).not.toHaveBeenCalled()
  })
})

/**
 * What this Project's sources produced, and saving a URL into them.
 *
 * Derived source signals are on this page, with the bindings and items they
 * come from. Do not split the pipeline onto the Project Overview.
 */
describe('ProjectSourcesPage derived source signals', () => {
  it('shows active evidence, recommendations, and reader annotations for the project', async () => {
    vi.mocked(sourcesApi.evidence).mockResolvedValue({
      items: [{
        id: 'evidence-1', space_id: 'space-1', source_item_id: 'item-1',
        extraction_job_id: null, source_snapshot_id: null,
        source_object_type: null, source_object_id: null,
        evidence_type: 'excerpt', title: 'Useful evidence',
        content_excerpt: 'Project-relevant excerpt.', content_hash: null, artifact_id: null,
        source_uri: 'https://example.test/item', source_title: 'Collected paper', source_author: null,
        occurred_at: null, trust_level: 'normal', extraction_method: 'connection_scan',
        confidence: 0.7, status: 'active', metadata_json: null,
        created_by_user_id: null, created_by_agent_id: null, created_by_run_id: null,
        created_at: '2026-07-01T00:00:00.000Z', updated_at: '2026-07-01T00:00:00.000Z',
      }],
      total: 1, limit: 5, offset: 0,
    } as never)
    vi.mocked(readerApi.listByProject).mockResolvedValue({
      items: [{
        id: 'ann-1', space_id: 'space-1', project_id: 'project-1',
        document_type: 'source_item', document_id: 'item-1',
        annotation_type: 'excerpt', quote_text: 'Highlighted content from the article.',
        anchor_json: {
          schema_version: 1, normalizer: 'plain_text_v1',
          quote_text: 'Highlighted content from the article.',
          text_range: { start: 0, end: 38, unit: 'utf16' as const },
          before_context: '', after_context: '',
        },
        color: null, label: null, visibility: 'space_shared', status: 'active',
        anchor_state: 'unverified' as const, created_by_user_id: 'user-1',
        created_at: '2026-07-01T00:00:00.000Z', updated_at: '2026-07-01T00:00:00.000Z',
      }],
    } as never)

    renderPage()

    expect(await screen.findByText('Useful evidence')).toBeInTheDocument()

    // The annotation card links back to the Library reader — it never owns
    // the reader, and offers no annotation controls of its own.
    const link = await screen.findByRole('link', { name: /highlighted content from the article/i })
    const destination = new URL(link.getAttribute('href')!, 'http://test')
    expect(destination.pathname).toBe('/library/items/item-1')
    expect(destination.searchParams.get('from')).toBe('project')
    expect(destination.searchParams.get('returnTo')).toBe('/projects/project-1/sources?tab=settings')
    expect(screen.queryByRole('button', { name: /save annotation/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /delete annotation/i })).toBeNull()

    await waitFor(() => {
      expect(sourcesApi.evidence).toHaveBeenCalledWith({ project_id: 'project-1', status: 'active', limit: 5 })
      expect(sourcesApi.postProcessingDecisions).toHaveBeenCalled()
      expect(readerApi.listByProject).toHaveBeenCalledWith('project-1', 5)
    })
  })

  /**
   * Distinct from "Import history": this asks nothing of the provider, it
   * re-evaluates the binding against material the Source already collected.
   * The Project Overview owned it before Areas took their surfaces back, and
   * "Import history" is not a substitute — that one is proposal-gated and
   * offered only for search channels.
   */
  it('blocks stale Pause and re-link actions until configuration reloads after a failed refresh', async () => {
    const [binding] = await projectsApi.sourceBindings('project-1')
    vi.mocked(projectsApi.sourceBindings)
      .mockResolvedValueOnce([binding!])
      .mockRejectedValueOnce(new Error('Bindings unavailable'))
      .mockResolvedValueOnce([{ ...binding!, status: 'paused' }])
    vi.mocked(projectsApi.updateSourceBinding).mockResolvedValueOnce({ ...binding!, status: 'paused' })
    renderPage()

    const pause = await screen.findByRole('button', { name: 'Pause' })
    fireEvent.click(pause)
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not refresh source settings')
    expect(pause).toBeDisabled()
    const relink = screen.getByRole('button', { name: /re-link collected items/i })
    expect(relink).toBeDisabled()
    fireEvent.click(relink)
    expect(sourcesApi.backfillProjectSourceBinding).not.toHaveBeenCalled()
    fireEvent.click(pause)
    expect(projectsApi.updateSourceBinding).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('button', { name: 'Resume' })).toBeEnabled()
    expect(relink).toBeDisabled()
  })

  it('offers a configuration retry when refreshing after a re-link fails', async () => {
    const bindings = await projectsApi.sourceBindings('project-1')
    vi.mocked(projectsApi.sourceBindings)
      .mockResolvedValueOnce(bindings)
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValueOnce([])
    vi.mocked(sourcesApi.backfillProjectSourceBinding).mockResolvedValueOnce({ created_links: 1 } as never)
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /re-link collected items/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not refresh source settings')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /re-link collected items/i })).not.toBeInTheDocument()
    expect(sourcesApi.backfillProjectSourceBinding).toHaveBeenCalledTimes(1)
  })

  it('discards a configuration refresh after navigating to another project', async () => {
    type Bindings = Awaited<ReturnType<typeof projectsApi.sourceBindings>>
    const original = await projectsApi.sourceBindings('project-1')
    let finish!: (bindings: Bindings) => void
    vi.mocked(projectsApi.sourceBindings).mockClear()
      .mockResolvedValueOnce(original)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce([])
    vi.mocked(sourcesApi.backfillProjectSourceBinding).mockResolvedValueOnce({ created_links: 1 } as never)
    render(
      <MemoryRouter initialEntries={['/spaces/space-1/projects/project-1/sources']}>
        <Link to="/spaces/space-1/projects/project-2/sources">Switch project</Link>
        <Routes>
          <Route path="/spaces/:spaceId/projects/:projectId/sources" element={<ProjectSourcesPage />} />
        </Routes>
      </MemoryRouter>,
    )
    fireEvent.click(await screen.findByRole('button', { name: /re-link collected items/i }))
    await waitFor(() => expect(projectsApi.sourceBindings).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByRole('link', { name: 'Switch project' }))
    await waitFor(() => expect(projectsApi.sourceBindings).toHaveBeenLastCalledWith('project-2'))
    await act(async () => finish(original))
    expect(screen.queryByRole('button', { name: /re-link collected items/i })).not.toBeInTheDocument()
  })

  it('refreshes the current page when a re-link finishes after paging', async () => {
    type Result = Awaited<ReturnType<typeof sourcesApi.backfillProjectSourceBinding>>
    let finish!: (result: Result) => void
    vi.mocked(sourcesApi.backfillProjectSourceBinding).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    vi.mocked(sourcesApi.projectItems).mockImplementation(async ({ offset = 0 }) => ({
      items: [], total: 75, offset, limit: 50,
    }))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /re-link collected items/i }))
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }))
    await screen.findByText('51–75 of 75')
    const callsBeforeRefresh = vi.mocked(sourcesApi.projectItems).mock.calls.length
    finish({ created_links: 1 } as Result)
    await waitFor(() => expect(sourcesApi.projectItems).toHaveBeenCalledTimes(callsBeforeRefresh + 1))
    expect(sourcesApi.projectItems).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 50 }))
  })

  it('keeps each binding disabled when another re-link fails', async () => {
    type Result = Awaited<ReturnType<typeof sourcesApi.backfillProjectSourceBinding>>
    const [binding] = await projectsApi.sourceBindings('project-1')
    vi.mocked(projectsApi.sourceBindings).mockResolvedValue([binding!, { ...binding!, id: 'binding-2' }])
    const completions: Array<(result: Result) => void> = []
    let fail!: (error: Error) => void
    const pending = () => new Promise<Result>(resolve => completions.push(resolve))
    vi.mocked(sourcesApi.backfillProjectSourceBinding).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
      .mockImplementationOnce(pending)
    renderPage()
    const buttons = await screen.findAllByRole('button', { name: /re-link collected items/i })
    fireEvent.click(buttons[0]!)
    fireEvent.click(buttons[1]!)
    expect(buttons[0]).toBeDisabled()
    expect(buttons[1]).toBeDisabled()
    await act(async () => fail(new Error("Re-link failed")))
    expect(buttons[0]).toBeEnabled()
    expect(buttons[1]).toBeDisabled()
    await act(async () => completions[0]!({ created_links: 1 } as Result))
    expect(buttons[1]).toBeEnabled()
  })

  it('re-links already-collected items without going through a history-import proposal', async () => {
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: /re-link collected items/i }))

    await waitFor(() => {
      expect(sourcesApi.backfillProjectSourceBinding).toHaveBeenCalledWith('project-1', 'binding-1')
    })
    expect(projectsApi.proposeBindingBackfill).not.toHaveBeenCalled()
  })

  it('saves a URL directly to a project-linked Source', async () => {
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: /^save url$/i }))
    expect(await screen.findByRole('dialog', { name: /^save url$/i })).toBeInTheDocument()

    fireEvent.change(screen.getByPlaceholderText('https://example.com/post'), { target: { value: 'https://example.test/saved' } })
    fireEvent.change(screen.getByPlaceholderText('Optional'), { target: { value: 'Saved article' } })

    const buttons = screen.getAllByRole('button', { name: /^save url$/i })
    fireEvent.click(buttons[buttons.length - 1]!)

    await waitFor(() => {
      expect(sourcesApi.createManualUrl).toHaveBeenCalledWith({
        url: 'https://example.test/saved',
        title: 'Saved article',
        connection_id: 'conn-1',
        queue_content: false,
      })
    })
  })

  it('attaches an already saved URL to the selected project source', async () => {
    vi.mocked(sourcesApi.createManualUrl).mockResolvedValueOnce({
      ...manualUrlItem, id: 'item-existing', connection_id: null,
    } as never)

    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: /^save url$/i }))
    fireEvent.change(await screen.findByPlaceholderText('https://example.com/post'), { target: { value: 'https://example.test/existing' } })

    const buttons = screen.getAllByRole('button', { name: /^save url$/i })
    fireEvent.click(buttons[buttons.length - 1]!)

    await waitFor(() => {
      expect(sourcesApi.updateItem).toHaveBeenCalledWith('item-existing', { connection_id: 'conn-1' })
    })
  })

  it('changes the source for a manually saved URL item', async () => {
    vi.mocked(sourcesApi.channels).mockResolvedValue([
      {
        id: 'channel-1', space_id: 'space-1', source_connection_id: 'conn-1',
        source_name: 'RSS feeds', name: 'Research feed', channel_type: 'feed',
        endpoint_url: 'https://example.test/feed.xml', query: {}, provider_query: {},
        query_fingerprint: 'fingerprint-1', status: 'active', fetch_frequency: 'daily',
        schedule_rule: null, provider: { key: 'generic_rss', display_name: 'RSS' },
        connection_status: 'active', capture_policy: 'reference_only',
        scan_state: { status: 'active', cursor: {}, watermark: {}, next_run_at: null, last_run_at: null },
      },
      {
        id: 'channel-2', space_id: 'space-1', source_connection_id: 'conn-2',
        source_name: 'Engineering feeds', name: 'Engineering feed', channel_type: 'feed',
        endpoint_url: 'https://example.test/eng.xml', query: {}, provider_query: {},
        query_fingerprint: 'fingerprint-2', status: 'active', fetch_frequency: 'daily',
        schedule_rule: null, provider: { key: 'generic_rss', display_name: 'RSS' },
        connection_status: 'active', capture_policy: 'reference_only',
        scan_state: { status: 'active', cursor: {}, watermark: {}, next_run_at: null, last_run_at: null },
      },
    ] as never)
    vi.mocked(projectsApi.sourceBindings).mockResolvedValue([
      {
        id: 'binding-1', space_id: 'space-1', project_id: 'project-1',
        source_channel_id: 'channel-1', binding_key: 'default', status: 'active', priority: 0,
        delivery_scope: 'project_members', collection_notifications_enabled: true,
        standing_comparison_enabled: false, filters_json: {}, routing_policy_json: {},
        extraction_policy_json: {}, created_by_user_id: 'user-1',
        created_at: '2026-07-01T00:00:00.000Z', updated_at: '2026-07-01T00:00:00.000Z',
      },
      {
        id: 'binding-2', space_id: 'space-1', project_id: 'project-1',
        source_channel_id: 'channel-2', binding_key: 'default', status: 'active', priority: 0,
        delivery_scope: 'project_members', collection_notifications_enabled: true,
        standing_comparison_enabled: false, filters_json: {}, routing_policy_json: {},
        extraction_policy_json: {}, created_by_user_id: 'user-1',
        created_at: '2026-07-01T00:00:00.000Z', updated_at: '2026-07-01T00:00:00.000Z',
      },
    ] as never)
    vi.mocked(sourcesApi.projectItems).mockResolvedValue({
      items: [{
        id: 'project-item-1', space_id: 'space-1', project_id: 'project-1',
        project_source_binding_id: 'binding-1', source_channel_id: 'channel-1',
        source_connection_id: 'conn-1', source_item_id: 'item-manual', status: 'active',
        matched_at: '2026-07-01T00:00:00.000Z',
        match_reason: 'project_source_binding:binding-1',
        created_at: '2026-07-01T00:00:00.000Z', updated_at: '2026-07-01T00:00:00.000Z',
        item: manualUrlItem,
      }],
      total: 1, limit: 50, offset: 0,
    } as never)

    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Source for Saved URL' }))
    fireEvent.click(screen.getByRole('option', { name: /^engineering feed .*rss$/i }))

    await waitFor(() => {
      expect(sourcesApi.updateItem).toHaveBeenCalledWith('item-manual', { connection_id: 'conn-2' })
    })
  })
})

describe('projectSourceOptions', () => {
  it('offers only the connections of active bindings, since a paused binding routes nothing into the Project', () => {
    const channel = (id: string, connectionId: string) => ({
      id, source_connection_id: connectionId, name: `Channel ${id}`, provider: { key: 'rss', display_name: 'RSS' },
    })
    const binding = (channelId: string, status: string) => ({ id: `binding-${channelId}`, source_channel_id: channelId, status })
    const options = projectSourceOptions(
      [binding('ch-paused', 'paused'), binding('ch-active', 'active')] as never,
      [channel('ch-paused', 'conn-paused'), channel('ch-active', 'conn-active')] as never,
    )
    expect(options.map(option => option.value)).toEqual(['conn-active'])
  })
})
