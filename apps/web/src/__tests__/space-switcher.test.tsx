import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { SpaceSwitcher } from '../components/SpaceSwitcher'
import type { SpaceWithMembership } from '../types/api'

const spaces: SpaceWithMembership[] = [
  { id: 'personal-1', name: 'My Personal', type: 'personal', role: 'owner', oversight_mode: 'none', egress_notifications_enabled: false, member_count: 1, created_at: '', updated_at: '' },
  { id: 'team-1', name: 'Acme Team', type: 'team', role: 'member', oversight_mode: 'none', egress_notifications_enabled: false, member_count: 1, created_at: '', updated_at: '' },
]

async function open(path: string, allSpaces: boolean) {
  const user = userEvent.setup({ delay: null })
  render(<MemoryRouter initialEntries={[path]}><SpaceSwitcher spaces={spaces} current={spaces[0]} allSpaces={allSpaces} /></MemoryRouter>)
  const trigger = screen.getByRole('button', { name: 'Switch space' })
  await user.click(trigger)
  return { user, trigger }
}

describe('SpaceSwitcher', () => {
  it('offers the aggregate and real Spaces with a keyboard-dismissible menu', async () => {
    const { user, trigger } = await open('/home', true)
    expect(screen.getByRole('menuitem', { name: /All spaces/ })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('menuitem', { name: /Acme Team/ })).toHaveAttribute('href', '/spaces/team-1/today')
    await user.keyboard('{Escape}')
    expect(trigger).toHaveFocus()
  })

  it.each([
    ['/spaces/personal-1/projects/p1/board?task=t1', '/spaces/team-1/projects', '/projects'],
    ['/spaces/personal-1/calendar', '/spaces/team-1/calendar', '/calendar'],
    ['/spaces/personal-1/library/items/item-1', '/spaces/team-1/library/items', '/library/items'],
    ['/information?space=personal-1&detail=item:old', '/information?space=team-1', '/information'],
    ['/agent-work?space=personal-1', '/agent-work?space=team-1', '/agent-work'],
  ])('navigates from %s using only the new scope', async (path, scoped, all) => {
    await open(path, false)
    expect(screen.getByRole('menuitem', { name: /Acme Team/ })).toHaveAttribute('href', scoped)
    expect(screen.getByRole('menuitem', { name: /All spaces/ })).toHaveAttribute('href', all)
  })
})
