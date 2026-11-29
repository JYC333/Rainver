import { lazy } from 'react';
import { acceptanceOperationPlugins } from './acceptanceCatalog';
import { PluginOperationManifestSchema, pluginFrontendEntries, type PluginOperationManifest } from '@rainver/protocol';
import type { Module } from '../registry';
import type { PluginSlotComponent } from './slotTypes';
// Build-time imports only. No manifest URL is evaluated or imported.
const declarations = import.meta.glob('../../../../../plugins/official/*/operationManifest.ts', {
  eager: true,
  import: 'default'
});
const localViews = import.meta.glob<{
  default: Record<string, PluginSlotComponent>;
}>('../../../../../plugins/official/*/web/src/operationViews.tsx');
export interface ProjectPluginLayout {
  overview: string;
  overviewLabel: string;
  primary: readonly ({ entry: string } | { area: 'board' | 'agents' | 'rooms' | 'updates'; label?: string })[];
  gmailUpdates?: { entry: string; detailParam: string };
  areas: readonly ('notes' | 'inquiry' | 'sources' | 'files' | 'decisions')[];
}
const projectLayouts = import.meta.glob<ProjectPluginLayout | undefined>(
  '../../../../../plugins/official/*/web/src/projectLayout.ts',
  { eager: true, import: 'default' },
);
export interface BundledOperationPlugin {
  manifest: PluginOperationManifest;
  projectLayout?: ProjectPluginLayout;
  load: () => Promise<{
    default: Record<string, PluginSlotComponent>;
  }>;
}
export function validateProjectPluginLayout(manifest: PluginOperationManifest, projectLayout: ProjectPluginLayout) {
  const entries = manifest.web?.entries ?? [];
  const isArea = (id: string) => entries.some(entry => entry.id === id && entry.placements.includes('project.area'));
  const gmail = projectLayout.gmailUpdates;
  if (manifest.project_binding !== 'required' ||
    !entries.some(entry => entry.id === projectLayout.overview && entry.placements.includes('project.overview.card')) ||
    projectLayout.primary.some(item => 'entry' in item && !isArea(item.entry)) ||
    (gmail && (!gmail.detailParam || !isArea(gmail.entry)))) {
    throw new Error('Invalid bundled Project layout');
  }
}
export const bundledOperationPlugins: BundledOperationPlugin[] = Object.entries(declarations).map<BundledOperationPlugin | null>(([path, value]) => {
  const manifest = PluginOperationManifestSchema.parse(value);
  if (!manifest.web) return null;
  if (!path.endsWith(`/${manifest.id}/operationManifest.ts`)) throw new Error('Plugin manifest directory mismatch');
  const load = localViews[path.replace('/operationManifest.ts', '/web/src/operationViews.tsx')];
  if (!load) throw new Error('Plugin web declaration has no bundled component module');
  const projectLayout = projectLayouts[path.replace('/operationManifest.ts', '/web/src/projectLayout.ts')];
  if (projectLayout) validateProjectPluginLayout(manifest, projectLayout);
  return {
    manifest,
    projectLayout,
    load
  };
}).filter((p): p is BundledOperationPlugin => p !== null);
// Vite selects a separate fixture entry only in plugin-acceptance mode.
bundledOperationPlugins.push(...acceptanceOperationPlugins);
const packageIds = new Set<string>();
for (const bundle of bundledOperationPlugins) {
  if (packageIds.has(bundle.manifest.id)) throw new Error('Duplicate bundled operation plugin');
  packageIds.add(bundle.manifest.id);
}
export const manifestModules: Module[] = bundledOperationPlugins.flatMap(({
  manifest
}) => pluginFrontendEntries(manifest).filter(e => e.placements.includes('navigation')).map(e => ({
  id: e.module_id,
  label: e.label,
  path: e.path,
  icon: e.icon,
  description: manifest.description,
  group: 'work',
  section: 'knowledge',
  source: 'official_plugin',
  pluginId: manifest.id,
  enabled: false,
  visible: false,
  planned: false,
  perspectiveType: manifest.scope === 'space' ? 'space-scoped' : 'personal',
  component: lazy(async () => {
    const {
      PluginSlot
    } = await import('./PluginSlot');
    return {
      default: () => <PluginSlot pluginId={manifest.id} entryId={e.entry_id} />
    };
  })
})));
export function bundledPlugin(id: string) {
  return bundledOperationPlugins.find(p => p.manifest.id === id);
}
