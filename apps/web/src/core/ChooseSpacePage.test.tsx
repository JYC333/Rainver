import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import { spacesApi } from '../api/client'
import ChooseSpacePage from './ChooseSpacePage'

const spaces = [
  { id: 'own', name: 'Lab', type: 'team', role: 'admin' },
  { id: 'open', name: 'Lab', type: 'household', role: 'member' },
  { id: 'closed', name: 'Club', type: 'team', role: 'member' },
]
vi.mock('../contexts/SpaceContext', () => ({ useSpace: () => ({ spaces, spacesLoading: false }) }))
vi.mock('../modules/plugins/useEffectivePlugins', () => ({ useModulesBySpace: () => new Map() }))
vi.mock('../api/client', async original => ({
  ...await original<object>(),
  spacesApi: { getRetrievalSettings: vi.fn(async (id: string) => ({ context_ops_review_mode: id === 'open' ? 'members' : 'private_only', context_ops_scan_mode: 'admins' })) },
}))

const offered = (to: string) => {
  render(<MemoryRouter initialEntries={[`/choose-space?to=${encodeURIComponent(to)}`]}><ChooseSpacePage /></MemoryRouter>)
  return () => screen.queryAllByRole('link').map(link => link.getAttribute('href'))
}

it('offers Space settings only where the person administers them', () => {
  expect(offered('/space-settings')()).toEqual(['/spaces/own/space-settings'])
  expect(spacesApi.getRetrievalSettings).not.toHaveBeenCalled()
})

it('offers Context Health where the person administers it or its settings let members in', async () => {
  const links = offered('/context-ops')
  await waitFor(() => expect(links()).toEqual(['/spaces/own/context-ops', '/spaces/open/context-ops']))
})
