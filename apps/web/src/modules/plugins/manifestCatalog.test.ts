import { expect, it } from 'vitest'
import manifest from '../../../../../plugins/official/phd_application/operationManifest'
import layout from '../../../../../plugins/official/phd_application/web/src/projectLayout'
import { validateProjectPluginLayout } from './manifestCatalog'

it('allows Gmail only on a declared Project area with a detail parameter', () => {
  expect(() => validateProjectPluginLayout(manifest, layout)).not.toThrow()
  expect(() => validateProjectPluginLayout(manifest, { ...layout, gmailUpdates: { entry: 'summary', detailParam: 'record' } })).toThrow('Invalid bundled Project layout')
  expect(() => validateProjectPluginLayout(manifest, { ...layout, gmailUpdates: { entry: 'board', detailParam: '' } })).toThrow('Invalid bundled Project layout')
})
