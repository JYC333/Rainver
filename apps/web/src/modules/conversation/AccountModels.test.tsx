import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ConversationAccountModels } from '@rainver/protocol'
import { ConversationAgentConfiguration, type AgentSessionConfiguration } from './ConversationSessionConfig'

const choice = (value: string) => ({ value, name: value.toUpperCase(), description: null, group: null })
const option = { id: 'model', name: 'Model', description: null, category: 'model' as const, type: 'select' as const, current_value: 'default',
  options: [{ value: 'default', name: null, description: null, group: null }, choice('small')] }
const free = { account: 'default', label: null }, paid = { account: 'aaaaaaaaaa', label: 'Paid' }, third = { account: 'bbbbbbbbbb', label: 'Work' }
const accounts = (mode: ConversationAccountModels['mode'], over: Partial<ConversationAccountModels> = {}): ConversationAccountModels => ({
  mode, accounts: [free, paid], models: [{ ...choice('small'), accounts: ['default', 'aaaaaaaaaa'] }, { ...choice('large'), accounts: ['aaaaaaaaaa'] }], ...over })
const show = (over: Partial<AgentSessionConfiguration>, locked = false) => {
  const onChange = vi.fn()
  render(<ConversationAgentConfiguration backendSwitchDisabled={locked} agent={{ id: 'agent', name: 'Gravity', options: [option], onChange, onSave: vi.fn(), status: 'saved',
    value: [{ id: 'model', type: 'select', category: 'model', value: 'small' }], ...over }} />)
  return onChange
}
const open = () => { fireEvent.click(screen.getByRole('button', { name: 'Model' })); return screen.getByRole('listbox') }
const headings = (menu: HTMLElement) => within(menu).queryAllByRole('presentation').map(entry => entry.textContent)

describe('models of several accounts', () => {
  it('lists what every account has first, the rest under who has it, and saves any under automatic choice', () => {
    const onChange = show({ accountModels: accounts('auto') })
    const menu = open()
    expect(within(menu).getAllByRole('option').map(entry => entry.textContent)).toEqual(['Runtime default', 'SMALL', 'LARGE'])
    expect(headings(menu)).toEqual(['Only “Paid”'])
    fireEvent.click(within(menu).getByRole('option', { name: 'LARGE' }))
    expect(onChange).toHaveBeenCalledWith([{ id: 'model', type: 'select', category: 'model', value: 'large' }])
  })

  it('names no account in the headings of three or more', () => {
    show({ accountModels: accounts('auto', { accounts: [free, paid, third],
      models: [{ ...choice('large'), accounts: ['aaaaaaaaaa'] }, { ...choice('small'), accounts: ['default', 'aaaaaaaaaa', 'bbbbbbbbbb'] }, { ...choice('other'), accounts: ['default', 'bbbbbbbbbb'] }] }) })
    const menu = open()
    expect(within(menu).getAllByRole('option').map(entry => entry.textContent)).toEqual(['Runtime default', 'SMALL', 'LARGE', 'OTHER'])
    expect(headings(menu)).toEqual(['Some accounts only'])
  })

  it('does not call a saved model of a ticked account missing', () => {
    const saved = [{ id: 'model', type: 'select' as const, category: 'model' as const, value: 'large' }]
    show({ accountModels: accounts('auto'), value: saved, persistedValue: saved })
    expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('LARGE')
    expect(screen.queryByRole('note')).not.toBeInTheDocument()
  })

  it('asks before a fixed conversation moves, and moves account and model together', async () => {
    const onSwitchAccountModel = vi.fn().mockResolvedValue(undefined)
    const onChange = show({ accountModels: accounts('fixed'), onSwitchAccountModel })
    fireEvent.click(within(open()).getByRole('option', { name: 'LARGE' }))
    const panel = screen.getByRole('group', { name: 'Change the account of Gravity' })
    expect([onChange.mock.calls.length, onSwitchAccountModel.mock.calls.length]).toEqual([0, 0])
    expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('SMALL')
    fireEvent.click(within(panel).getByRole('button', { name: 'Keep this account' }))
    expect(panel).not.toBeInTheDocument()
    fireEvent.click(within(open()).getByRole('option', { name: 'LARGE' }))
    fireEvent.click(screen.getByRole('button', { name: 'Change to “Paid”' }))
    await waitFor(() => expect(onSwitchAccountModel).toHaveBeenCalledWith({ account: 'aaaaaaaaaa', model: 'large' }))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('says why the account cannot change while work is under way', () => {
    show({ accountModels: accounts('fixed'), onSwitchAccountModel: vi.fn() }, true)
    fireEvent.click(within(open()).getByRole('option', { name: 'LARGE' }))
    expect(screen.getByRole('note')).toHaveTextContent('Gravity is still working')
    expect(screen.getByRole('button', { name: 'Change to “Paid”' })).toBeDisabled()
  })
})
