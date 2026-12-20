// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { MODULE_REGISTRY } from '../modules/registry'
import {
  routeScopeForPath, sceneForPath, spaceHref, spacePath, stripSpacePrefix,
  RAIL_ITEMS, MOBILE_TAB_ITEMS,
  settingsSectionForPath, railItemActive,
} from '../core/navigation'

describe('navigation model', () => {
  it.each([
    ['/spaces/s/usage', 'settings'], ['/spaces/s/providers/p', 'settings'], ['/settings/security', 'settings'],
    ['/spaces/s/plugins', 'space-settings'], ['/spaces/s/network-profiles', 'space-settings'],
    ['/spaces/s/retrieval-settings', 'space-settings'], ['/spaces/s/prompts', 'space-settings'],
    ['/instance-settings', 'instance-settings'],
  ])('keeps %s in the %s settings area on desktop and mobile', (path, id) => {
    expect(settingsSectionForPath(path)?.id).toBe(id)
    expect(RAIL_ITEMS.filter(item => railItemActive(item, path)).map(item => item.id)).toEqual([id])
  })
  it('does not match settings by partial path prefixes', () => {
    expect(settingsSectionForPath('/spaces/s/usage-other')).toBeNull()
    expect(settingsSectionForPath('/spaces/s/projects/p/settings')).toBeNull()
  })
  it('registers Agent Work as a user-level personal route and rail entry with a mobile tab', () => {
    const entry = MODULE_REGISTRY.find(item => item.id === 'agent-work')
    expect(entry).toMatchObject({ path: '/agent-work', perspectiveType: 'personal', source: 'built_in' })
    expect(RAIL_ITEMS.find(item => item.id === 'agent-work')).toMatchObject({ to: '/agent-work', scope: 'home' })
    expect(spacePath('space-a', '/agent-work')).toBe('/agent-work')
    expect(routeScopeForPath('/agent-work')).toBe('home')
    expect(MOBILE_TAB_ITEMS.some(item => item.id === 'agent-work')).toBe(true)
  })
  it('treats Home/neutral surfaces as user-scoped and /spaces/:id routes as space-scoped', () => {
    expect(routeScopeForPath('/home')).toBe('home')
    expect(routeScopeForPath('/')).toBe('home')
    expect(routeScopeForPath('/settings')).toBe('home')
    expect(routeScopeForPath('/spaces/team-1/activity')).toBe('space')
    expect(routeScopeForPath('/spaces/team-1/knowledge')).toBe('space')
    expect(routeScopeForPath('/spaces/team-1/today')).toBe('space')
  })

  it('puts Home first in the Global Rail and lists the primary destinations', () => {
    expect(RAIL_ITEMS[0].id).toBe('home')
    const labels = RAIL_ITEMS.map(i => i.label.toLowerCase())
    expect(labels).toEqual(expect.arrayContaining([
      'home', 'inbox', 'information', 'review', 'knowledge', 'tasks', 'projects', 'agents', 'evolution', 'instance settings', 'settings',
    ]))
  })

  it('places Evolution after Agents and before Instance Settings without a badge model', () => {
    const ids = RAIL_ITEMS.map(i => i.id)
    expect(ids.indexOf('evolution')).toBe(ids.indexOf('agents') + 1)
    expect(ids.indexOf('instance-settings')).toBe(ids.indexOf('evolution') + 1)
    const evolution = RAIL_ITEMS.find(i => i.id === 'evolution')
    expect(evolution?.label).toBe('Evolution')
    expect(evolution?.to).toBe('/evolution')
    expect(evolution && 'badge' in evolution).toBe(false)
  })

  it('marks Home and Settings as user-scoped rail items and the rest as space-scoped', () => {
    const byId = Object.fromEntries(RAIL_ITEMS.map(i => [i.id, i.scope]))
    expect(byId.home).toBe('home')
    expect(byId.settings).toBe('home')
    expect(byId['instance-settings']).toBe('home')
    expect(byId.evolution).toBe('home')
    expect(byId.inbox).toBe('space')
    // The Information Center replaced the manual Sources rail entry; its routes stay for deep links.
    expect(byId.source).toBeUndefined()
    expect(byId.information).toBe('home')
    expect(byId.review).toBe('space')
    expect(byId.knowledge).toBe('space')
  })

  it('keeps Token Usage off the primary rail, reachable from Settings for every member', () => {
    const usage = RAIL_ITEMS.find(i => i.id === 'usage')
    const spaceSettings = RAIL_ITEMS.find(i => i.id === 'space-settings')
    expect(usage).toBeUndefined()
    expect(spaceSettings?.activePaths).not.toContain('/usage')
  })

  it('keeps three primary mobile destinations alongside More', () => {
    expect(MOBILE_TAB_ITEMS.map(i => i.id)).toEqual([
      'home', 'agent-work', 'projects',
    ])
  })

  it('selects a scene per route, ignoring the /spaces/:id prefix', () => {
    expect(sceneForPath('/spaces/x/activity')?.id).toBe('inbox')
    expect(sceneForPath('/spaces/x/sources')).toBeNull()
    expect(sceneForPath('/spaces/x/proposals')?.id).toBe('review')
    expect(sceneForPath('/spaces/x/projects')).toBeNull()
    expect(sceneForPath('/spaces/x/agents')?.id).toBe('agents')
    expect(sceneForPath('/spaces/x/sessions')?.id).toBe('agents')
    // Every destination the Agents sidebar offers keeps that sidebar.
    expect(sceneForPath('/spaces/x/plans')?.id).toBe('agents')
    expect(sceneForPath('/spaces/x/skills')?.id).toBe('agents')
    expect(MODULE_REGISTRY.find(item => item.path === '/skills')).toBeDefined()
    expect(sceneForPath('/spaces/x/artifacts')?.id).toBe('artifacts')
    // Knowledge intentionally has no scene sidebar — it uses an in-header breadcrumb switcher.
    expect(sceneForPath('/spaces/x/knowledge')).toBeNull()
    expect(sceneForPath('/spaces/x/knowledge/notes')).toBeNull()
    // Home requires no scene sidebar.
    expect(sceneForPath('/home')).toBeNull()
    expect(sceneForPath('/evolution')).toBeNull()
    expect(sceneForPath('/spaces/x/activity')?.id).not.toBe(sceneForPath('/spaces/x/proposals')?.id)
  })

  it('does not offer Rooms as a navigation destination', () => {
    // A Room is a visibility boundary, not a place (ADR 0018 decision 2). It
    // is reached through the Project whose conversations it holds, so a
    // top-level entry would make every user pass a picker to reach the only
    // Room they have.
    const agentsScene = sceneForPath('/spaces/x/agents')
    expect(agentsScene?.kind).toBe('route')
    if (agentsScene?.kind !== 'route') throw new Error('expected route scene')
    expect(agentsScene.items.map(item => item.to)).not.toContain('/rooms')
    expect(sceneForPath('/spaces/x/rooms')).toBeNull()
  })
})

describe('spacePath / stripSpacePrefix', () => {
  it('prefixes in-space logical paths with the Space, preserving query strings', () => {
    expect(spacePath('team-1', '/proposals')).toBe('/spaces/team-1/proposals')
    expect(spacePath('team-1', '/activity?status=raw')).toBe('/spaces/team-1/activity?status=raw')
    expect(spacePath('team-1', '/agents/abc')).toBe('/spaces/team-1/agents/abc')
    expect(spacePath('team-1', '/plugins')).toBe('/spaces/team-1/plugins')
  })

  it('leaves user-scoped, already-scoped, and missing-space paths untouched', () => {
    expect(spacePath('team-1', '/home')).toBe('/home')
    expect(spacePath('team-1', '/settings')).toBe('/settings')
    expect(spacePath('team-1', '/connectors')).toBe('/connectors')
    expect(spaceHref(null, '/connectors')).toBe('/connectors')
    expect(spacePath('team-1', '/instance-settings')).toBe('/instance-settings')
    expect(spacePath('team-1', '/evolution?asset=asset-1')).toBe('/evolution?asset=asset-1')
    expect(spacePath('team-1', '/settings#security')).toBe('/settings#security')
    expect(spacePath('team-1', '/evolutionary?x=1')).toBe('/spaces/team-1/evolutionary?x=1')
    expect(spacePath('team-1', '/evolution')).toBe('/evolution')
    expect(spacePath('team-1', '/spaces/other/today')).toBe('/spaces/other/today')
    expect(spacePath(null, '/proposals')).toBe('/proposals')
  })

  it('gives an in-Space path no href while no Space is known, leaving user-scoped and scoped paths', () => {
    expect(spaceHref(null, '/skills')).toBeNull()
    expect(spaceHref(undefined, '/agents/new')).toBeNull()
    expect(spaceHref(null, '/my-agents')).toBe('/my-agents')
    expect(spaceHref(null, '/spaces/team-1/skills')).toBe('/spaces/team-1/skills')
    expect(spaceHref('team-1', '/skills')).toBe('/spaces/team-1/skills')
  })

  it('strips a leading /spaces/:id for matching', () => {
    expect(stripSpacePrefix('/spaces/x/proposals')).toBe('/proposals')
    expect(stripSpacePrefix('/spaces/x')).toBe('/')
    expect(stripSpacePrefix('/home')).toBe('/home')
  })
})
