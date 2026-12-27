import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import type { RuntimeSessionConfigOption, RuntimeSessionConfigSelection } from '../../types/api'
import { CloneModelSetting } from './CloneModelSetting'

const select = (id: string, category: string, values: string[]) => ({ id, name: id, description: null, type: 'select', category,
  current_value: values[0], options: values.map(value => ({ value, name: value, description: null, group: null })) }) as RuntimeSessionConfigOption
const model = select('llm', 'model', ['large', 'small'])
const effort = select('reasoning', 'thought_level', ['low', 'high'])

function Setting({ options, save }: { options: RuntimeSessionConfigOption[]; save: (value: RuntimeSessionConfigSelection[] | null) => Promise<void> }) {
  const [value, setValue] = useState<RuntimeSessionConfigSelection[] | null>(null)
  return <CloneModelSetting agentName="Claude" options={options} value={value} onChange={async next => { await save(next); setValue(next) }} />
}
const choose = async (control: string, option: string) => {
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: control }).disabled).toBe(false))
  fireEvent.click(screen.getByRole('button', { name: control }))
  fireEvent.click(screen.getByRole('option', { name: option }))
}

it('asks for an effort only after another model is chosen, and going back clears both', async () => {
  const save = vi.fn().mockResolvedValue(undefined)
  render(<Setting options={[model, effort]} save={save} />)
  expect(screen.queryByRole('button', { name: 'Effort for clones of Claude' })).toBeNull()
  await choose('Model for clones of Claude', 'small')
  await choose('Effort for clones of Claude', 'high')
  await choose('Model for clones of Claude', 'large')
  await choose('Model for clones of Claude', 'Same as itself')
  await waitFor(() => expect(save.mock.calls.map(([value]) => value?.map((item: RuntimeSessionConfigSelection) => [item.id, item.value]) ?? null))
    .toEqual([[['llm', 'small']], [['llm', 'small'], ['reasoning', 'high']], [['llm', 'large']], null]))
})

it('keeps the shown choice and says why when saving is refused', async () => {
  render(<Setting options={[model]} save={vi.fn().mockRejectedValue(new Error('Not available now'))} />)
  await choose('Model for clones of Claude', 'small')
  expect((await screen.findByRole('alert')).textContent).toBe('Not available now')
  expect(screen.getByRole('button', { name: 'Model for clones of Claude' }).textContent).toContain('Same as itself')
  expect(screen.queryByRole('button', { name: 'Effort for clones of Claude' })).toBeNull()
})

it('shows no row for a CLI that reports no models', () => {
  const { container } = render(<Setting options={[effort]} save={vi.fn()} />)
  expect(container.textContent).toBe('')
})
