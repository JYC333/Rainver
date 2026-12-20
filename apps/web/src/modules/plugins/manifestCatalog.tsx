import { lazy } from 'react';
import { acceptanceOperationPlugins } from './acceptanceCatalog';
import { PluginOperationManifestSchema, pluginFrontendEntries, type PluginOperationManifest } from '@rainver/protocol';
import type { Module } from '../registry';
import type { ProjectAreaPath } from '../projects/projectNavigationItems';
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
  /** The Project's mark beside its name; a name from the host's layout icons. */
  icon?: string;
  /** The first navigation group: its heading, then the package's own entries after the overview. */
  primaryLabel: string;
  primary: readonly { entry: string; icon?: string }[];
  gmailUpdates?: { entry: string; detailParam: string };
  /** Core Areas this Project type keeps under Project tools, in order; `label` renames one here only. */
  areas: readonly { area: ProjectAreaPath; label?: string }[];
  /**
   * A signed-in entry outside the Shell (`/<path>`, then
   * `/spaces/:spaceId/<path>/projects/:projectId/:entry`) that renders the same
   * `project.area` views as the Project; `home` is the entry it opens first and
   * `title` the translation key of its product name.
   */
  standalone?: { path: string; home: string; title: string };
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
  const standalone = projectLayout.standalone;
  if (manifest.project_binding !== 'required' ||
    !entries.some(entry => entry.id === projectLayout.overview && entry.placements.includes('project.overview.card')) ||
    projectLayout.primary.some(item => !isArea(item.entry)) ||
    (gmail && (!gmail.detailParam || !isArea(gmail.entry))) ||
    (standalone && (!/^[a-z][a-z0-9-]*$/.test(standalone.path) || (!isArea(standalone.home) && standalone.home !== projectLayout.overview) || !standalone.title))) {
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
const packageIds = new Set<string>(), standalonePaths = new Set<string>();
for (const bundle of bundledOperationPlugins) {
  if (packageIds.has(bundle.manifest.id)) throw new Error('Duplicate bundled operation plugin');
  packageIds.add(bundle.manifest.id);
  const path = bundle.projectLayout?.standalone?.path;
  if (path && standalonePaths.has(path)) throw new Error('Duplicate standalone plugin path');
  if (path) standalonePaths.add(path);
}
/** Packages whose Project layout declares a standalone entry, for the signed-in routes outside the Shell. */
export const standaloneOperationPlugins = bundledOperationPlugins.flatMap(bundle => {
  const standalone = bundle.projectLayout?.standalone;
  return standalone ? [{ pluginId: bundle.manifest.id, ...standalone }] : [];
});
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
