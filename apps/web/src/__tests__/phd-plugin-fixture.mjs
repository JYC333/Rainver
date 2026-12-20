import plugin from '../../../../plugins/official/phd_application/plugin.json' with { type: 'json' }

export const phdPluginId = plugin.id
const phdEntries = [
  ['opportunities', 'Opportunities'], ['board', 'Applications'],
  ['materials', 'Materials'], ['contacts', 'Contacts'], ['summary', 'PhD Application'],
]
export const phdFrontendEntries = phdEntries.map(([id, label]) => ({
  module_id: `plugin.${phdPluginId}.${id}`, entry_id: id, label,
  path: `/plugins/${phdPluginId}/${id}`, icon: 'graduation-cap', section: 'knowledge', group: 'work',
  placements: [id === 'summary' ? 'project.overview.card' : 'project.area'],
}))
export const phdDescriptor = { id: phdPluginId, version: plugin.version, frontend_entries: phdFrontendEntries }
