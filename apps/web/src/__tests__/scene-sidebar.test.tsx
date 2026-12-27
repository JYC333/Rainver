import { describe, it, expect } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { SCENES, sceneForPath, type FilterScene, type RouteScene } from '../core/navigation'
import { SceneSidebar, SceneTabs } from '../components/shell/SceneSidebar'
import i18n from '../i18n'
import type { NavigationScope } from '../core/navigationScope'

const personal = { id: 'personal-1', name: 'Mine', type: 'personal', role: 'owner', oversight_mode: 'none', egress_notifications_enabled: false, member_count: 1, created_at: '', updated_at: '' } as const
const scope: NavigationScope = { space: personal, spaces: [personal], allSpaces: false }

const agents = SCENES.find(s => s.id === 'agents') as RouteScene
const inbox = SCENES.find(s => s.id === 'inbox') as FilterScene
const library = SCENES.find(s => s.id === 'library') as RouteScene
const routerFuture = { v7_relativeSplatPath: true, v7_startTransition: true } as const

function NavigableAgents({ mobile }: { mobile: boolean }) {
  const { pathname } = useLocation()
  const scene = sceneForPath(pathname)
  return <>
    {scene && (mobile ? <SceneTabs scene={scene} scope={scope} />
      : <SceneSidebar scene={scene} onCollapse={() => {}} scope={scope} />)}
    <output data-testid="destination">{pathname}</output>
  </>
}

describe('SceneSidebar changes by scene', () => {
  it.each([
    ['/library/reading?view=read&extra=1', ['Read']],
    ['/library/reading?view=all', ['All material']],
    ['/library/items/pdfs', ['PDFs']],
    ['/library/items/pdfs/example', ['PDFs']],
    ['/library/readingX', []],
  ] as const)('marks only the longest matching Library link for %s', (path, active) => {
    render(<MemoryRouter initialEntries={[`/spaces/personal-1${path}`]} future={routerFuture}>
      <SceneSidebar scene={library} onCollapse={() => {}} scope={scope} />
    </MemoryRouter>)
    expect(screen.getAllByRole('link').filter(link => link.getAttribute('aria-current') === 'page')
      .map(link => link.textContent?.trim())).toEqual(active)
  })

  it.each([false, true])('offers the Chinese Skill library link and keeps navigation after clicking (mobile=%s)', async mobile => {
    await i18n.changeLanguage('zh-CN')
    try {
      render(<MemoryRouter initialEntries={['/spaces/personal-1/agents']} future={routerFuture}>
        <NavigableAgents mobile={mobile} />
      </MemoryRouter>)
      const link = screen.getByRole('link', { name: '技能库' })
      expect(link).toHaveAttribute('href', '/spaces/personal-1/skills')
      fireEvent.click(link)
      expect(screen.getByTestId('destination')).toHaveTextContent('/spaces/personal-1/skills')
      expect(screen.getByRole('link', { name: '技能库' })).toHaveAttribute('aria-current', 'page')
      expect(screen.queryByRole('link', { name: '能力' })).not.toBeInTheDocument()
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it('shows Agents sub-areas on the Agents scene', () => {
    render(<MemoryRouter initialEntries={['/spaces/personal-1/agents']} future={routerFuture}><SceneSidebar scene={agents} onCollapse={() => {}} scope={scope} /></MemoryRouter>)
    expect(screen.getByText('My agents')).toBeInTheDocument()
    expect(screen.queryByText('Runs')).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Roles' })).toHaveAttribute('href', '/spaces/personal-1/agents/roles')
    expect(screen.queryByText('Capabilities')).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Skills' })).toHaveAttribute('href', '/spaces/personal-1/skills')
    expect(screen.queryByText('Projects')).toBeNull()
    expect(screen.queryByText('Raw')).toBeNull()
  })

  it('keeps every Reading link over all Spaces, and offers what one Space alone has through a choice', () => {
    render(<MemoryRouter initialEntries={['/library/reading']} future={routerFuture}>
      <SceneSidebar scene={library} onCollapse={() => {}} scope={{ spaces: [personal, { ...personal, id: 'team-1', type: 'team' }], allSpaces: true }} />
    </MemoryRouter>)
    expect(screen.getByRole('link', { name: 'Daily editions' })).toHaveAttribute('href', '/library/digests')
    expect(screen.getByRole('link', { name: 'PDFs' })).toHaveAttribute('href', '/library/items/pdfs')
  })

  it('shows Inbox items on the Inbox scene', () => {
    render(<MemoryRouter initialEntries={['/spaces/personal-1/activity']} future={routerFuture}><SceneSidebar scene={inbox} onCollapse={() => {}} scope={scope} /></MemoryRouter>)
    expect(screen.getByText('Raw')).toBeInTheDocument()
    expect(screen.getByText('Archived')).toBeInTheDocument()
    expect(screen.queryByText('My agents')).toBeNull()
  })
})
