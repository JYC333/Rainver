import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from '../i18n'
import type { SpaceAssistantSettingsOut } from '../types/api'

const mocks = vi.hoisted(() => ({ getAssistantSettings: vi.fn(), updateAssistantSettings: vi.fn() }))
vi.mock('../api/client', () => ({ agentsApi: mocks }))
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import AssistantSettingsPanel from '../modules/agents/AssistantSettingsPanel'
import { AgentDetailWritesContext, useAgentDetailWrites } from '../modules/agents/agentDetailWrites'

/** The detail page's part: it owns the lane; the panel mounts only while its tab is open. */
function DetailHarness({ open, onDenied, showConfirmed }: { open: boolean; onDenied?: (error: unknown) => void; showConfirmed?: boolean }) {
  const writes = useAgentDetailWrites('agent-1', onDenied)
  const confirmed = showConfirmed
    ? writes.confirmed('preferences')?.value as SpaceAssistantSettingsOut | undefined
    : undefined
  return (
    <AgentDetailWritesContext.Provider value={writes}>
      {open ? <AssistantSettingsPanel projectId="proj-a" /> : <p>other tab</p>}
      {showConfirmed && <output aria-label="Confirmed preferences">{confirmed?.verbosity}</output>}
    </AgentDetailWritesContext.Provider>
  )
}

function settings(overrides: Partial<SpaceAssistantSettingsOut> = {}): SpaceAssistantSettingsOut {
  return {
    id: 'set-1', space_id: 's1', scope: 'project', project_id: 'proj-a', assistant_agent_id: 'asst-a',
    response_style: 'direct', verbosity: 'balanced', default_context_toggles_json: { memory: true },
    default_project_id: null, proposal_style: 'balanced', model_preferences_json: {}, can_configure: true,
    ...overrides,
  } as SpaceAssistantSettingsOut
}

// The managed Assistant's preferences are read and written on that Assistant's
// own scope: a Project's Assistant never edits the Space's (or another Project's).
describe('AssistantSettingsPanel', () => {
  beforeEach(() => {
    mocks.getAssistantSettings.mockReset()
    mocks.updateAssistantSettings.mockReset()
    Object.values(toast).forEach(fn => fn.mockReset())
  })
  afterEach(async () => { await i18n.changeLanguage('en') })

  it('reads and saves a Project Assistant’s preferences on that Project', async () => {
    mocks.getAssistantSettings.mockResolvedValue(settings())
    mocks.updateAssistantSettings.mockResolvedValue(settings())
    render(<AssistantSettingsPanel projectId="proj-a" />)
    await userEvent.click(await screen.findByRole('button', { name: 'Save preferences' }))
    expect(mocks.getAssistantSettings).toHaveBeenCalledWith('proj-a')
    await waitFor(() => expect(mocks.updateAssistantSettings).toHaveBeenCalledWith(expect.objectContaining({ response_style: 'direct' }), 'proj-a', undefined, expect.any(Function)))
  })

  it('uses the Space scope for the Space’s own Assistant and rereads when the Assistant changes', async () => {
    mocks.getAssistantSettings.mockResolvedValue(settings({ scope: 'space', project_id: null }))
    const view = render(<AssistantSettingsPanel projectId={null} />)
    await screen.findByRole('button', { name: 'Save preferences' })
    expect(mocks.getAssistantSettings).toHaveBeenLastCalledWith(null)
    view.rerender(<AssistantSettingsPanel projectId="proj-b" />)
    await waitFor(() => expect(mocks.getAssistantSettings).toHaveBeenLastCalledWith('proj-b'))
  })

  it('keeps a reader’s controls disabled and says who may change them, in Chinese too', async () => {
    await i18n.changeLanguage('zh-CN')
    mocks.getAssistantSettings.mockResolvedValue(settings({ can_configure: false }))
    render(<AssistantSettingsPanel projectId="proj-a" />)
    expect(await screen.findByText('只有此项目的所有者可以修改其助手的偏好。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '保存偏好' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '回复风格' })).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: '记忆' })).toBeDisabled()
  })

  it('never mounts the failure banner while a read that answered is applied, alone or in the detail', async () => {
    mocks.getAssistantSettings.mockResolvedValue(settings())
    for (const ui of [<AssistantSettingsPanel projectId="proj-a" />, <DetailHarness open />]) {
      // A banner can be mounted as a node or by turning the loading row into
      // it (React reuses that <div>), so watch both, even if gone before paint.
      const alerts: Node[] = []
      const observer = new MutationObserver(records => {
        for (const record of records) {
          if (record.type === 'attributes') alerts.push(record.target)
          else for (const node of record.addedNodes) {
            if (node instanceof Element && (node.matches('[role="alert"]') || node.querySelector('[role="alert"]'))) alerts.push(node)
          }
        }
      })
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['role'] })
      const view = render(ui)
      expect(await screen.findByRole('button', { name: 'Save preferences' })).toBeEnabled()
      await new Promise(resolve => setTimeout(resolve, 0))
      observer.disconnect()
      expect(alerts).toEqual([])
      view.unmount()
    }
  })

  it('reports a failed read with Retry instead of an empty panel', async () => {
    mocks.getAssistantSettings.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(settings())
    render(<AssistantSettingsPanel projectId="proj-a" />)
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Save preferences' })).toBeEnabled()
  })

  it('reports a committed save whose read back failed as saved, and retries only the read', async () => {
    mocks.getAssistantSettings.mockResolvedValueOnce(settings())
    mocks.updateAssistantSettings.mockRejectedValue(Object.assign(new Error('read failed'), { commandSaved: true }))
    render(<AssistantSettingsPanel projectId="proj-a" />)
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Wiki' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save preferences' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/saved, but they could not be read back/i)
    expect(toast.warning).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
    // No second write is offered, and the saved values stay on screen.
    expect(screen.getByRole('button', { name: 'Save preferences' })).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: 'Wiki' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Wiki' })).toBeDisabled()
    mocks.getAssistantSettings.mockResolvedValue(settings({ default_context_toggles_json: { memory: true, wiki: true } }))
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save preferences' })).toBeEnabled())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(mocks.getAssistantSettings).toHaveBeenLastCalledWith('proj-a')
    expect(mocks.updateAssistantSettings).toHaveBeenCalledTimes(1)
  })

  it('closes edits while a save is in flight, so its read back cannot overwrite them', async () => {
    mocks.getAssistantSettings.mockResolvedValue(settings())
    let finish!: (value: SpaceAssistantSettingsOut) => void
    mocks.updateAssistantSettings.mockReturnValue(new Promise(resolve => { finish = resolve }))
    render(<AssistantSettingsPanel projectId="proj-a" />)
    await userEvent.click(await screen.findByRole('button', { name: 'Save preferences' }))
    expect(screen.getByRole('checkbox', { name: 'Memory' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Response style' })).toBeDisabled()
    finish(settings({ verbosity: 'detailed' }))
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Memory' })).toBeEnabled())
    expect(toast.success).toHaveBeenCalledTimes(1)
  })

  it('keeps a save in flight closed across a tab switch, so the remounted panel cannot send a second one', async () => {
    mocks.getAssistantSettings.mockResolvedValue(settings())
    let answer: (value: SpaceAssistantSettingsOut) => void = () => {}
    mocks.updateAssistantSettings.mockReturnValue(new Promise(resolve => { answer = resolve }))
    const view = render(<DetailHarness open />)
    await userEvent.click(await screen.findByRole('button', { name: 'Save preferences' }))
    view.rerender(<DetailHarness open={false} />)
    view.rerender(<DetailHarness open />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Response style' })).toBeDisabled())
    // The Save button shows the save in flight (a spinner) and stays closed.
    const saveButton = view.container.querySelector<HTMLButtonElement>('.border-t button')!
    expect(saveButton).toBeDisabled()
    await userEvent.click(saveButton)
    expect(mocks.updateAssistantSettings).toHaveBeenCalledTimes(1)
    answer(settings({ verbosity: 'detailed' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save preferences' })).toBeEnabled())
    expect(toast.success).toHaveBeenCalledTimes(1)
  })

  it('says a committed save is saved when the remounted panel still cannot read, and its read back reopens it', async () => {
    mocks.getAssistantSettings.mockResolvedValueOnce(settings())
    mocks.updateAssistantSettings.mockRejectedValue(Object.assign(new Error('read failed'), { commandSaved: true }))
    const view = render(<DetailHarness open />)
    await userEvent.click(await screen.findByRole('button', { name: 'Save preferences' }))
    await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1))
    view.rerender(<DetailHarness open={false} />)
    mocks.getAssistantSettings.mockRejectedValueOnce(new Error('offline'))
    view.rerender(<DetailHarness open />)
    expect(await screen.findByText('Preferences saved, but they could not be read back. Retry loading before changing them again.')).toBeInTheDocument()
    expect(screen.queryByText('Assistant preferences could not be loaded.')).toBeNull()
    mocks.getAssistantSettings.mockResolvedValue(settings({ verbosity: 'detailed' }))
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save preferences' })).toBeEnabled())
    expect(mocks.updateAssistantSettings).toHaveBeenCalledTimes(1)
  })

  it('shows what an in-flight save wrote in a panel remounted before it answered, and the next save starts from it', async () => {
    mocks.getAssistantSettings.mockResolvedValue(settings())
    let answer: (value: SpaceAssistantSettingsOut) => void = () => {}
    mocks.updateAssistantSettings.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
    const view = render(<DetailHarness open />)
    await userEvent.click(await screen.findByRole('button', { name: 'Verbosity' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Detailed' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save preferences' }))
    view.rerender(<DetailHarness open={false} />)
    // The remounted panel reads before the save answers: it still gets the old value.
    view.rerender(<DetailHarness open />)
    await waitFor(() => expect(mocks.getAssistantSettings).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Verbosity' })).toHaveTextContent('Balanced'))
    answer(settings({ verbosity: 'detailed' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save preferences' })).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Verbosity' })).toHaveTextContent('Detailed')
    mocks.updateAssistantSettings.mockResolvedValue(settings({ verbosity: 'detailed', default_context_toggles_json: { memory: true, wiki: true } }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Wiki' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save preferences' }))
    await waitFor(() => expect(mocks.updateAssistantSettings).toHaveBeenCalledTimes(2))
    expect(mocks.updateAssistantSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ verbosity: 'detailed', default_context_toggles_json: { memory: true, wiki: true } }), 'proj-a', undefined, expect.any(Function))
  })

  it('withdraws the detail’s access when a preferences read is refused, and drops the shown values', async () => {
    const onDenied = vi.fn()
    mocks.getAssistantSettings.mockResolvedValueOnce(settings())
    mocks.updateAssistantSettings.mockRejectedValue(Object.assign(new Error('read failed'), { commandSaved: true }))
    render(<DetailHarness open onDenied={onDenied} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Save preferences' }))
    await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1))
    mocks.getAssistantSettings.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }))
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(onDenied).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('button', { name: 'Save preferences' })).toBeNull()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('withdraws the detail’s access when a save’s own read back is refused', async () => {
    const onDenied = vi.fn()
    mocks.getAssistantSettings.mockResolvedValue(settings())
    mocks.updateAssistantSettings.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 404, commandSaved: true }))
    render(<DetailHarness open onDenied={onDenied} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Save preferences' }))
    await waitFor(() => expect(onDenied).toHaveBeenCalledTimes(1))
    expect(toast.warning).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('orders a save’s read back by when it started: a remounted read that started later and answered first stays shown', async () => {
    mocks.getAssistantSettings.mockResolvedValueOnce(settings())
    let answer: (value: SpaceAssistantSettingsOut) => void = () => {}
    // As the real API does: the receipt arrives, the read back is asked for and sent, its answer is slow.
    mocks.updateAssistantSettings.mockImplementation((_values, _project, _key, beforeRead: () => boolean) =>
      beforeRead() ? new Promise(resolve => { answer = resolve }) : Promise.reject(new Error('left')))
    const view = render(<DetailHarness open showConfirmed />)
    await userEvent.click(await screen.findByRole('button', { name: 'Save preferences' }))
    view.rerender(<DetailHarness open={false} showConfirmed />)
    // Started after the save's read back: another session's newer value, and the right to configure gone.
    mocks.getAssistantSettings.mockResolvedValueOnce(settings({ verbosity: 'concise', can_configure: false }))
    view.rerender(<DetailHarness open showConfirmed />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Verbosity' })).toHaveTextContent('Concise'))
    await act(async () => { answer(settings({ verbosity: 'detailed' })) })
    expect(toast.success).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText('Confirmed preferences')).toHaveTextContent('concise')
    expect(screen.getByRole('button', { name: 'Verbosity' })).toHaveTextContent('Concise')
    expect(screen.getByRole('button', { name: 'Save preferences' })).toBeDisabled()
  })

  it('confirms a save whose own read back failed with a read that started after its receipt and answered first', async () => {
    mocks.getAssistantSettings.mockResolvedValueOnce(settings())
    let fail: (error: unknown) => void = () => {}
    mocks.updateAssistantSettings.mockImplementation((_values, _project, _key, beforeRead: () => boolean) =>
      beforeRead() ? new Promise((_, reject) => { fail = reject }) : Promise.reject(new Error('left')))
    const view = render(<DetailHarness open />)
    await userEvent.click(await screen.findByRole('button', { name: 'Save preferences' }))
    view.rerender(<DetailHarness open={false} />)
    // Started after the receipt: it shows the committed save.
    mocks.getAssistantSettings.mockResolvedValueOnce(settings({ verbosity: 'detailed' }))
    view.rerender(<DetailHarness open />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Verbosity' })).toHaveTextContent('Detailed'))
    fail(Object.assign(new Error('unavailable'), { status: 503, commandSaved: true }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(toast.warning).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: 'Save preferences' })).toBeEnabled()
    expect(mocks.getAssistantSettings).toHaveBeenCalledTimes(2)
  })

  it('does not confirm a save whose own read back failed with a read that started before its receipt', async () => {
    let early: (value: SpaceAssistantSettingsOut) => void = () => {}
    mocks.getAssistantSettings.mockResolvedValueOnce(settings())
    let receipt: () => void = () => {}
    let fail: (error: unknown) => void = () => {}
    mocks.updateAssistantSettings.mockImplementation((_values, _project, _key, beforeRead: () => boolean) =>
      new Promise((_, reject) => { fail = reject; receipt = () => { beforeRead() } }))
    const view = render(<DetailHarness open />)
    await userEvent.click(await screen.findByRole('button', { name: 'Save preferences' }))
    view.rerender(<DetailHarness open={false} />)
    // Started while the command had not answered yet: it may predate the commit.
    mocks.getAssistantSettings.mockReturnValueOnce(new Promise(resolve => { early = resolve }))
    view.rerender(<DetailHarness open />)
    await waitFor(() => expect(mocks.getAssistantSettings).toHaveBeenCalledTimes(2))
    receipt()
    early(settings())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Response style' })).toBeInTheDocument())
    fail(Object.assign(new Error('unavailable'), { status: 503, commandSaved: true }))
    await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1))
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent(/saved, but they could not be read back/i)
    expect(screen.getByRole('button', { name: 'Save preferences' })).toBeDisabled()
  })

  it('says a remounted panel could not read its preferences instead of showing the value confirmed before it', async () => {
    mocks.getAssistantSettings.mockResolvedValueOnce(settings())
    const view = render(<DetailHarness open />)
    await screen.findByRole('button', { name: 'Save preferences' })
    view.rerender(<DetailHarness open={false} />)
    mocks.getAssistantSettings.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { status: 503 }))
    view.rerender(<DetailHarness open />)
    expect(await screen.findByText('Assistant preferences could not be loaded.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save preferences' })).toBeNull()
    mocks.getAssistantSettings.mockResolvedValueOnce(settings({ verbosity: 'detailed' }))
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Verbosity' })).toHaveTextContent('Detailed'))
  })

  it('withdraws the detail’s access when a preferences read is refused after its tab closed', async () => {
    const onDenied = vi.fn()
    let refuse: (error: unknown) => void = () => {}
    mocks.getAssistantSettings.mockReturnValueOnce(new Promise((_, reject) => { refuse = reject }))
    const view = render(<DetailHarness open onDenied={onDenied} />)
    view.rerender(<DetailHarness open={false} onDenied={onDenied} />)
    refuse(Object.assign(new Error('Forbidden'), { status: 403 }))
    await waitFor(() => expect(onDenied).toHaveBeenCalledTimes(1))
  })

  it('drops the shown values when a read is refused in a panel rendered alone', async () => {
    mocks.getAssistantSettings.mockResolvedValueOnce(settings())
    mocks.updateAssistantSettings.mockRejectedValue(Object.assign(new Error('read failed'), { commandSaved: true }))
    render(<AssistantSettingsPanel projectId="proj-a" />)
    await userEvent.click(await screen.findByRole('button', { name: 'Save preferences' }))
    await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1))
    mocks.getAssistantSettings.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }))
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save preferences' })).toBeNull())
    expect(screen.queryByRole('checkbox', { name: 'Wiki' })).toBeNull()
  })

  it('drops the shown values at once when a save’s own read back is refused in a panel rendered alone, and recovers read-only', async () => {
    mocks.getAssistantSettings.mockResolvedValueOnce(settings())
    mocks.updateAssistantSettings.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403, commandSaved: true }))
    render(<AssistantSettingsPanel projectId="proj-a" />)
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Wiki' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save preferences' }))
    expect(await screen.findByText('Assistant preferences could not be loaded.')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: 'Wiki' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save preferences' })).toBeNull()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.warning).not.toHaveBeenCalled()
    // Access came back read-only: the panel shows it, closed for edits.
    mocks.getAssistantSettings.mockResolvedValueOnce(settings({ can_configure: false }))
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Save preferences' })).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: 'Memory' })).toBeDisabled()
    expect(mocks.updateAssistantSettings).toHaveBeenCalledTimes(1)
  })
})
