import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InformationAlertOverview, InformationFollow } from '@rainver/protocol'
import { ApiRequestError } from '../../../api/transport'
import { informationCenterApi } from '../../../api/informationCenter'
import i18n from '../../../i18n'
import { AlertsDialog } from '../AlertsDialog'

vi.mock('../../../api/informationCenter', () => ({
  informationCenterApi: { alerts: vi.fn(), createAlertRule: vi.fn(), updateAlertRule: vi.fn(), cancelAlertRule: vi.fn(), setAlertSettings: vi.fn() },
}))

const settings: InformationAlertOverview['settings'] = {
  proactive: true, quiet_hours: { enabled: false, start: '22:00', end: '07:00', time_zone: 'UTC' }, urgent_during_quiet: true,
  channels: { in_app: true, wechat: false, wechat_connected: false, email_available: false },
}
const rule = { id: 'r1', kind: 'keyword' as const, status: 'active' as const, urgent: false, goal_id: 'g1', source_connection_id: null, space_id: 's1', keyword: 'deadline', target_name: 'Agent memory', available: true, created_at: '2026-12-18T08:00:00Z', updated_at: '2026-12-18T08:00:00Z' }
const overview: InformationAlertOverview = {
  settings, rules: [rule],
  alerts: [{ id: 'a1', basis: 'rule', rule_id: 'r1', reason: 'keyword', priority: 'normal', status: 'sent', key: 'url:https://paper.test/a', title: 'Grant deadline', space_id: 's1', goal_id: 'g1', created_at: '2026-12-18T08:00:00Z', due_at: null, sent_at: '2026-12-18T08:01:00Z' }],
  hidden_alerts: 2,
}
const follow = {
  goal_id: 'g1', title: 'Agent memory', summary: null, space: { id: 's1', name: 'Lab' }, project: null, merged: false,
  // c2 is a Source the server does not name to this person (another member's private Source of a shared topic).
  sources: [{ source_connection_id: 'c1', name: 'arXiv', shareable: true, health: 'ok', error: null },
    { source_connection_id: 'c2', name: null, shareable: false, health: 'needs_permission', error: 'source_unavailable' }],
} as unknown as InformationFollow

describe('Alerts dialog', () => {
  beforeEach(() => {
    vi.mocked(informationCenterApi.alerts).mockReset().mockResolvedValue(overview)
    vi.mocked(informationCenterApi.createAlertRule).mockResolvedValue({ rule } as never)
    vi.mocked(informationCenterApi.updateAlertRule).mockResolvedValue({ rule } as never)
    vi.mocked(informationCenterApi.cancelAlertRule).mockResolvedValue({ rule_id: 'r1', cancelled: true } as never)
    vi.mocked(informationCenterApi.setAlertSettings).mockResolvedValue({ settings } as never)
  })

  it('shows rules, recent alerts and settings; pauses, removes after confirmation, and opens an alert', async () => {
    const user = userEvent.setup({ delay: null })
    const onOpenItem = vi.fn()
    render(<AlertsDialog open onOpenChange={() => undefined} follows={[follow]} onOpenItem={onOpenItem} />)
    expect(await screen.findByText('Results mentioning a keyword: “deadline” in Agent memory')).toBeInTheDocument()
    expect(screen.getByText('Grant deadline')).toBeInTheDocument()
    expect(screen.getByText(/2 earlier alerts/)).toBeInTheDocument()
    expect(screen.getByText('Email alerts are not available on this server.')).toBeInTheDocument()
    // WeChat cannot be turned on before it is connected.
    expect(screen.getByRole('checkbox', { name: /WeChat reminder/ })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Pause' }))
    await waitFor(() => expect(informationCenterApi.updateAlertRule).toHaveBeenCalledWith('r1', { status: 'paused' }))
    await user.click(screen.getByRole('checkbox', { name: /looks urgent/ }))
    await waitFor(() => expect(informationCenterApi.setAlertSettings).toHaveBeenCalledWith({ proactive: false }))
    await user.click(screen.getByRole('button', { name: 'Remove' }))
    expect(informationCenterApi.cancelAlertRule).not.toHaveBeenCalled()
    await user.click(screen.getAllByRole('button', { name: 'Remove' }).at(-1)!)
    await waitFor(() => expect(informationCenterApi.cancelAlertRule).toHaveBeenCalledWith('r1'))
    await user.click(screen.getByRole('button', { name: 'Open' }))
    expect(onOpenItem).toHaveBeenCalledWith('url:https://paper.test/a')
  })

  it('adds a Source condition from the person\'s follows and saves quiet hours', async () => {
    const user = userEvent.setup({ delay: null })
    render(<AlertsDialog open onOpenChange={() => undefined} follows={[follow]} onOpenItem={() => undefined} />)
    await screen.findByText('Grant deadline')
    await user.click(screen.getByRole('button', { name: 'Condition' }))
    await user.click(screen.getByRole('option', { name: 'New results from a Source' }))
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Source' }))
    // Only named Sources are offered: no unnamed placeholder for one the person does not read.
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Choose a Source', 'arXiv'])
    await user.click(screen.getByRole('option', { name: 'arXiv' }))
    await user.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(informationCenterApi.createAlertRule).toHaveBeenCalledWith({ kind: 'source', space_id: 's1', source_connection_id: 'c1', urgent: false }))
    await user.click(screen.getByRole('checkbox', { name: 'Quiet hours' }))
    await user.click(screen.getByRole('button', { name: 'Save quiet hours' }))
    await waitFor(() => expect(informationCenterApi.setAlertSettings).toHaveBeenCalledWith({ quiet_hours: { enabled: true, start: '22:00', end: '07:00', time_zone: 'UTC' } }))
  })

  it('edits an existing keyword rule in place: saves only a changed keyword of two or more characters, or cancels', async () => {
    const user = userEvent.setup({ delay: null })
    render(<AlertsDialog open onOpenChange={() => undefined} follows={[follow]} onOpenItem={() => undefined} />)
    await screen.findByText('Grant deadline')
    await user.click(screen.getByRole('button', { name: 'Edit keyword' }))
    const input = screen.getByRole('textbox', { name: 'Keyword for this condition' })
    expect(input).toHaveValue('deadline')
    expect(screen.getByText(/checked again against the new keyword/)).toBeInTheDocument()
    // Unchanged or too short: nothing to save.
    expect(screen.getByRole('button', { name: 'Save keyword' })).toBeDisabled()
    await user.clear(input)
    await user.type(input, 'x')
    expect(screen.getByRole('button', { name: 'Save keyword' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('textbox', { name: 'Keyword for this condition' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Edit keyword' }))
    await user.clear(screen.getByRole('textbox', { name: 'Keyword for this condition' }))
    await user.type(screen.getByRole('textbox', { name: 'Keyword for this condition' }), '  benchmark ')
    await user.click(screen.getByRole('button', { name: 'Save keyword' }))
    await waitFor(() => expect(informationCenterApi.updateAlertRule).toHaveBeenCalledWith('r1', { keyword: 'benchmark' }))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Keyword for this condition' })).not.toBeInTheDocument())
    // Only a keyword rule offers it.
    expect(screen.getAllByRole('button', { name: 'Edit keyword' })).toHaveLength(1)
  })

  it('says why an edited keyword clashes with another condition in the same scope and keeps it for another edit', async () => {
    const duplicate = new ApiRequestError('Another alert rule already has this keyword in this scope', 409, 'information_alert_rule_duplicate')
    vi.mocked(informationCenterApi.updateAlertRule).mockRejectedValueOnce(duplicate)
    const user = userEvent.setup({ delay: null })
    render(<AlertsDialog open onOpenChange={() => undefined} follows={[follow]} onOpenItem={() => undefined} />)
    await screen.findByText('Grant deadline')
    await user.click(screen.getByRole('button', { name: 'Edit keyword' }))
    const input = screen.getByRole('textbox', { name: 'Keyword for this condition' })
    await user.clear(input)
    await user.type(input, 'Tender')
    await user.click(screen.getByRole('button', { name: 'Save keyword' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('already have an alert condition with this keyword in the same scope')
    // Not the generic failure, and the dialog and the typed keyword stay.
    expect(screen.queryByText('Your change could not be saved. Try again.')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Keyword for this condition' })).toHaveValue('Tender')
    expect(screen.getByRole('textbox', { name: 'Keyword for this condition' })).toHaveAttribute('aria-invalid', 'true')
    // Editing again clears the notice, and a different keyword saves.
    await user.type(screen.getByRole('textbox', { name: 'Keyword for this condition' }), 's')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save keyword' }))
    await waitFor(() => expect(informationCenterApi.updateAlertRule).toHaveBeenLastCalledWith('r1', { keyword: 'Tenders' }))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Keyword for this condition' })).not.toBeInTheDocument())
  })

  describe('in Chinese', () => {
    afterEach(async () => { await i18n.changeLanguage('en') })
    it('edits a keyword rule with Chinese labels and keeps the dialog open after a failed save', async () => {
      await i18n.changeLanguage('zh-CN')
      vi.mocked(informationCenterApi.updateAlertRule).mockRejectedValueOnce(new ApiRequestError('busy', 500))
      const user = userEvent.setup({ delay: null })
      render(<AlertsDialog open onOpenChange={() => undefined} follows={[follow]} onOpenItem={() => undefined} />)
      await screen.findByText('Grant deadline')
      await user.click(screen.getByRole('button', { name: '修改关键词' }))
      expect(screen.getByText(/按新关键词重新核对/)).toBeInTheDocument()
      const input = screen.getByRole('textbox', { name: '这个条件的关键词' })
      await user.clear(input)
      await user.type(input, '截止日期')
      await user.click(screen.getByRole('button', { name: '保存关键词' }))
      await waitFor(() => expect(informationCenterApi.updateAlertRule).toHaveBeenCalledWith('r1', { keyword: '截止日期' }))
      // A failed save keeps what was typed for another try.
      expect(await screen.findByRole('textbox', { name: '这个条件的关键词' })).toHaveValue('截止日期')
      await user.click(screen.getByRole('button', { name: '取消' }))
      expect(screen.queryByRole('textbox', { name: '这个条件的关键词' })).not.toBeInTheDocument()
    })
    it('explains a same-scope keyword clash in Chinese', async () => {
      await i18n.changeLanguage('zh-CN')
      vi.mocked(informationCenterApi.updateAlertRule).mockRejectedValueOnce(new ApiRequestError('dup', 409, 'information_alert_rule_duplicate'))
      const user = userEvent.setup({ delay: null })
      render(<AlertsDialog open onOpenChange={() => undefined} follows={[follow]} onOpenItem={() => undefined} />)
      await screen.findByText('Grant deadline')
      await user.click(screen.getByRole('button', { name: '修改关键词' }))
      await user.clear(screen.getByRole('textbox', { name: '这个条件的关键词' }))
      await user.type(screen.getByRole('textbox', { name: '这个条件的关键词' }), '招标')
      await user.click(screen.getByRole('button', { name: '保存关键词' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('同一范围（全部主题或这个主题）里已有使用这个关键词的提醒条件')
      expect(screen.getByRole('textbox', { name: '这个条件的关键词' })).toHaveValue('招标')
    })
  })

  it('drops everything shown when the read is refused', async () => {
    vi.mocked(informationCenterApi.alerts).mockResolvedValueOnce(overview).mockRejectedValue(new ApiRequestError('refused', 403))
    const user = userEvent.setup({ delay: null })
    render(<AlertsDialog open onOpenChange={() => undefined} follows={[follow]} onOpenItem={() => undefined} />)
    await screen.findByText('Grant deadline')
    await user.click(screen.getByRole('button', { name: 'Pause' }))
    await waitFor(() => expect(screen.queryByText('Grant deadline')).not.toBeInTheDocument())
    expect(screen.getByRole('alert')).toHaveTextContent(/no longer|refused|access/i)
  })
})
