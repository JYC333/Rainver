// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { MODULE_REGISTRY } from '../modules/registry'
import {
  routeScopeForPath, sceneForPath, spaceHref, spacePath, stripSpacePrefix,
  RAIL_ITEMS, RAIL_GROUPS, SCENES, MOBILE_TAB_ITEMS, ACCOUNT_LINKS,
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
    expect(ACCOUNT_LINKS.filter(item => railItemActive(item, path)).map(item => item.id)).toEqual([id])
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

  it('keeps the three desktop groups in order and the four default phone tabs', () => {
    expect(RAIL_GROUPS.map(group => group.map(item => item.id))).toEqual([
      ['home', 'agent-work', 'inbox'],
      ['projects', 'tasks', 'calendar', 'automations'],
      ['information', 'library', 'knowledge'],
    ])
    expect(MOBILE_TAB_ITEMS.map(item => item.id)).toEqual(['home', 'agent-work', 'inbox', 'projects'])
  })

  it.each([
    ['/spaces/s/proposals/a', 'inbox'], ['/spaces/s/library/items/a', 'library'], ['/spaces/s/sources', 'information'],
    ['/spaces/s/projects/p/rooms', 'projects'], ['/spaces/s/today', 'home'],
    ['/spaces/s/automations', 'automations'], ['/spaces/s/knowledge/wiki', 'knowledge'],
  ])('activates exactly one primary entry for %s', (path, id) => {
    expect(RAIL_ITEMS.filter(item => railItemActive(item, path)).map(item => item.id)).toEqual([id])
  })

  it('selects a scene per route, ignoring the /spaces/:id prefix', () => {
    expect(sceneForPath('/spaces/x/activity')?.id).toBe('inbox')
    expect(sceneForPath('/spaces/x/sources')?.id).toBe('information')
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

  it.each(['information', 'library', 'agents'])('keeps the %s sidebar on every page that sidebar opens', id => {
    // An entry whose page belongs to another scene would swap the whole sidebar and take its other entries away.
    const scene = SCENES.find(entry => entry.id === id)
    if (scene?.kind !== 'route') throw new Error('expected route scene')
    expect(scene.items.map(item => sceneForPath(`/spaces/x${item.to.split('?')[0]}`)?.id)).toEqual(scene.items.map(() => id))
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
    expect(spacePath('team-1', '/evolution?asset=asset-1')).toBe('/spaces/team-1/evolution?asset=asset-1')
    expect(spacePath('team-1', '/settings#security')).toBe('/settings#security')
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
