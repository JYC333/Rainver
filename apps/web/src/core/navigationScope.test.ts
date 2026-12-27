import { describe, expect, it } from 'vitest'
import type { SpaceWithMembership } from '../types/api'
import { AGENT_LINKS, RAIL_ITEMS } from './navigation'
import { railHref, shellShowsAllSpaces, spaceSwitchHref, type NavigationScope } from './navigationScope'
import { isAllSpacesPath, pagePath } from './spacePath'
import { spaceLabel } from './useSpaceLabel'

const base = { oversight_mode: 'none', egress_notifications_enabled: false, member_count: 1, created_at: '', updated_at: '' } as const
const personal: SpaceWithMembership = { ...base, id: 'p1', name: 'Mine', type: 'personal', role: 'owner' }
const team: SpaceWithMembership = { ...base, id: 't1', name: 'Research', type: 'team', role: 'member' }
const lab: SpaceWithMembership = { ...base, id: 't2', name: 'Research', type: 'team', role: 'admin' }
const all = (spaces: SpaceWithMembership[]): NavigationScope => ({ spaces, allSpaces: true })
const one = (space: SpaceWithMembership): NavigationScope => ({ space, spaces: [personal, team], allSpaces: false })
const rail = (id: string) => RAIL_ITEMS.find(item => item.id === id)!

describe('where navigation leads', () => {
  it.each(['tasks', 'inbox', 'calendar', 'automations', 'knowledge', 'projects'])('keeps %s over all Spaces, and in one Space inside it', id => {
    const item = rail(id)
    expect(isAllSpacesPath(item.to)).toBe(true)
    expect(railHref(item, all([personal, team]))).toBe(item.to)
    expect(railHref(item, one(personal))).toBe(`/spaces/p1${item.to}`)
  })

  it('offers the calendar whenever one Space has one, whichever Space was opened last', () => {
    expect(railHref(rail('calendar'), all([team, personal]))).toBe('/calendar')
    expect(railHref(rail('calendar'), all([team]))).toBeNull()
    expect(railHref(rail('calendar'), one(team))).toBeNull()
  })

  it('asks which Space for what exists in one alone, and goes there when only one has it', () => {
    const command = AGENT_LINKS.find(item => item.to === '/command-center')!
    expect(isAllSpacesPath(command.to)).toBe(false)
    expect(railHref(command, all([personal, team]))).toBe('/choose-space?to=%2Fcommand-center')
    expect(railHref(command, all([team]))).toBe('/spaces/t1/command-center')
  })

  it('leads nowhere from a Space the person is not in', () => {
    const scope = { spaces: [personal], allSpaces: false, unavailableSpace: true }
    expect(railHref(rail('tasks'), scope)).toBeNull()
    expect(railHref(rail('agent-work'), scope)).toBeNull()
    expect(railHref(rail('home'), scope)).toBe('/home')
  })
})

describe('switching the scope of a page', () => {
  it.each([
    ['/spaces/p1/tasks', '?status=ready&project_id=x&offset=50', '/spaces/t1/tasks?status=ready', '/tasks?status=ready'],
    ['/spaces/p1/tasks/task-1', '', '/spaces/t1/tasks', '/tasks'],
    ['/spaces/p1/knowledge/wiki/page-1', '', '/spaces/t1/knowledge/wiki', '/knowledge/wiki'],
    ['/knowledge/cards', '', '/spaces/t1/knowledge/cards', '/knowledge/cards'],
    ['/spaces/p1/library/reading', '?view=read&item=x', '/spaces/t1/library/reading?view=read', '/library/reading?view=read'],
    ['/spaces/p1/calendar', '?calendar_view=week', '/spaces/t1/calendar?calendar_view=week', '/calendar?calendar_view=week'],
    ['/my-agents', '', '/my-agents?space=t1', '/my-agents'],
    ['/spaces/p1/agents/agent-1', '', '/my-agents?space=t1', '/my-agents'],
    ['/spaces/p1/space-settings', '', '/spaces/t1/space-settings', '/home'],
    ['/my-agents', '?space=p1&manage=manageable&source=plugin', '/my-agents?manage=manageable&source=plugin&space=t1', '/my-agents?manage=manageable&source=plugin'],
    ['/spaces/p1/evolution', '?asset=a-1', '/spaces/t1/evolution', '/home'],
    ['/spaces/p1/artifacts', '?artifact_type=report&project_id=x', '/spaces/t1/artifacts?artifact_type=report', '/artifacts?artifact_type=report'],
    ['/choose-space', '?to=%2Fskills', '/spaces/t1/skills', '/home'],
    ['/choose-space', '?to=%2F%2Fevil.example', '/spaces/t1/today', '/home'],
    ['/home', '', '/spaces/t1/today', '/home'],
  ])('%s%s keeps its section and the filters that mean the same everywhere', (path, search, scoped, everything) => {
    expect(spaceSwitchHref(path, search, team)).toBe(scoped)
    expect(spaceSwitchHref(path, search, undefined)).toBe(everything)
  })

  it('reads every page outside a Space as all Spaces unless its filter names one', () => {
    expect(shellShowsAllSpaces('/tasks', '')).toBe(true)
    expect(shellShowsAllSpaces('/spaces/p1/tasks', '')).toBe(false)
    expect(shellShowsAllSpaces('/my-agents', '?space=p1')).toBe(false)
  })

  it('opens a list over all Spaces from an all-Spaces page, never in the preferred one', () => {
    expect(pagePath(null, 'p1', '/tasks')).toBe('/tasks')
    expect(pagePath(null, 'p1', '/skills')).toBe('/spaces/p1/skills')
    expect(pagePath('t1', 'p1', '/tasks')).toBe('/spaces/t1/tasks')
  })
})

it('never gives two Spaces of one name the same label', () => {
  const spaces = [personal, team, lab, { ...team, id: 'h1', type: 'household' as const }]
  const labels = spaces.map(space => spaceLabel(space, spaces, type => type))
  expect(labels[0]).toBe('Mine')
  expect(new Set(labels).size).toBe(4)
  expect(labels[3]).toBe('Research · household')
})
