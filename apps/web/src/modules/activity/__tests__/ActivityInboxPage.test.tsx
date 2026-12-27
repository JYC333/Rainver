import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { MemoryRouter, Link, Route, Routes } from 'react-router-dom'
import { toast } from 'sonner'
import { deferred } from '../../projects/__tests__/deferred.test-support'
import { clearTabResidue } from '../../../lib/sessionResidue'
import ActivityDetailPage from '../ActivityDetailPage'
import ActivityInboxPage from '../ActivityInboxPage'
import { activityApi, allSpacesApi, projectsApi } from '../../../api/client'
import type { ActivityInboxRecord, Project } from '../../../types/api'
import i18n from '../../../i18n'
import { formatDateTime } from '../../../i18n/format'

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

const scope = vi.hoisted(() => ({ activeSpaceId: 'space-1' as string | null }))

vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: scope.activeSpaceId, activeSpaceName: 'Space One', userId: 'user-1', spaces: [
    { id: 'space-1', name: 'Space One', type: 'personal' }, { id: 'space-2', name: 'Space Two', type: 'team' },
  ] }),
}))

vi.mock('../../../core/spaceNav', () => ({
  SpaceLink: ({ to, spaceId, children, ...props }: { to: string; spaceId?: string; children: ReactNode }) => (
    <Link to={spaceId && !scope.activeSpaceId ? `/spaces/${spaceId}${to}` : to} {...props}>{children}</Link>
  ),
}))

vi.mock('../../../components/ContentAccessControl', () => ({ ContentAccessControl: () => null }))

vi.mock('../../../api/client', () => ({
  allSpacesApi: { list: vi.fn() },
  activityApi: {
    list: vi.fn(),
    review: vi.fn(),
    archive: vi.fn(),
    get: vi.fn(),
    consolidate: vi.fn(),
  },
  projectsApi: {
    list: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 200, offset: 0 }),
  },
}))

function activityRecord(overrides: Partial<ActivityInboxRecord> = {}): ActivityInboxRecord {
  return {
    id: 'activity-1',
    space_id: 'space-1',
    user_id: 'user-1',
    project_folder_id: null,
    agent_id: null,
    source_type: 'user_capture',
    title: 'Captured note',
    content: 'Remember this.',
    source_run_id: null,
    source_task_id: null,
    source_session_id: null,
    source_url: null,
    status: 'raw',
    metadata_json: {},
    visibility: 'space_shared',
    created_at: '2026-07-08T10:00:00.000Z',
    updated_at: '2026-07-08T10:00:00.000Z',
    ...overrides,
  }
}

const briefingActivity = activityRecord({
  id: 'briefing-1',
  source_type: 'source',
  title: 'arXiv - 2026-07-08 briefing',
  content: '2 items screened: 1 relevant, 1 maybe, 0 not relevant.',
  metadata_json: {
    briefing_date: '2026-07-08',
    source_channel_id: 'channel-1',
    source_connection_name: 'arXiv',
    post_processing_run_ids: ['run-1'],
    artifact_ids: ['artifact-1'],
    decision_counts: { relevant: 1, maybe: 1, not_relevant: 0 },
    run_count: 1,
  },
  aggregate_key: 'source:briefing:channel-1:2026-07-08',
})

const recommendationActivity = activityRecord({
  id: 'recommendation-1',
  source_type: 'source',
  title: 'Source recommendation: arXiv',
  content: 'A source covering arXiv is ready for review.',
  aggregate_key: 'source:recommendation:user-1:channel-1',
  visibility: 'private',
  metadata_json: { source_channel_id: 'channel-1', domain_key: 'arxiv.org', path: '/sources' },
})

function project(overrides: Partial<Project> = {}): Project {
  return {
    id: 'project-1',
    space_id: 'space-1',
    owner_user_id: 'user-1',
    name: 'Marginalia',
    description: null,
    status: 'active',
    current_focus: null,
    settings_json: null,
    active_brief_version_id: null,
    created_at: '2026-07-08T10:00:00.000Z',
    updated_at: '2026-07-08T10:00:00.000Z',
    archived_at: null,
    ...overrides,
  }
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/activity']}>
      <Routes>
        <Route path="/activity" element={<ActivityInboxPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('ActivityInboxPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    scope.activeSpaceId = 'space-1'
  })

  it('over all Spaces shows each record with its Space, and reviews and archives it there', async () => {
    scope.activeSpaceId = null
    const rows = [activityRecord({ id: 'a', title: 'Mine' }), activityRecord({ id: 'b', space_id: 'space-2', title: 'Theirs', project_id: 'project-2' })]
    vi.mocked(allSpacesApi.list).mockResolvedValue({ items: rows, total: null, limit: 50, offset: 0, has_more: false,
      spaces: [{ space_id: 'space-1', status: 'ok', total: null }, { space_id: 'space-2', status: 'ok', total: null }] })
    vi.mocked(projectsApi.list).mockResolvedValue({ items: [project({ id: 'project-2', space_id: 'space-2', name: 'Shared work' })], total: 1, limit: 200, offset: 0 })
    renderPage()
    expect(await screen.findByText('Theirs')).toBeInTheDocument()
    expect(screen.getByText('Space Two')).toBeInTheDocument()
    expect(activityApi.list).not.toHaveBeenCalled()
    expect(await screen.findByText('Shared work')).toBeInTheDocument()
    expect(projectsApi.list).toHaveBeenCalledExactlyOnceWith({ limit: 200 }, { spaceId: 'space-2' })
    fireEvent.click(screen.getAllByRole('button', { name: 'Archive' }).at(-1)!)
    await waitFor(() => expect(activityApi.archive).toHaveBeenCalledWith('b', undefined, { spaceId: 'space-2' }))
  })

  it('returns to the previous page after archiving the last filtered row', async () => {
    const firstPage = Array.from({ length: 50 }, (_, index) =>
      activityRecord({ id: `first-${index}`, title: `First-page row ${index}` }))
    const last = activityRecord({ id: 'last', title: 'Last-page row' })
    vi.mocked(activityApi.list)
      .mockResolvedValueOnce([...firstPage, last])
      .mockResolvedValueOnce([last])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(firstPage)
    vi.mocked(activityApi.archive).mockResolvedValue({ ...last, status: 'archived', visibility: 'space_shared', metadata_json: {}, aggregate_key: null, access_level: 'full', owner_user_id: null, occurred_at: null, project_id: null })

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }))
    expect(await screen.findByText('Last-page row')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
    expect(await screen.findByText('First-page row 0')).toBeInTheDocument()
    expect(activityApi.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'raw', offset: 0 }),
      expect.objectContaining({ spaceId: 'space-1' }),
    )
  })

  it('renders briefing pointer rows as links to the Library digest view', async () => {
    vi.mocked(activityApi.list).mockResolvedValue([briefingActivity])

    renderPage()

    expect(await screen.findByRole('link', { name: 'arXiv - 2026-07-08 briefing' }))
      .toHaveAttribute('href', '/library/digests/channel-1/2026-07-08')
    expect(screen.getByRole('link', { name: 'Open Digest' })).toHaveAttribute('href', '/library/digests/channel-1/2026-07-08')
    expect(screen.getByText('1 relevant')).toBeInTheDocument()
    expect(screen.getByText('1 maybe')).toBeInTheDocument()
    expect(screen.getByText('0 not relevant')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Generate proposals' })).not.toBeInTheDocument()
  })

  it('opens the dated Library list for a briefing saved with a connection ID alone', async () => {
    vi.mocked(activityApi.list).mockResolvedValue([{
      ...briefingActivity,
      aggregate_key: 'source:briefing:legacy-connection:2026-07-08',
      metadata_json: { briefing_date: '2026-07-08', source_connection_id: 'legacy-connection' },
    }])
    renderPage()
    expect(await screen.findByRole('link', { name: 'Open Digest' })).toHaveAttribute('href', '/library/digests?briefing_date=2026-07-08')
  })

  it('opens Sources for a recommendation written by the current service', async () => {
    vi.mocked(activityApi.list).mockResolvedValue([recommendationActivity])
    renderPage()
    expect(await screen.findByRole('link', { name: 'Source recommendation: arXiv' })).toHaveAttribute('href', '/sources')
    expect(screen.getByRole('link', { name: 'Review Source' })).toHaveAttribute('href', '/sources')
    expect(screen.getByText('source recommendation', { exact: true })).toBeVisible()
  })

  it('keeps ordinary capture metadata from changing the activity destination', async () => {
    vi.mocked(activityApi.list).mockResolvedValue([activityRecord({
      aggregate_key: null,
      metadata_json: { briefing_date: '2026-07-08', source_connection_id: 'legacy-connection' },
    })])
    renderPage()
    expect(await screen.findByRole('link', { name: 'Captured note' })).toHaveAttribute('href', '/activity/activity-1')
    expect(screen.getByRole('link', { name: 'Generate proposals' })).toHaveAttribute('href', '/activity/activity-1')
    expect(screen.queryByText('briefing', { exact: true })).not.toBeInTheDocument()
  })

  it('empties the queue and reports the failure when a filter change cannot load', async () => {
    vi.mocked(activityApi.list)
      .mockResolvedValueOnce([activityRecord()])
      .mockRejectedValueOnce(new Error('500 Internal Server Error'))

    renderPage()
    expect(await screen.findByText('Captured note')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'archived' }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('500 Internal Server Error'))
    expect(screen.queryByText('Captured note')).not.toBeInTheDocument()
  })

  it('keeps ordinary activity rows on the Activity detail flow', async () => {
    vi.mocked(activityApi.list).mockResolvedValue([
      activityRecord(),
    ])

    renderPage()

    expect(await screen.findByRole('link', { name: 'Captured note' }))
      .toHaveAttribute('href', '/activity/activity-1')
    expect(screen.getByRole('link', { name: 'Generate proposals' }))
      .toHaveAttribute('href', '/activity/activity-1')
  })

  it('routes a briefing change notice to its briefing surface, which re-authorizes on open', async () => {
    vi.mocked(activityApi.list).mockResolvedValue([
      activityRecord({ id: 'briefing-project', aggregate_key: 'operational_alert:briefing-project', source_type: 'system_event', title: 'A Project briefing has new changes', content: 'Open the briefing to see what changed.', visibility: 'private',
        metadata_json: { pointer_type: 'briefing_changes', scope_type: 'project', project_id: 'project-1', briefing_id: 'b1', version: 2 } }),
      activityRecord({ id: 'briefing-personal', aggregate_key: 'operational_alert:briefing-personal', source_type: 'system_event', title: 'Your briefing has new changes', content: 'Open the briefing to see what changed.', visibility: 'private',
        metadata_json: { pointer_type: 'briefing_changes', scope_type: 'personal', project_id: null, briefing_id: 'b2', version: 3 } }),
    ])

    renderPage()

    expect(await screen.findByRole('link', { name: 'A Project briefing has new changes' })).toHaveAttribute('href', '/projects/project-1/sources?tab=digest')
    expect(screen.getByRole('link', { name: 'Your briefing has new changes' })).toHaveAttribute('href', '/library/reading')
  })

  it('opens personal and Project Following updates without changing article reading state', async () => {
    vi.mocked(activityApi.list).mockResolvedValue([
      activityRecord({ id: 'following-personal', aggregate_key: 'operational_alert:following-personal', title: 'Personal update', metadata_json: { pointer_type: 'following_updates', goal_id: 'goal-1', project_id: null } }),
      activityRecord({ id: 'following-project', aggregate_key: 'operational_alert:following-project', title: 'Project update', metadata_json: { pointer_type: 'following_updates', goal_id: 'goal-2', project_id: 'project-1' } }),
    ])
    renderPage()
    expect(await screen.findByRole('link', { name: 'Personal update' })).toHaveAttribute('href', '/library/reading/goals/goal-1')
    expect(screen.getByRole('link', { name: 'Project update' })).toHaveAttribute('href', '/projects/project-1/sources/goals/goal-2')
    expect(screen.getAllByRole('link', { name: 'Open reading' })).toHaveLength(2)
  })

  it('labels the Gmail monitor shortcut for the connector it opens', async () => {
    vi.mocked(activityApi.list).mockResolvedValue([
      activityRecord({
        source_type: 'operational_alert',
        title: 'New mail matched your Gmail monitor',
        content: 'Open the Gmail connector to review the matches.',
        aggregate_key: 'operational_alert:gmail_monitor:monitor-1',
        visibility: 'private',
        metadata_json: { pointer_type: 'gmail_monitor_matches', alert_kind: 'gmail_monitor_matches', monitor_id: 'monitor-1', connection_id: 'mailbox-1', new_matches: 1 },
      }),
    ])

    renderPage()

    const path = '/connectors?gmailSpace=space-1#gmail'
    expect(await screen.findByRole('link', { name: 'New mail matched your Gmail monitor' })).toHaveAttribute('href', path)
    expect(screen.getByRole('link', { name: 'Open Gmail connector' })).toHaveAttribute('href', path)
    expect(screen.queryByRole('link', { name: 'Open reading' })).not.toBeInTheDocument()
  })

  it('shows a Gmail monitoring notice in the reader’s language, as a problem or a recovery', async () => {
    const notice = (id: string, problem: string, state: string, extra = {}) => activityRecord({
      id, source_type: 'operational_alert', title: 'server title', content: 'server text', aggregate_key: `operational_alert:gmail_monitoring:${id}`, visibility: 'private',
      metadata_json: { pointer_type: 'gmail_monitoring_health', alert_kind: 'gmail_monitoring_health', connection_id: 'mailbox-1', problem, state, ...extra },
    })
    vi.mocked(activityApi.list).mockResolvedValue([
      notice('a', 'gmail_monitoring_delayed', 'problem'), notice('b', 'gmail_reauth_required', 'recovered', { new_card_needed: true }), notice('c', 'gmail_from_a_newer_server', 'problem'),
    ])
    renderPage()
    expect(await screen.findByRole('link', { name: 'Gmail monitoring is not working normally' })).toHaveAttribute('href', '/connectors?gmailSpace=space-1#gmail')
    expect(screen.getByText(/New-mail monitors continue by themselves\. Automatic application updates .* need a new confirmation card/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'server title' })).toBeInTheDocument()
  })

  it('tells a Chinese reader which application updates stopped and why, and leads to them rather than to the mailbox', async () => {
    await i18n.changeLanguage('zh-CN')
    try {
      const notice = (id: string, problem: string, state: string, extra = {}) => activityRecord({
        id, source_type: 'operational_alert', title: 'server title', content: 'server text', aggregate_key: `operational_alert:gmail_monitoring:${id}`, visibility: 'private',
        metadata_json: { pointer_type: 'gmail_monitoring_health', alert_kind: 'gmail_monitoring_health', connection_id: 'mailbox-1', problem, state, ...extra },
      })
      vi.mocked(activityApi.list).mockResolvedValue([
        notice('a', 'gmail_application_updates_paused', 'problem', { digest_id: 'd1', error_code: 'gmail_digest_run_failed' }),
        notice('b', 'gmail_application_updates_delayed', 'problem', { digest_id: 'd2' }),
        notice('c', 'gmail_push_unconfirmed', 'problem', { error_code: 'gmail_watch_failed' }),
        notice('d', 'gmail_application_updates_paused', 'recovered', { digest_id: 'd3' }),
      ])
      renderPage()
      const rules = '/connectors?gmailSpace=space-1#gmail-application-rules'
      expect(await screen.findByRole('link', { name: '申请自动更新已暂停' })).toHaveAttribute('href', rules)
      expect(screen.getByText('新邮件没有自动处理，与邮箱检查无关。原因：连续几轮处理都没有完成。下一步：查看规则并确认新卡片。')).toBeInTheDocument()
      expect(screen.getByRole('link', { name: '申请自动更新停滞' })).toHaveAttribute('href', rules)
      expect(screen.getByRole('link', { name: '申请自动更新已重新开启' })).toHaveAttribute('href', rules)
      expect(screen.getAllByRole('link', { name: '查看申请自动更新' })).toHaveLength(3)
      // The mailbox's own trouble stays apart, promises no interval and names no code.
      expect(screen.getByRole('link', { name: 'Gmail 推送通知没有送达' })).toHaveAttribute('href', '/connectors?gmailSpace=space-1#gmail')
      expect(screen.getByRole('link', { name: '打开 Gmail 连接器' })).toBeInTheDocument()
      expect(document.body).not.toHaveTextContent(/每隔几分钟|gmail_watch_failed|gmail_digest_run_failed|server text/)
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it('opens an Information Center alert at the person\'s own Alerts, naming no result', async () => {
    vi.mocked(activityApi.list).mockResolvedValue([
      activityRecord({ source_type: 'operational_alert', title: 'New information alert', aggregate_key: 'operational_alert:information-alert:d1', target_path: null, metadata_json: { pointer_type: 'information_alert', delivery_id: 'd1', priority: 'normal' } }),
    ])
    renderPage()
    expect(await screen.findByRole('link', { name: 'Open reading' })).toHaveAttribute('href', '/information?alerts=open')
  })

  it('pairs a server-supplied alert destination with its own action label', async () => {
    vi.mocked(activityApi.list).mockResolvedValue([
      activityRecord({
        source_type: 'operational_alert',
        title: 'Alert with a server destination',
        aggregate_key: 'operational_alert:server-destination',
        target_path: '/projects/project-1',
        metadata_json: { pointer_type: 'following_updates', goal_id: 'goal-1' },
      }),
    ])
    renderPage()
    expect(await screen.findByRole('link', { name: 'Alert with a server destination' })).toHaveAttribute('href', '/projects/project-1')
    expect(screen.getByRole('link', { name: 'Open destination' })).toHaveAttribute('href', '/projects/project-1')
    expect(screen.queryByRole('link', { name: 'Open reading' })).not.toBeInTheDocument()
  })

  it('offers to open a record that has already generated proposals', async () => {
    vi.mocked(activityApi.list).mockResolvedValue([activityRecord({ status: 'proposals_generated' })])
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'proposals generated' }))
    expect(await screen.findByRole('link', { name: 'Open record' })).toHaveAttribute('href', '/activity/activity-1')
    expect(screen.queryByRole('link', { name: 'Generate proposals' })).not.toBeInTheDocument()
  })

  it('opens a PhD alert record when the server supplies no authorized destination', async () => {
    vi.mocked(activityApi.list).mockResolvedValue([activityRecord({
      id: 'phd-alert', source_type: 'operational_alert', target_path: null,
      aggregate_key: 'operational_alert:phd:opportunity-1',
      metadata_json: { pointer_type: 'operational_alert', alert_kind: 'phd_opportunity_update' },
    })])
    renderPage()
    expect(await screen.findByRole('link', { name: 'Open alert' })).toHaveAttribute('href', '/activity/phd-alert')
    expect(screen.queryByRole('link', { name: 'Open destination' })).not.toBeInTheDocument()
  })

  it('routes a Project-free Agent persona pointer to the Memory review surface', async () => {
    vi.mocked(activityApi.list).mockResolvedValue([
      activityRecord({
        id: 'persona-pointer-1',
        aggregate_key: 'agent_persona:run-1',
        source_type: 'system_event',
        title: 'Agent persona revised',
        content: 'Review the Agent persona change in Memory. You can revert it there.',
        visibility: 'private',
        agent_id: 'agent-1',
        source_run_id: 'run-1',
        metadata_json: {
          pointer_type: 'agent_persona_revision',
          memory_id: 'memory-1',
          agent_id: 'agent-1',
          revision: true,
        },
      }),
    ])

    renderPage()

    expect(await screen.findByRole('link', { name: 'Review Persona' }))
      .toHaveAttribute('href', '/memory/memory-1')
    expect(screen.getByText('Agent persona')).toBeInTheDocument()
    expect(screen.getByText('revised')).toBeInTheDocument()
  })
})

/**
 * Capture inside a Project writes raw material to the Space's one review queue
 * — there is no second queue in the Project. That is only legible if the row
 * says which Project it belongs to; without it, the capture reads as having
 * gone somewhere the user did not choose.
 */
describe('ActivityInboxPage project ownership', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    scope.activeSpaceId = 'space-1'
    vi.mocked(projectsApi.list).mockResolvedValue({
      items: [project()], total: 1, limit: 200, offset: 0,
    })
  })

  it('names the owning Project on a record captured inside one', async () => {
    vi.mocked(activityApi.list).mockResolvedValue([
      activityRecord({ id: 'raw-1', project_id: 'project-1' }),
    ])

    renderPage()

    expect(await screen.findByText('Marginalia')).toBeInTheDocument()
  })

  it('narrows the queue to that Project when the tag is clicked', async () => {
    vi.mocked(activityApi.list).mockResolvedValue([
      activityRecord({ id: 'raw-1', project_id: 'project-1' }),
    ])

    renderPage()
    fireEvent.click(await screen.findByLabelText('Filter by project Marginalia'))

    await waitFor(() => expect(activityApi.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ project_id: 'project-1' }),
      expect.objectContaining({ spaceId: 'space-1' }),
    ))
  })

  it('leaves a record with no Project untagged', async () => {
    vi.mocked(activityApi.list).mockResolvedValue([activityRecord({ id: 'raw-2' })])

    renderPage()

    expect(await screen.findByText('Captured note')).toBeInTheDocument()
    expect(screen.queryByText('Marginalia')).toBeNull()
  })

  it('shows the next page beyond the first 50 and keeps older records reachable', async () => {
    vi.mocked(activityApi.list).mockImplementation(async options => (options?.offset ? [51] : Array.from({ length: 51 }, (_, index) => index + 1))
      .map(index => activityRecord({ id: `row-${index}`, title: `Capture ${index}` })))
    renderPage()
    expect(await screen.findByText('Capture 50')).toBeVisible()
    expect(screen.queryByText('Capture 51')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(await screen.findByText('Capture 51')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))
    expect(await screen.findByText('Capture 50')).toBeVisible()
  })

  it('reads in Chinese: labels, briefing counts for 0, 1 and many, runs and the capture time', async () => {
    await i18n.changeLanguage('zh-CN')
    try {
      vi.mocked(activityApi.list).mockResolvedValue([
        activityRecord({
          id: 'briefing-zh',
          source_type: 'source',
          title: '每日简报',
          aggregate_key: 'source:briefing:channel-1:2026-07-08',
          metadata_json: {
            briefing_date: '2026-07-08',
            source_channel_id: 'channel-1',
            decision_counts: { relevant: 1, maybe: 3, not_relevant: 0 },
            run_count: 2,
          },
        }),
      ])
      renderPage()

      expect(await screen.findByRole('heading', { name: '活动收件箱' })).toBeInTheDocument()
      expect(screen.getByRole('link', { name: '打开摘要' })).toBeInTheDocument()
      expect(screen.getByText('1 条相关')).toBeInTheDocument()
      expect(screen.getByText('3 条可能相关')).toBeInTheDocument()
      expect(screen.getByText('0 条不相关')).toBeInTheDocument()
      expect(screen.getByText('2 次更新')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '待处理' })).toBeInTheDocument()
      expect(screen.getByText(formatDateTime('2026-07-08T10:00:00.000Z'))).toHaveTextContent('2026')
    } finally {
      await i18n.changeLanguage('en')
    }
  })
})

describe('Activity detail reads', () => {
  it.each([
    [briefingActivity, 'Open Digest', '/library/digests/channel-1/2026-07-08'],
    [recommendationActivity, 'Review Source', '/sources'],
  ] as const)('opens the current destination from a direct pointer detail', async (record, label, href) => {
    vi.mocked(activityApi.get).mockResolvedValueOnce(record)
    render(<MemoryRouter initialEntries={[`/activity/${record.id}`]}>
      <Routes><Route path="/activity/:activityId" element={<ActivityDetailPage />} /></Routes>
    </MemoryRouter>)
    expect(await screen.findByRole('link', { name: label })).toHaveAttribute('href', href)
    expect(screen.queryByRole('button', { name: 'Generate proposals' })).not.toBeInTheDocument()
  })

  it('opens the owning surface for a pointer and omits consolidation', async () => {
    vi.mocked(activityApi.get).mockResolvedValueOnce(activityRecord({
      source_type: 'operational_alert',
      title: 'New mail matched your Gmail monitor',
      aggregate_key: 'operational_alert:gmail_monitor:monitor-1',
      metadata_json: { pointer_type: 'gmail_monitor_matches', monitor_id: 'monitor-1' },
    }))
    render(<MemoryRouter initialEntries={['/activity/activity-1']}>
      <Routes><Route path="/activity/:activityId" element={<ActivityDetailPage />} /></Routes>
    </MemoryRouter>)
    expect(await screen.findByRole('link', { name: 'Open Gmail connector' }))
      .toHaveAttribute('href', '/connectors?gmailSpace=space-1#gmail')
    expect(screen.queryByRole('button', { name: 'Generate proposals' })).not.toBeInTheDocument()
    expect(screen.queryByText(/monitor-1/)).not.toBeInTheDocument()
  })

  it.each(['initial', 'after consolidate', 'new session'])('discards a late %s read', async timing => {
    vi.clearAllMocks()
    const late = deferred<ActivityInboxRecord>()
    const first = activityRecord({ title: 'First activity' })
    if (timing === 'after consolidate') {
      vi.mocked(activityApi.get).mockResolvedValueOnce(first)
      vi.mocked(activityApi.consolidate).mockResolvedValueOnce([{
        id: 'proposal-a', proposed_title: 'First generated proposal', proposal_type: 'memory_create',
      } as Awaited<ReturnType<typeof activityApi.consolidate>>[number]])
    }
    vi.mocked(activityApi.get).mockReturnValueOnce(late.promise).mockResolvedValue(activityRecord({
      id: timing === 'new session' ? first.id : 'activity-b', title: 'Current activity',
    }))
    render(<MemoryRouter initialEntries={['/activity/activity-1']}>
      <Link to="/activity/activity-b">Open B</Link>
      <Routes><Route path="/activity/:activityId" element={<ActivityDetailPage />} /></Routes>
    </MemoryRouter>)
    if (timing === 'after consolidate') {
      fireEvent.click(await screen.findByRole('button', { name: 'Generate proposals' }))
      await waitFor(() => expect(activityApi.get).toHaveBeenCalledTimes(2))
    }
    if (timing === 'new session') act(() => clearTabResidue())
    else fireEvent.click(screen.getByRole('link', { name: 'Open B' }))
    expect(await screen.findByRole('heading', { name: 'Current activity' })).toBeInTheDocument()
    await act(async () => late.resolve(first))
    expect(screen.getByRole('heading', { name: 'Current activity' })).toBeInTheDocument()
    expect(screen.queryByText('First generated proposal')).toBeNull()
  })
})
