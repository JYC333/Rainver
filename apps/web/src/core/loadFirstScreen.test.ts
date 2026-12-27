import { expect, it, vi } from 'vitest'

const preload = vi.hoisted(() => ({ calendar: vi.fn(async () => {}), projects: vi.fn(async () => {}), workspace: vi.fn(async () => {}) }))
vi.mock('../modules/registry', () => ({ MODULE_REGISTRY: [
  { path: '/calendar', component: { preload: preload.calendar } }, { path: '/usage', component: {} },
] }))
vi.mock('../modules/plugins/manifestCatalog', () => ({ standaloneOperationPlugins: [{ pluginId: 'phd', path: 'apply' }] }))
vi.mock('../modules/plugins/lazyPluginPages', () => ({
  ProjectPluginPage: { preload: vi.fn() }, StandaloneProjects: { preload: preload.projects }, StandaloneWorkspace: { preload: preload.workspace },
}))

import { loadFirstScreen } from './loadFirstScreen'

it('starts the page the registry or a package renders at the address, and no other', async () => {
  const started = async (path: string) => {
    vi.clearAllMocks()
    await loadFirstScreen(path)
    return Object.entries(preload).filter(([, load]) => load.mock.calls.length).map(([name]) => name)
  }
  expect(await started('/spaces/s/calendar')).toEqual(['calendar'])
  expect(await started('/calendar')).toEqual(['calendar'])
  expect(await started('/spaces/s/calendars')).toEqual([])
  expect(await started('/usage')).toEqual([])
  expect(await started('/apply')).toEqual(['projects'])
  expect(await started('/spaces/s/apply/projects/p/board')).toEqual(['workspace'])
})

it('settles when the page fails to load: the page itself reports that', async () => {
  preload.calendar.mockRejectedValueOnce(new Error('offline'))
  await expect(loadFirstScreen('/spaces/s/calendar')).resolves.toBeDefined()
})
