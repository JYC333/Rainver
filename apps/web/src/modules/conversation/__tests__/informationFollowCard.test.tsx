import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InformationFollowCard } from '@rainver/protocol'
const api = vi.hoisted(() => ({ get: vi.fn(), accept: vi.fn(), reject: vi.fn() }))
vi.mock('../../../api/client', () => ({ proposalsApi: api }))
vi.mock('../../../core/spaceNav', async () => ({ SpaceLink: (await import('react-router-dom')).Link }))
import i18n from '../../../i18n'
import { ApiRequestError } from '../../../api/transport'
import { ActionPreviewCards } from '../ActionPreviewCard'
import { ConversationScope } from '../ConversationScope'
import type { ChatActionPreview } from '../../../types/api'

/**
 * The personal Assistant's follow card: its owner reads, in their language, what accepting does, which of their Agents
 * runs it, how often, at what budget and who sees it, before deciding; a frequency the card does not apply is said.
 */
const preview: ChatActionPreview = {
  action_id: 'information.follow.propose', proposal_id: 'f-1', proposal_type: 'information_follow', status: 'proposed',
  title: 'Follow a topic', summary: 'English fallback summary', decidable_by_user_id: 'owner', risk_level: 'medium', scope: null,
}
const executor = { agent_id: 'a1', agent_name: 'Research helper', runtime_profile_id: 'p1', profile_name: 'Default', model_name: 'model-x', search_path: 'agent' as const }
const card = (patch: Partial<InformationFollowCard> = {}): InformationFollowCard => ({
  mode: 'create', request: 'Robotics research releases', goal_id: null, goal_status: null, interval_seconds: 7200,
  requests_per_run: 8, items_per_source: 20, similar_elsewhere: 0, executor, topic_title: null, current_interval_seconds: null,
  requested_interval_seconds: null, ...patch,
})
const show = (onDecision = vi.fn(async () => {})) => render(<MemoryRouter><ConversationScope spaceId="space-1">
  <ActionPreviewCards previews={[preview]} viewerUserId="owner" onDecision={onDecision} />
</ConversationScope></MemoryRouter>)

beforeEach(() => vi.resetAllMocks())
afterEach(async () => { await act(async () => { await i18n.changeLanguage('en') }) })

describe('the Information follow card', () => {
  it('names the action, topic, Agent, frequency, budget, audience and effect, and keeps a long request whole', async () => {
    const long = `Robotics research releases ${'only from peer-reviewed venues and never preprints '.repeat(30)}`.trim()
    api.get.mockResolvedValue({ id: 'f-1', status: 'pending', expired: false, information_follow: card({ request: long }) })
    show()
    const details = await screen.findByTestId('information-follow-card')
    expect(screen.getByText('Follow a new topic')).toBeInTheDocument()
    expect(screen.queryByText('English fallback summary')).toBeNull()
    for (const text of ['Create a new personal topic, prepare its plan and run its first collection', 'Your Agent Research helper · Default (model-x) · searches itself',
      'Every 2 hours', 'At most 8 searches and 20 items per Source', /Only you\./, /its first collection runs/, 'Nothing happens until you accept.']) {
      expect(within(details).getByText(text)).toBeInTheDocument()
    }
    expect(within(details).getByText(long)).toBeInTheDocument()
  })

  it('says a requested frequency is not applied by a reuse card, and shows the outcome when the topic was already followed', async () => {
    api.get.mockResolvedValue({ id: 'f-1', status: 'pending', expired: false, information_follow: card({
      mode: 'reuse', goal_id: 'g1', goal_status: 'paused', topic_title: 'Robotics', current_interval_seconds: 7200, requested_interval_seconds: 10800 }) })
    api.accept.mockResolvedValue({ result_type: 'information_follow', result: { mode: 'already_following', goal_id: 'g1', frequency_unchanged: true }, proposal: { id: 'f-1', status: 'accepted' } })
    show(vi.fn(async () => {}))
    expect(await screen.findByText('Keep your existing topic')).toBeInTheDocument()
    const details = await screen.findByTestId('information-follow-card')
    expect(within(details).getByText('Stays every 2 hours')).toBeInTheDocument()
    expect(within(details).getByText(/You asked for checks every 3 hours; this card does not change the frequency/)).toBeInTheDocument()
    expect(within(details).getByText('Robotics')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }))
    expect(within(details).getByText(/It is paused and stays paused: accepting does not resume it\. Resume it on the topic page/)).toBeInTheDocument()
    expect(await screen.findByText(/You already follow this topic; nothing new was scheduled\. Its frequency did not change/)).toBeInTheDocument()
    expect(screen.queryByText('Nothing happens until you accept.')).toBeNull()
  })

  it('keeps a paused topic that is not followed without promising a frequency or budget, and says how to resume it', async () => {
    api.get.mockResolvedValue({ id: 'f-1', status: 'pending', expired: false, information_follow: card({
      mode: 'reuse', goal_id: 'g1', goal_status: 'paused', topic_title: 'Robotics', interval_seconds: 14400, requested_interval_seconds: 14400 }) })
    api.accept.mockResolvedValue({ result_type: 'information_follow', result: { mode: 'reused', goal_id: 'g1', paused: true, activated_version_id: null }, proposal: { id: 'f-1', status: 'accepted' } })
    show()
    const details = await screen.findByTestId('information-follow-card')
    expect(screen.getByText('Keep your existing topic')).toBeInTheDocument()
    expect(within(details).getByText('Keep your matching paused topic as it is instead of adding a second one')).toBeInTheDocument()
    expect(within(details).getByText('Stays as it is')).toBeInTheDocument()
    expect(within(details).queryByText('Every 4 hours')).toBeNull()
    expect(within(details).queryByText('Budget per check')).toBeNull()
    expect(within(details).getByText(/no frequency or budget is set: the topic stays paused\. To have it run, resume it on the topic page/)).toBeInTheDocument()
    expect(within(details).getByText(/You asked for checks every 4 hours; this card does not change the frequency/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }))
    expect(await screen.findByText(/Your existing topic stays paused: nothing was followed or scheduled and no frequency or budget was set/)).toBeInTheDocument()
  })

  it('says a followed topic stays paused after accepting, and that a changed card started nothing', async () => {
    api.get.mockResolvedValue({ id: 'f-1', status: 'pending', expired: false, information_follow: card({
      mode: 'reuse', goal_id: 'g1', goal_status: 'paused', topic_title: 'Robotics', current_interval_seconds: 7200 }) })
    api.accept.mockResolvedValue({ result_type: 'information_follow', result: { mode: 'already_following', goal_id: 'g1', paused: true, frequency_unchanged: false }, proposal: { id: 'f-1', status: 'accepted' } })
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }))
    expect(await screen.findByText(/You already follow this topic; it stays paused and nothing new was scheduled\. Resume it on the topic page/)).toBeInTheDocument()
  })

  it('explains an outdated keep-only card started no schedule', async () => {
    api.get.mockResolvedValue({ id: 'f-1', status: 'pending', expired: false, information_follow: card({ mode: 'reuse', goal_id: 'g1', goal_status: 'paused' }) })
    api.accept.mockRejectedValue(new ApiRequestError('refused', 409, 'information_follow_card_outdated'))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }))
    expect(await screen.findByText(/its state or its Agent changed\)\. Nothing was changed and no schedule was started/)).toBeInTheDocument()
  })

  it('explains a refused acceptance without naming another Agent', async () => {
    api.get.mockResolvedValue({ id: 'f-1', status: 'pending', expired: false, information_follow: card() })
    api.accept.mockRejectedValue(new ApiRequestError('refused', 409, 'information_follow_executor_unavailable'))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }))
    expect(await screen.findByText(/no other Agent was used/)).toBeInTheDocument()
  })

  it('names similar topics here as separate, never as already covering the request, and says what a chosen topic keeps', async () => {
    api.get.mockResolvedValue({ id: 'f-1', status: 'pending', expired: false, information_follow: card({
      request: 'Battery recycling technology', similar_here: [{ goal_id: 'g1', title: 'Battery recycling policy' }] }) })
    const view = show()
    const hint = await screen.findByTestId('information-follow-similar-here')
    expect(hint).toHaveTextContent(/Separate from your similar topic\(s\) here: “Battery recycling policy”\. Accepting adds an independent topic/)
    expect(hint).toHaveTextContent(/not counted as covering this request\. To use one of them and its results instead, decline and ask the Assistant/)
    view.unmount()
    api.get.mockResolvedValue({ id: 'f-1', status: 'pending', expired: false, information_follow: card({
      mode: 'reuse', goal_id: 'g1', goal_status: 'running', topic_title: 'Battery recycling policy', reuse_basis: 'chosen' }) })
    show()
    const details = await screen.findByTestId('information-follow-card')
    expect(within(details).getByText(/You chose this existing topic and its results instead of a separate new topic\. It keeps looking for what it already describes/)).toBeInTheDocument()
    expect(within(details).queryByTestId('information-follow-similar-here')).toBeNull()
  })

  it('says how many similar topics there are, how many it lists and that the unlisted ones are checked too', async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => ({ goal_id: `g${i + 1}`, title: `Battery recycling policy ${i + 1}` }))
    api.get.mockResolvedValue({ id: 'f-1', status: 'pending', expired: false, information_follow: card({
      request: 'Battery recycling technology', similar_here: twenty, similar_here_count: 21 }) })
    let view = show()
    const hint = await screen.findByTestId('information-follow-similar-here')
    expect(hint).toHaveTextContent(/“Battery recycling policy 1”, .*“Battery recycling policy 20”\. Accepting adds/)
    expect(within(hint).getByTestId('information-follow-similar-more')).toHaveTextContent(
      /You have 21 similar topics here: 20 are listed above and 1 more is not listed\. Accepting checks all 21: if any of them changes, listed or not, or a new one appears, this card is refused as out of date/)
    view.unmount()
    await act(async () => { await i18n.changeLanguage('zh-CN') })
    view = show()
    expect(await screen.findByTestId('information-follow-similar-more')).toHaveTextContent(
      /你在此处共有 21 个相似主题：上面列出 20 个，另有 1 个未列出。接受时会核对全部 21 个：其中任何一个（无论是否列出）发生变化或出现新的相似主题，这张卡片都会因过期被拒绝/)
    view.unmount()
    // A card drafted before the count lists what it has and claims no unlisted ones.
    api.get.mockResolvedValue({ id: 'f-1', status: 'pending', expired: false, information_follow: card({ similar_here: twenty }) })
    show()
    expect(await screen.findByTestId('information-follow-similar-here')).toHaveTextContent(/“Battery recycling policy 20”/)
    expect(screen.queryByTestId('information-follow-similar-more')).toBeNull()
  })

  it('explains that a changed runtime configuration refused the card', async () => {
    api.get.mockResolvedValue({ id: 'f-1', status: 'pending', expired: false, information_follow: card() })
    api.accept.mockRejectedValue(new ApiRequestError('refused', 409, 'information_follow_executor_changed'))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }))
    expect(await screen.findByText(/runtime configuration of the Agent this card names changed after it was drafted.*Ask again for a new card/)).toBeInTheDocument()
  })

  it('names similar topics and a changed configuration in Chinese', async () => {
    await act(async () => { await i18n.changeLanguage('zh-CN') })
    api.get.mockResolvedValue({ id: 'f-1', status: 'pending', expired: false, information_follow: card({
      request: '追踪电池回收技术', similar_here: [{ goal_id: 'g1', title: '追踪电池回收政策' }, { goal_id: 'g2', title: '电池回收市场' }] }) })
    api.accept.mockRejectedValue(new ApiRequestError('refused', 409, 'information_follow_executor_changed'))
    show()
    expect(await screen.findByTestId('information-follow-similar-here')).toHaveTextContent(/与你在此处的相似主题分开：“追踪电池回收政策”、“电池回收市场”。接受后会新增一个独立主题/)
    fireEvent.click(screen.getByRole('button', { name: '接受' }))
    expect(await screen.findByText(/运行配置在起草后已变化.*请重新请求一张新卡片/)).toBeInTheDocument()
  })

  it('reads in Chinese', async () => {
    await act(async () => { await i18n.changeLanguage('zh-CN') })
    api.get.mockResolvedValue({ id: 'f-1', status: 'pending', expired: false, information_follow: card() })
    show()
    const details = await screen.findByTestId('information-follow-card')
    expect(screen.getByText('关注新主题')).toBeInTheDocument()
    for (const text of ['执行者', '频率', '每次检查预算', '共享范围', '批准后', '批准之前不会进行任何操作。']) expect(within(details).getByText(text)).toBeInTheDocument()
    expect(within(details).getByText(/仅你自己/)).toBeInTheDocument()
  })

  it('reads a paused topic card and its results accurately in Chinese', async () => {
    await act(async () => { await i18n.changeLanguage('zh-CN') })
    api.get.mockResolvedValue({ id: 'f-1', status: 'pending', expired: false, information_follow: card({ mode: 'reuse', goal_id: 'g1', goal_status: 'paused', topic_title: 'Robotics' }) })
    api.accept.mockResolvedValue({ result_type: 'information_follow', result: { mode: 'reused', goal_id: 'g1', paused: true }, proposal: { id: 'f-1', status: 'accepted' } })
    show()
    const details = await screen.findByTestId('information-follow-card')
    expect(screen.getByText('保留你已有的主题')).toBeInTheDocument()
    expect(within(details).getByText('保持不变')).toBeInTheDocument()
    expect(within(details).queryByText('每次检查预算')).toBeNull()
    expect(within(details).getByText(/不会开始关注或排程，也不设置频率和预算：主题保持暂停/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '接受' }))
    expect(await screen.findByText(/你已有的主题保持暂停：没有开始关注或排程/)).toBeInTheDocument()
  })

  it('says in Chinese that a followed topic stays paused', async () => {
    await act(async () => { await i18n.changeLanguage('zh-CN') })
    api.get.mockResolvedValue({ id: 'f-1', status: 'pending', expired: false, information_follow: card({ mode: 'reuse', goal_id: 'g1', goal_status: 'paused', current_interval_seconds: 7200 }) })
    api.accept.mockResolvedValue({ result_type: 'information_follow', result: { mode: 'already_following', goal_id: 'g1', paused: true, frequency_unchanged: true }, proposal: { id: 'f-1', status: 'accepted' } })
    show()
    const details = await screen.findByTestId('information-follow-card')
    expect(within(details).getByText(/不会有任何变化。它已暂停并保持暂停：批准不会恢复它/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '接受' }))
    expect(await screen.findByText(/^你已在关注这个主题，它保持暂停，没有新增排程。需要运行时，请在主题页面（信息 → 我的关注）恢复，或让助理恢复。频率没有改变：请让助理修改排程。/)).toBeInTheDocument()
  })
})
