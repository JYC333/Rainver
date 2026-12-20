import { LayoutDashboard } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link, Navigate, NavLink, Outlet, Route, Routes, useLocation, useOutletContext, useParams } from 'react-router-dom';
import { pluginFrontendEntries } from '@rainver/protocol';
import { projectsApi } from '../../api/client';
import { useSpace } from '../../contexts/SpaceContext';
import { useAppTranslation } from '../../i18n';
import { loadAllPages } from '../../lib/loadAllPages';
import { registerInMemoryResidue, sessionEpoch } from '../../lib/sessionResidue';
import { spacePath } from '../../core/navigation';
import { Button } from '../../components/ui/button';
import type { Project } from '../../types/api';
import { bundledPlugin } from './manifestCatalog';
import { PluginSlot } from './PluginSlot';
import { layoutIcon } from '../projects/projectNavigationItems';
import { ProjectPageHeading } from '../projects/ProjectPageHeading';
import { projectNavClass, ProjectPluginNavLink, projectPluginEntryPath, useProjectPluginLayout } from './ProjectPluginNavigation';

/**
 * The standalone entry a package declares in its Project layout: the same
 * `project.area` views, Project gate and operations as inside Rainver, in a
 * streamlined frame without the Shell. It is a second door to the same Project,
 * not a second copy of its data; "Open in Rainver" lands on the same entry and
 * record in the full Project.
 */
function declared(pluginId: string) {
  const bundle = bundledPlugin(pluginId);
  const standalone = bundle?.projectLayout?.standalone;
  return bundle?.projectLayout && standalone ? { bundle, layout: bundle.projectLayout, standalone } : null;
}

const workspacePath = (path: string, spaceId: string, projectId: string, entry?: string) =>
  spacePath(spaceId, `/${path}/projects/${encodeURIComponent(projectId)}${entry ? `/${encodeURIComponent(entry)}` : ''}`);

// Outside the Shell this frame owns the device insets, once, from the same variables the Shell uses;
// its header controls take the shared touch-target rule (`reading-touch`).
function Frame({ home, title, project, action, navigation, children }: {
  home: string; title: string; project?: string; action?: ReactNode; navigation?: ReactNode; children: ReactNode;
}) {
  return <div className="min-h-dvh bg-canvas text-foreground" data-plugin-standalone>
    <header className="reading-touch sticky top-0 z-20 border-b border-border bg-card pt-[var(--app-safe-top)] pr-[var(--app-safe-right)] pl-[var(--app-safe-left)]">
      <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-3">
        <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm">
          <Link to={home} className="inline-flex items-center font-semibold underline-offset-4 hover:underline focus-visible:underline">{title}</Link>
          {project && <><span aria-hidden="true" className="text-muted-foreground">/</span><span className="min-w-0 break-words text-muted-foreground">{project}</span></>}
        </p>
        {action}
      </div>
      {navigation}
    </header>
    <main className="mx-auto max-w-5xl pr-[var(--app-safe-right)] pb-[var(--app-safe-bottom)] pl-[var(--app-safe-left)]">{children}</main>
  </div>;
}

/** The signed-in person's Projects that use this package's layout, across their Spaces. */
export function StandaloneProjects({ pluginId }: { pluginId: string }) {
  const found = declared(pluginId);
  // `declared` builds a new object on each render; the read depends only on whether there is one.
  const available = Boolean(found);
  const { t } = useAppTranslation();
  const { userId, spaces, spacesLoading } = useSpace();
  const [listed, setListed] = useState<{ key: string; projects: Project[]; failed: boolean } | null>(null);
  useEffect(() => registerInMemoryResidue(() => setListed(null)), []);
  const key = `${userId}:${spaces.map(space => space.id).join()}`;
  useEffect(() => {
    if (spacesLoading || !available) return;
    const controller = new AbortController(), epoch = sessionEpoch();
    void Promise.allSettled(spaces.map(space => loadAllPages<Project>((limit, offset) =>
      projectsApi.list({ status: 'active', limit, offset }, { spaceId: space.id, signal: controller.signal })))).then(results => {
      if (controller.signal.aborted || epoch !== sessionEpoch()) return;
      const projects = results.flatMap(result => result.status === 'fulfilled' ? result.value : [])
        .filter(project => project.overview_template === pluginId && project.current_user_can_read !== false);
      setListed({ key, projects, failed: results.some(result => result.status === 'rejected') });
    });
    return () => controller.abort();
  }, [key, spaces, spacesLoading, available, pluginId]);
  if (!found) return <Navigate to="/home" replace />;
  const { standalone } = found;
  const current = listed?.key === key ? listed : null;
  const spaceName = (id: string) => spaces.find(space => space.id === id)?.name;
  return <Frame home={`/${standalone.path}`} title={t(standalone.title)}>
    <section className="space-y-3 p-4" aria-labelledby="standalone-projects">
      <h1 id="standalone-projects" className="text-xl font-semibold">{t('plugin_ui.standalone.projects_title')}</h1>
      {!current && <p role="status" className="text-sm text-muted-foreground">{t('plugin_ui.standalone.loading')}</p>}
      {current?.failed && <p role="alert" className="text-sm text-destructive">{t('plugin_ui.standalone.projects_failed')}</p>}
      {current && !current.failed && !current.projects.length && <p className="text-sm text-muted-foreground">{t('plugin_ui.standalone.projects_empty')}</p>}
      {!!current?.projects.length && <ul className="space-y-2">
        {current.projects.map(project => <li key={project.id}>
          <Link to={workspacePath(standalone.path, project.space_id, project.id, standalone.home)}
            className="block rounded-lg border border-border bg-card p-3 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <span className="block break-words text-sm font-medium">{project.name}</span>
            {spaces.length > 1 && spaceName(project.space_id) && <span className="block text-xs text-muted-foreground">{spaceName(project.space_id)}</span>}
          </Link>
        </li>)}
      </ul>}
    </section>
  </Frame>;
}

interface WorkspaceOutlet {
  /** Only while the slot shows its view; the page's own heading waits for it like the frame does. */
  project: Project | null;
  pluginLayout: ReturnType<typeof useProjectPluginLayout>;
  entryPath: (entry: string) => string;
  onAvailability: (available: boolean) => void;
}

/** One Project through the standalone entry; the Project route's params are `spaceId` and `projectId`. */
export function StandaloneWorkspace({ pluginId }: { pluginId: string }) {
  const found = declared(pluginId);
  const { spaceId = '', projectId = '' } = useParams();
  const { search } = useLocation();
  if (!found) return <Navigate to="/home" replace />;
  const home = <Navigate to={{ pathname: workspacePath(found.standalone.path, spaceId, projectId, found.standalone.home), search }} replace />;
  return <Routes>
    <Route element={<WorkspaceFrame pluginId={pluginId} />}>
      <Route index element={home} />
      <Route path=":entryId" element={<WorkspaceEntry pluginId={pluginId} home={home} />} />
    </Route>
    <Route path="*" element={home} />
  </Routes>;
}

function WorkspaceFrame({ pluginId }: { pluginId: string }) {
  const { bundle, layout, standalone } = declared(pluginId)!;
  const { t } = useAppTranslation();
  const { spaceId = '', projectId = '', '*': rest = '' } = useParams();
  const entryId = rest.split('/')[0] ?? '';
  const { pathname, search } = useLocation();
  const { userId } = useSpace();
  const scope = `${userId}:${spaceId}:${projectId}`;
  const [loaded, setLoaded] = useState<{ scope: string; project: Project | null } | null>(null);
  // Whether the slot shows its view: it rechecks enablement, the binding and the Project read
  // (focus, poll, events, refused reads), and the frame's Project chrome follows its answer.
  const [shown, setShown] = useState<{ scope: string; available: boolean } | null>(null);
  useEffect(() => registerInMemoryResidue(() => { setLoaded(null); setShown(null); }), []);
  const onAvailability = useCallback((available: boolean) => setShown(current =>
    current?.scope === scope && current.available === available ? current : { scope, available }), [scope]);
  // Read again on each move inside the entry, as the Project layout does, so a lost read hides the frame.
  useEffect(() => {
    const controller = new AbortController(), epoch = sessionEpoch();
    projectsApi.get(projectId, { spaceId, signal: controller.signal }).then(project => {
      if (!controller.signal.aborted && epoch === sessionEpoch()) setLoaded({ scope, project: project.current_user_can_read === false ? null : project });
    }, () => {
      if (!controller.signal.aborted && epoch === sessionEpoch()) setLoaded({ scope, project: null });
    });
    return () => controller.abort();
  }, [scope, spaceId, projectId, pathname]);
  const readable = loaded?.scope === scope ? loaded.project : null;
  const pluginLayout = useProjectPluginLayout(readable ? projectId : null, readable?.overview_template ?? null);
  const project = shown?.scope === scope && shown.available ? readable : null;
  const entryPath = useCallback((entry: string) => workspacePath(standalone.path, spaceId, projectId, entry), [standalone.path, spaceId, projectId]);
  const full = project && (entryId === layout.overview
    ? spacePath(spaceId, `/projects/${encodeURIComponent(projectId)}`)
    : projectPluginEntryPath(spaceId, projectId, pluginId, entryId));
  const areaEntries = pluginFrontendEntries(bundle.manifest).filter(entry => entry.placements.includes('project.area')).map(entry => entry.entry_id);
  const navigation = layout.primary.filter(item => areaEntries.includes(item.entry));
  return <Frame home={`/${standalone.path}`} title={t(standalone.title)} project={project?.name}
    action={full && <Button asChild size="sm" variant="outline"><Link to={{ pathname: full, search }}>{t('plugin_ui.standalone.open_full')}</Link></Button>}
    navigation={project && <nav aria-label={t('plugin_ui.standalone.navigation')} className="mx-auto flex max-w-5xl gap-1 overflow-x-auto px-4 pb-2">
      {standalone.home === layout.overview && <NavLink to={entryPath(layout.overview)} className={({ isActive }) => projectNavClass(isActive, 'shrink-0 whitespace-nowrap')}>
        <LayoutDashboard className="size-4 shrink-0" aria-hidden />{t(layout.overviewLabel)}
      </NavLink>}
      {navigation.map(item => <ProjectPluginNavLink key={item.entry} pluginId={pluginId} entryId={item.entry} icon={layoutIcon(item.icon)} to={entryPath(item.entry)} onNavigate={() => {}}
        className="shrink-0 whitespace-nowrap" />)}
    </nav>}>
    <Outlet context={{ project, pluginLayout, entryPath, onAvailability } satisfies WorkspaceOutlet} />
  </Frame>;
}

function WorkspaceEntry({ pluginId, home }: { pluginId: string; home: ReactNode }) {
  const { bundle } = declared(pluginId)!;
  const { t } = useAppTranslation();
  const { entryId = '' } = useParams();
  const { project, entryPath, onAvailability } = useOutletContext<WorkspaceOutlet>();
  if (entryId === bundle.projectLayout?.overview && entryId === bundle.projectLayout?.standalone?.home) return <div className="space-y-6 p-4 pb-12 md:py-6" data-plugin-page>
    {project && <ProjectPageHeading title={t(bundle.projectLayout.overviewLabel)} archived={project.status !== 'active'} />}
    <PluginSlot pluginId={pluginId} entryId={entryId} placement="project.overview.card" entryPath={entryPath} onAvailability={onAvailability} />
  </div>;
  if (!bundle.manifest.web?.entries.some(entry => entry.id === entryId && entry.placements.includes('project.area'))) return home;
  return <div data-plugin-page><PluginSlot pluginId={pluginId} entryId={entryId} placement="project.area" entryPath={entryPath} onAvailability={onAvailability} /></div>;
}
