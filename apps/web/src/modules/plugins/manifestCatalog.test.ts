import { expect, it } from 'vitest'
import manifest from '../../../../../plugins/official/phd_application/operationManifest'
import layout from '../../../../../plugins/official/phd_application/web/src/projectLayout'
import { validateProjectPluginLayout } from './manifestCatalog'

it('allows Gmail only on a declared Project area with a detail parameter', () => {
  expect(() => validateProjectPluginLayout(manifest, layout)).not.toThrow()
  expect(() => validateProjectPluginLayout(manifest, { ...layout, gmailUpdates: { entry: 'summary', detailParam: 'record' } })).toThrow('Invalid bundled Project layout')
  expect(() => validateProjectPluginLayout(manifest, { ...layout, gmailUpdates: { entry: 'board', detailParam: '' } })).toThrow('Invalid bundled Project layout')
})

it('opens a standalone entry only on a declared Project area under a plain path segment', () => {
  const standalone = { path: 'apply', home: 'board', title: 'plugin_phd_application.phd_project_type' }
  expect(() => validateProjectPluginLayout(manifest, { ...layout, standalone })).not.toThrow()
  for (const invalid of [{ ...standalone, home: 'unknown' }, { ...standalone, path: 'spaces/apply' }, { ...standalone, path: '' }, { ...standalone, title: '' }]) {
    expect(() => validateProjectPluginLayout(manifest, { ...layout, standalone: invalid })).toThrow('Invalid bundled Project layout')
  }
})
