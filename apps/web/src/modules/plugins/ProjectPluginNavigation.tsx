import { useAppTranslation } from '../../i18n';
import { Puzzle, type LucideIcon } from 'lucide-react';
import { NavLink, useParams } from 'react-router-dom';
import { pluginFrontendEntries } from '@rainver/protocol';
import { bundledOperationPlugins } from './manifestCatalog';
import { useEffectivePlugins } from './useEffectivePlugins';
import { hasProjectBoundPlugins, useProjectPluginBindings } from './useProjectPluginBindings';
import { spacePath } from '../../core/navigation';
import { cn } from '../../lib/utils';
import ErrorBoundary from '../../core/ErrorBoundary';
/**
 * Which bundled packages reach this Project: a Project-level package needs this
 * Project's effective binding (bound and enabled for this person); any other
 * package follows its Space/user enablement as before. The server rechecks both
 * on every operation; this only decides what is offered.
 */
export function useProjectPluginReach(projectId: string | null) {
  const { isEnabled } = useEffectivePlugins(projectId !== null);
  const bound = useProjectPluginBindings(hasProjectBoundPlugins() ? projectId : null);
  // Both follow an enable/disable in this tab at once; neither stale answer alone keeps an entry offered.
  return (manifest: (typeof bundledOperationPlugins)[number]['manifest']) => manifest.project_binding === 'required' ? bound.isBound(manifest.id) && isEnabled(manifest.id) : isEnabled(manifest.id);
}
/** Select the declared layout only while the Project and package both reach this viewer. */
export function useProjectPluginLayout(projectId: string | null, template?: string | null) {
  const bundle = bundledOperationPlugins.find(item => item.manifest.id === template && item.projectLayout);
  const reaches = useProjectPluginReach(bundle ? projectId : null);
  return bundle?.projectLayout && reaches(bundle.manifest)
    ? { pluginId: bundle.manifest.id, ...bundle.projectLayout }
    : null;
}

function projectPluginEntry(pluginId: string, entryId: string) {
  const bundle = bundledOperationPlugins.find(item => item.manifest.id === pluginId);
  return bundle && pluginFrontendEntries(bundle.manifest).find(item => item.entry_id === entryId);
}

/** The Project's own route for a package entry, or null when the package declares no such entry. */
export function projectPluginEntryPath(spaceId: string, projectId: string, pluginId: string, entryId: string) {
  const entry = projectPluginEntry(pluginId, entryId);
  return entry ? spacePath(spaceId, `/projects/${projectId}${entry.path}`) : null;
}

/** One Project navigation row, for core Areas and package entries alike. */
export function projectNavClass(isActive: boolean, className?: string) {
  return cn('flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm', className,
    isActive ? 'bg-accent text-accent-foreground font-semibold' : 'hover:bg-foreground/5');
}

export function ProjectPluginNavLink({
  pluginId, entryId, onNavigate, to, className, plain, icon: Icon,
}: {
  pluginId: string;
  entryId: string;
  onNavigate?: () => void;
  /** `className` is the whole look, for a row that is not the vertical list. */
  plain?: boolean;
  /** Another route for the same entry (the standalone entry); the Project's own route by default. */
  to?: string;
  className?: string;
  icon?: LucideIcon;
}) {
  const { spaceId = '', projectId = '' } = useParams();
  const { t } = useAppTranslation();
  const entry = projectPluginEntry(pluginId, entryId);
  if (!entry) return null;
  return <NavLink onClick={onNavigate} to={to ?? spacePath(spaceId, `/projects/${projectId}${entry.path}`)} className={({ isActive }) => plain ? className ?? '' : projectNavClass(isActive, className)}>
    {Icon && <Icon className="size-4 shrink-0" aria-hidden />}{t(`modules.${entry.module_id}`, { defaultValue: entry.label })}
  </NavLink>;
}

/** The Project-area entries every enabled package offers here, for a menu or a list of links. */
export function useProjectPluginEntries(projectId: string, exclude?: string) {
  const { spaceId = '' } = useParams();
  const { t } = useAppTranslation();
  const reaches = useProjectPluginReach(projectId || null);
  return bundledOperationPlugins.filter(p => p.manifest.id !== exclude && reaches(p.manifest)).flatMap(p =>
    p.manifest.web?.entries.filter(e => e.placements.includes('project.area')).flatMap(e => {
      const entry = projectPluginEntry(p.manifest.id, e.id);
      return entry ? [{
        id: `${p.manifest.id}:${e.id}`, to: spacePath(spaceId, `/projects/${projectId}${entry.path}`),
        label: t(`modules.${entry.module_id}`, { defaultValue: entry.label }),
      }] : [];
    }) ?? []);
}

function EnabledProjectPluginNavigation({
  onNavigate, exclude
}: {
  onNavigate?: () => void;
  exclude?: string;
}) {
  const { projectId = '' } = useParams();
  const reaches = useProjectPluginReach(projectId || null);
  return <>{bundledOperationPlugins.filter(p => p.manifest.id !== exclude && reaches(p.manifest)).flatMap(p =>
    p.manifest.web?.entries.filter(e => e.placements.includes('project.area')).map(e =>
      <ProjectPluginNavLink key={`${p.manifest.id}:${e.id}`} pluginId={p.manifest.id} entryId={e.id} icon={Puzzle} onNavigate={onNavigate} />,
    ) ?? [],
  )}</>;
}

export function ProjectPluginNavigation({
  onNavigate, exclude
}: {
  onNavigate?: () => void;
  exclude?: string;
}) {
  if (!bundledOperationPlugins.some(p => p.manifest.web?.entries.some(e => e.placements.includes('project.area')))) return null;
  // A failing plugin contribution never takes the core Project navigation down with it.
  return <ErrorBoundary fallback={() => null}><EnabledProjectPluginNavigation onNavigate={onNavigate} exclude={exclude} /></ErrorBoundary>;
}
