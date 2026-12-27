import { render, screen, waitFor } from '@testing-library/react'
import { ApiRequestError } from '../../../api/transport'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { InformationItem, InformationRecommendationPreferences } from '@rainver/protocol'
import { informationCenterApi } from '../../../api/informationCenter'
import { FeedbackButtons, PersonalWhy } from '../RecommendationFeedback'
import { RecommendationPreferencesDialog } from '../RecommendationPreferences'

vi.mock('../../../api/informationCenter', () => ({
  informationCenterApi: {
    recommendationPreferences: vi.fn(), recommendationFeedback: vi.fn(), setRecommendationPreference: vi.fn(), resetRecommendationPreferences: vi.fn(), recommendationShown: vi.fn(),
  },
}))

const evidence = { read: 2, starred: 1, more_like_this: 0, not_interested: 0, ignored: 0 }
const prefs: InformationRecommendationPreferences = {
  scope: null,
  reset_at: null,
  topics: [{ goal_id: 'g1', space_id: 's1', space_name: 'Lab', title: 'Agent memory', project: { id: 'p1', name: 'Rainver' }, setting: 'learned', learned_weight: 2, effective_weight: 2, evidence }],
  sources: [{ source_connection_id: 'c1', space_id: 's1', space_name: 'Lab', name: 'arXiv', setting: 'less', learned_weight: 1, effective_weight: -2, evidence }],
  feedback: [{ key: 'url:https://paper.test/x', title: 'Unwanted survey', signal: 'not_interested', created_at: '2026-12-18T08:00:00Z' }],
  hidden_feedback: 1,
}
const item = (personal: NonNullable<InformationItem['ranking']['personal']>): InformationItem => ({
  key: 'url:https://paper.test/a', title: 'A', url: 'https://paper.test/a', published_at: null, first_collected_at: '2026-12-18T08:00:00Z',
  recommended: true, reason: null, external_model_allowed: true, read_path: null, ranking: { score: 5, factors: ['important'], personal },
  provenance: [{ space_id: 's1', space_name: 'Lab', source_item_id: 'i1', goal_id: 'g1', goal_title: 'Agent memory', project: null, source_connection_id: 'c1', source_name: 'arXiv', selection_status: 'important', delivery_kind: 'baseline', collected_at: '2026-12-18T08:00:00Z', full_access: true, reader_path: null }],
})

describe('Recommendation preferences', () => {
  beforeEach(() => {
    vi.mocked(informationCenterApi.recommendationPreferences).mockResolvedValue(prefs)
    vi.mocked(informationCenterApi.setRecommendationPreference).mockResolvedValue({ target: 'topic', id: 'g1', setting: 'less' })
    vi.mocked(informationCenterApi.recommendationFeedback).mockResolvedValue({ key: 'url:https://paper.test/x', signal: null })
    vi.mocked(informationCenterApi.resetRecommendationPreferences).mockResolvedValue({ reset_at: '2026-12-19T00:00:00Z' })
  })

  it('shows each topic and Source with its evidence and weight, saves a setting and asks Recommended to re-read', async () => {
    const user = userEvent.setup({ delay: null })
    const onChanged = vi.fn()
    render(<RecommendationPreferencesDialog open onOpenChange={() => undefined} onChanged={onChanged} />)
    expect(await screen.findByText('Agent memory')).toBeInTheDocument()
    expect(screen.getByText('Lab / Rainver')).toBeInTheDocument()
    expect(screen.getAllByText(/Read 2 · starred 1/)[0]).toHaveTextContent('Now: +2')
    expect(screen.getAllByText(/Read 2 · starred 1/)[1]).toHaveTextContent('Now: -2')
    expect(screen.getByText('1 marked results you can no longer read are not shown.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Preference for Agent memory' }))
    await user.click(screen.getByRole('option', { name: 'Show less' }))
    await waitFor(() => expect(informationCenterApi.setRecommendationPreference).toHaveBeenCalledWith({ target: 'topic', space_id: 's1', id: 'g1', setting: 'less' }))
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(informationCenterApi.recommendationPreferences).toHaveBeenCalledTimes(2)
    // A marked result can be cleared.
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(informationCenterApi.recommendationFeedback).toHaveBeenCalledWith({ key: 'url:https://paper.test/x', signal: null }))
  })

  it('resets only after confirmation', async () => {
    const user = userEvent.setup({ delay: null })
    render(<RecommendationPreferencesDialog open onOpenChange={() => undefined} onChanged={() => undefined} />)
    await user.click(await screen.findByRole('button', { name: 'Reset preferences' }))
    expect(informationCenterApi.resetRecommendationPreferences).not.toHaveBeenCalled()
    expect(screen.getByText('Reset your recommendation preferences?')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    await waitFor(() => expect(informationCenterApi.resetRecommendationPreferences).toHaveBeenCalledTimes(1))
  })

  it('inside a Project asks for that Project only, says the preferences and a reset are person-wide, and drops them when refused', async () => {
    const user = userEvent.setup({ delay: null })
    const scoped: InformationRecommendationPreferences = { ...prefs, scope: { space_id: 's1', project_id: 'p1' }, sources: [], feedback: [], hidden_feedback: 2 }
    vi.mocked(informationCenterApi.recommendationPreferences).mockResolvedValue(scoped)
    render(<RecommendationPreferencesDialog open onOpenChange={() => undefined} onChanged={() => undefined} scope={{ spaceId: 's1', projectId: 'p1' }} />)
    expect(await screen.findByText('Agent memory')).toBeInTheDocument()
    expect(informationCenterApi.recommendationPreferences).toHaveBeenCalledWith(expect.anything(), { spaceId: 's1', projectId: 'p1' })
    expect(screen.getByText(/Showing only this Project's topics/)).toBeInTheDocument()
    expect(screen.getByText('2 other marked results (elsewhere, or no longer readable) are not shown here.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Reset preferences' }))
    expect(screen.getByText(/resets all your recommendation preferences, not only this Project's/)).toBeInTheDocument()
    await user.keyboard('{Escape}')
    // Losing the Project: a refused save drops everything shown, and the footer button has its own name.
    vi.mocked(informationCenterApi.setRecommendationPreference).mockRejectedValueOnce(new ApiRequestError('gone', 404))
    await user.click(screen.getByRole('button', { name: 'Preference for Agent memory' }))
    await user.click(screen.getByRole('option', { name: 'Show less' }))
    await waitFor(() => expect(screen.queryByText('Agent memory')).not.toBeInTheDocument())
    expect(screen.getByText('You no longer have access', { exact: false })).toBeInTheDocument()
  })

  it('a failed re-read never leaves the earlier preferences on screen', async () => {
    const user = userEvent.setup({ delay: null })
    render(<RecommendationPreferencesDialog open onOpenChange={() => undefined} onChanged={() => undefined} />)
    expect(await screen.findByText('Agent memory')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument()
    vi.mocked(informationCenterApi.recommendationPreferences).mockRejectedValueOnce(new ApiRequestError('down', 503))
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(screen.queryByText('Agent memory')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it('explains a personal adjustment and sends, shows and undoes feedback on one result', async () => {
    const user = userEvent.setup({ delay: null })
    vi.mocked(informationCenterApi.recommendationFeedback).mockImplementation(async input => ({ key: input.key, signal: input.signal }))
    const one = item({ adjustment: 1, feedback: null, reasons: [{ target: 'topic', id: 'g1', name: 'Agent memory', basis: 'learned', weight: 2 }, { target: 'result', id: null, name: null, basis: 'ignored', weight: -1 }] })
    render(<><PersonalWhy item={one} /><FeedbackButtons item={one} /></>)
    expect(screen.getByText('For you: you often read Agent memory · shown on several days without being opened')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Not interested' }))
    await waitFor(() => expect(informationCenterApi.recommendationFeedback).toHaveBeenCalledWith({ key: one.key, signal: 'not_interested' }))
    expect(await screen.findByText('Shown lower from now on.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Not interested' })).toHaveAttribute('aria-pressed', 'true')
    await user.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(informationCenterApi.recommendationFeedback).toHaveBeenLastCalledWith({ key: one.key, signal: null }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Not interested' })).toHaveAttribute('aria-pressed', 'false'))
  })
})
