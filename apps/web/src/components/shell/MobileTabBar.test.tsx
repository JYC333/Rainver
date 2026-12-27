import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it } from 'vitest'
import { MobileTabBar } from './MobileTabBar'
import { clearSessionResidue } from '../../lib/sessionResidue'
import { saveMobileShortcuts } from './MobileShortcuts'
import type { SpaceWithMembership } from '../../types/api'

const space: SpaceWithMembership = { id: 'team', name: 'Team', type: 'team', role: 'member', oversight_mode: 'none', egress_notifications_enabled: false, member_count: 1, created_at: '', updated_at: '' }
const personal = { ...space, id: 'personal', type: 'personal', role: 'owner' } as const
const defaults = ['Home', 'Chats', 'Inbox', 'Projects']

function tabs() {
  return within(screen.getByRole('navigation', { name: 'Primary' })).getAllByRole('link').map(link => link.getAttribute('aria-label'))
}

function mount(props: Partial<React.ComponentProps<typeof MobileTabBar>> = {}, path = '/spaces/team/projects/example/conversations') {
  return render(<MemoryRouter initialEntries={[path]}>
    <MobileTabBar userId="alex" space={space} spaces={[space, personal]} allSpaces={false} pendingReviewCount={3} {...props} />
  </MemoryRouter>)
}

beforeEach(() => localStorage.clear())

describe('mobile navigation', () => {
  it('uses four defaults, keeps Project conversations selected, and places Review behind Inbox', async () => {
    mount()
    expect(tabs()).toEqual(defaults)
    expect(screen.getByRole('link', { name: 'Chats' })).toHaveAttribute('href', '/agent-work?space=team')
    expect(screen.getByRole('link', { name: 'Projects' })).toHaveAttribute('aria-current', 'page')
    expect(within(screen.getByRole('link', { name: 'Inbox' })).getByRole('status')).toBeInTheDocument()
    const user = userEvent.setup({ delay: null })
    await user.click(screen.getByRole('button', { name: 'More' }))
    const menu = within(screen.getByRole('dialog'))
    expect(menu.getByRole('link', { name: 'Review' })).toHaveAttribute('href', '/spaces/team/proposals')
    expect(menu.getByRole('link', { name: 'Automations' })).toHaveAttribute('href', '/spaces/team/automations')
    expect(menu.queryByRole('link', { name: 'Calendar' })).not.toBeInTheDocument()
    await user.click(menu.getByRole('link', { name: 'Reading' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'More' })).toHaveAttribute('aria-current', 'true')
  })

  it('replaces, reorders and saves shortcuts per account, keeping displaced entries reachable', async () => {
    const user = userEvent.setup({ delay: null })
    const more = () => screen.getByRole('button', { name: 'More' })
    const view = mount()
    await user.click(more())
    await user.click(screen.getByRole('button', { name: 'Customize shortcuts' }))
    await user.click(screen.getByRole('button', { name: 'Shortcut 1' }))
    await user.click(screen.getByRole('option', { name: 'Automations' }))
    await user.click(screen.getByRole('button', { name: 'Move shortcut 1 down' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await user.keyboard('{Escape}')
    expect(tabs()).toEqual(['Chats', 'Automations', 'Inbox', 'Projects'])
    await user.click(more())
    expect(within(screen.getByRole('dialog')).getByRole('link', { name: 'Home' })).toHaveAttribute('href', '/home')
    view.unmount()
    clearSessionResidue()
    const other = mount({ userId: 'other' })
    expect(tabs()).toEqual(defaults)
    other.unmount()
    mount()
    expect(tabs()).toEqual(['Chats', 'Automations', 'Inbox', 'Projects'])
  })

  it('fills a slot when unavailable and restores its saved shortcut in a supported Space', () => {
    saveMobileShortcuts('alex', ['calendar', 'agent-work', 'inbox', 'projects'])
    const view = mount()
    expect(tabs()).toEqual(['Chats', 'Inbox', 'Projects', 'Home'])
    view.unmount()
    mount({ space: personal })
    expect(tabs()).toEqual(['Calendar', 'Chats', 'Inbox', 'Projects'])
  })

  it('renders Space-only shortcuts inert before membership resolves', () => {
    mount({ space: undefined })
    const nav = screen.getByRole('navigation', { name: 'Primary' })
    expect(within(nav).getByRole('link', { name: 'Chats' })).toHaveAttribute('href', '/agent-work')
    expect(within(nav).getByText('Projects').closest('[aria-disabled="true"]')).not.toBeNull()
  })

  it.each(['/settings/security', '/spaces/team/publications', '/spaces/team/finance', '/diary', '/spaces/team/calendar'])(
    'leaves More unselected on %s', path => {
      mount({}, path)
      expect(screen.getByRole('button', { name: 'More' })).not.toHaveAttribute('aria-current')
    },
  )

  it.each(['/spaces/team/automations/', '/spaces/team/sources', '/my-agents', '/evolution'])(
    'selects More for its destination %s', path => {
      mount({}, path)
      expect(screen.getByRole('button', { name: 'More' })).toHaveAttribute('aria-current', 'true')
    },
  )
})
