import { useCallback, useEffect, useMemo, useState, useRef, type ReactNode } from 'react';
import { Link, useParams, useLocation, useNavigate, useOutletContext } from 'react-router-dom';
import { pluginFrontendEntries, type OfficialPluginListItem } from '@rainver/protocol';
import { pluginsApi, projectsApi, queryPluginOperation, callPluginOperation, queryOperation } from '../../api/client';
import { useSpace } from '../../contexts/SpaceContext';
import { useAppTranslation } from '../../i18n';
import { registerInMemoryResidue, sessionEpoch } from '../../lib/sessionResidue';
import { spacePath } from '../../core/navigation';
import ErrorBoundary from '../../core/ErrorBoundary';
import { isModuleLoadFailure, ModuleLoadFailurePanel } from '../../core/ModuleLoadFailure';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Textarea } from '../../components/ui/textarea';
import { Select } from '../../components/ui/select';
import { Badge } from '../../components/ui/badge';
import { formatDate, formatDateTime } from '../../i18n/format';
import { Card, CardHeader, CardTitle, CardContent } from '../../components/ui/card';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../../components/ui/tabs';
import { bundledPlugin, bundledOperationPlugins } from './manifestCatalog';
import type { PluginOps, PluginSlotComponent, PluginSlotContext } from './slotTypes';
import { ProjectGmailUpdates } from '../sources/gmail/ProjectGmailUpdates';
import { useProjectPluginReach } from './ProjectPluginNavigation';
import { onProjectPluginBindingsChanged } from './useProjectPluginBindings';
import { useProjectLiveRefresh } from '../../hooks/useProjectLiveRefresh';
import { onPluginStateChanged } from './pluginStateEvents';
import type { ProjectAreaOutletContext } from '../projects/ProjectAreaLayout';
import { projectTaskHref } from '../projects/taskHref';
import { projectDocuments } from './projectDocuments';
import { PluginAgentSetup } from './PluginAgentSetup';
type Placement = 'navigation' | 'project.area' | 'project.overview.card';
export function PluginSlot({
  pluginId,
  entryId,
  placement,
  fallback
}: {
  pluginId: string;
  entryId: string;
  placement?: Placement;
  fallback?: ReactNode;
}) {
  const layout = useOutletContext<Partial<ProjectAreaOutletContext> | null>()?.pluginLayout;
  const activeOverview = layout?.pluginId === pluginId ? layout.overview : undefined;
  const params = useParams(),
    {
      userId,
      activeSpaceId,
      preferredSpaceId
    } = useSpace(),
    {
      t, locale
    } = useAppTranslation();
  const spaceId = params.spaceId ?? activeSpaceId ?? preferredSpaceId ?? '',
    projectId = params.projectId ?? null;
  const surface = placement ?? (projectId ? 'project.area' : 'navigation');
  const scope = `${surface}:${userId}:${spaceId}:${projectId}:${pluginId}:${entryId}`;
  return <ScopedSlot key={scope} {...{
    activeOverview,
    spaceId,
    projectId,
    pluginId,
    entryId,
    scope,
    t, locale, fallback,
    placement: surface
  }} />;
}
function ScopedSlot({
  activeOverview,
  spaceId,
  projectId,
  pluginId,
  entryId,
  scope,
  t, locale, fallback,
  placement
}: {
  activeOverview?: string;
  spaceId: string;
  projectId: string | null;
  pluginId: string;
  entryId: string;
  scope: string;
  t: (key: string, options?: Record<string, unknown>) => string;
  placement: Placement;
  locale: string;
  fallback?: ReactNode;
}) {
  const bundle = bundledPlugin(pluginId),
    entry = bundle?.manifest.web?.entries.find(e => e.id === entryId);
  const lifetime = useRef({
    active: true,
    generation: 0,
    controller: new AbortController()
  });
  useEffect(() => {
    const value = lifetime.current;
    value.active = true;
    if (value.controller.signal.aborted) value.controller = new AbortController();
    return () => {
      value.active = false;
      ++value.generation;
      value.controller.abort();
    };
  }, []);
  const [state, setState] = useState<'loading' | 'enabled' | 'disabled' | 'error' | 'module-error'>('loading');
  const [View, setView] = useState<PluginSlotComponent | null>(null),
    [version, setVersion] = useState(0);
  const [catalog, setCatalog] = useState<OfficialPluginListItem | null>(null);
  const [projectCanWrite, setProjectCanWrite] = useState<boolean>();
  const denied = useCallback(() => {
    ++lifetime.current.generation;
    lifetime.current.controller.abort();
    setView(null);
    setCatalog(null);
    setState('disabled');
  }, []);
  useEffect(() => registerInMemoryResidue(denied), [denied]);
  useEffect(() => {
    const epoch = sessionEpoch();
    let activeRead: AbortController | undefined;
    let sequence = 0,
      live = true;
    const refresh = async () => {
      const current = ++sequence;
      activeRead?.abort();
      const controller = new AbortController();
      activeRead = controller;
      try {
        if (!bundle || !entry || !entry.placements.includes(placement) || !spaceId) throw new Error('Unavailable bundled view');
        // A Project-level package renders only inside a Project whose binding is effective for this person.
        const projectBound = bundle.manifest.project_binding === 'required';
        if (projectBound && !projectId) throw new Error('Project-bound view outside a Project');
        const [{
          items
        }, project, binding] = await Promise.all([pluginsApi.list({
          spaceId,
          signal: controller.signal
        }), projectId ? projectsApi.get(projectId, {
          spaceId,
          signal: controller.signal
        }) : Promise.resolve(null), projectBound ? queryOperation('official_plugin.project_binding.list', {
          project_id: projectId!
        }, {
          spaceId,
          signal: controller.signal
        }) : Promise.resolve(null)]);
        if (!live || epoch !== sessionEpoch() || current !== sequence) return;
        const item = items.find(i => i.descriptor.id === pluginId);
        const bound = !projectBound || !!binding && 'status' in binding && binding.status === 'succeeded' && binding.data.items.some(i => i.plugin_id === pluginId && i.effective);
        if (project?.current_user_can_read === false || !item?.effective.enabled || !bound) {
          denied();
          return;
        }
        if (item.descriptor.version !== bundle.manifest.version || JSON.stringify(item.descriptor.frontend_entries) !== JSON.stringify(pluginFrontendEntries(bundle.manifest))) throw new Error('Bundled view contract mismatch');
        const components = (await bundle.load()).default;
        if (Object.keys(components).sort().join() !== bundle.manifest.web?.entries.map(e => e.id).sort().join() || !components[entryId]) throw new Error('Declared/registered view mismatch');
        if (!live || epoch !== sessionEpoch() || current !== sequence) return;
        if (lifetime.current.controller.signal.aborted) lifetime.current.controller = new AbortController();
        setCatalog(item);
        setProjectCanWrite(project?.current_user_can_write);
        setView(() => components[entryId]!);
        setState('enabled');
      } catch (error) {
        if (!live || epoch !== sessionEpoch() || current !== sequence) return;
        ++lifetime.current.generation;
        lifetime.current.controller.abort();
        setCatalog(null);
        setView(null);
        setState([401, 403, 404].includes(Number((error as {
          status?: number;
        }).status)) ? 'disabled' : isModuleLoadFailure(error) ? 'module-error' : 'error');
      }
    };
    ++lifetime.current.generation;
    void refresh();
    const focus = () => void refresh();
    window.addEventListener('focus', focus);
    // A slot mounted on its own (a Project plugin route) follows a binding change in this tab at once, not on the next poll.
    const unsubscribeBinding = projectId && bundle?.manifest.project_binding === 'required' ? onProjectPluginBindingsChanged(projectId, focus) : () => {};
    // An enable/disable on the Plugins page in this tab is followed at once too.
    const unsubscribeState = onPluginStateChanged(focus);
    const unsubscribe = () => { unsubscribeBinding(); unsubscribeState(); };
    const timer = window.setInterval(focus, 30000);
    return () => {
      live = false;
      activeRead?.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', focus);
      unsubscribe();
    };
  }, [scope, version, bundle, entry, spaceId, projectId, pluginId, entryId, denied]);
  const [projectRevision, setProjectRevision] = useState(0);
  useProjectLiveRefresh(projectId ?? '', () => setProjectRevision(revision => revision + 1), state === 'enabled');
  const { search } = useLocation();
  const navigate = useNavigate();
  const loadProjectTasks = useCallback(async () => {
    if (!projectId || placement !== 'project.overview.card' || bundle?.projectLayout?.overview !== entryId || state !== 'enabled') throw new Error('Project Board unavailable');
    const life = lifetime.current;
    const generation = life.generation, epoch = sessionEpoch();
    try {
      const board = await projectsApi.getBoard(projectId, { spaceId, signal: life.controller.signal });
      if (!life.active || life.generation !== generation || epoch !== sessionEpoch()) throw new DOMException('Expired view', 'AbortError');
      return board.cards;
    } catch (error) {
      if (life.active && life.generation === generation && epoch === sessionEpoch() &&
        [401, 403, 404].includes(Number((error as {status?: number}).status))) denied();
      throw error;
    }
  }, [projectId, placement, bundle, entryId, state, spaceId, denied]);
  const ctx = useMemo<PluginSlotContext>(() => {
    const epoch = sessionEpoch(),
      bindingGeneration = lifetime.current.generation;
    const projectAccess = async (write = false) => {
      const life = lifetime.current;
      const assertCurrent = () => {
        if (!life.active || bindingGeneration !== life.generation || epoch !== sessionEpoch() || life.controller.signal.aborted) {
          throw new DOMException('Expired view', 'AbortError');
        }
      };
      assertCurrent();
      if (!projectId || state !== 'enabled') throw new Error('Project unavailable');
      const options = { spaceId, signal: life.controller.signal };
      const project = await projectsApi.get(projectId, options);
      assertCurrent();
      if (project.current_user_can_read === false) {
        denied();
        throw new Error('Project access revoked');
      }
      if (write && project.current_user_can_write !== true) throw new Error('Project write unavailable');
      return options;
    };
    const invoke = async (kind: 'query' | 'command', id: Parameters<PluginOps['query']>[0], input: unknown, key?: string) => {
      const life = lifetime.current,
        generation = life.generation;
      if (!life.active || bindingGeneration !== life.generation || epoch !== sessionEpoch()) throw new DOMException('Expired view', 'AbortError');
      if (life.controller.signal.aborted) life.controller = new AbortController();
      const controller = life.controller;
      const operation = bundle?.manifest.operations.find(o => o.id === id && o.kind === kind);
      if (!operation || state !== 'enabled' || !catalog) throw new Error('Undeclared or disabled operation');
      const parsed = operation.input_schema.parse(input);
      try {
        if (projectId) {
          const project = await projectsApi.get(projectId, {
            spaceId,
            signal: controller.signal
          });
          if (project.current_user_can_read === false) {
            denied();
            throw new Error('Project access revoked');
          }
          setProjectCanWrite(project.current_user_can_write);
        }
        if (!life.active || bindingGeneration !== life.generation || epoch !== sessionEpoch()) throw new DOMException('Expired view', 'AbortError');
        const result = kind === 'query' ? await queryPluginOperation(id, parsed, {
          spaceId,
          signal: controller.signal
        }) : await callPluginOperation(id, parsed, key!, {
          spaceId,
          signal: controller.signal
        });
        if (!life.active || generation !== life.generation || epoch !== sessionEpoch()) throw new DOMException('Obsolete session', 'AbortError');
        if ('status' in result && result.status === 'succeeded') operation.output_schema.parse(result.data);
        return result;
      } catch (error) {
        if ([401, 403, 404].includes(Number((error as {
          status?: number;
        }).status))) denied();
        throw error;
      }
    };
    const areaPath = (target: string) => projectId && bundle?.manifest.web?.entries.some(
      entry => entry.id === target && entry.placements.includes('project.area'),
    ) ? spacePath(spaceId, `/projects/${encodeURIComponent(projectId)}/plugins/${encodeURIComponent(pluginId)}/${encodeURIComponent(target)}`) : null;
    const navigateEntry = (target: string, targetSearch?: string) => {
      const pathname = areaPath(target);
      if (pathname) navigate({ pathname, search: targetSearch });
    };
    const documents = projectId && placement === 'project.area' && entry?.project_documents
      ? projectDocuments(projectId, projectAccess) : undefined;
    return {
      spaceId,
      projectId,
      projectCanWrite,
      projectRevision,
      ops: {
        query: ((id, input) => invoke('query', id, input)) as PluginOps['query'],
        command: ((id, input, key) => invoke('command', id, input, key)) as PluginOps['command']
      },
      ui: {
        Button,
        Input,
        Textarea,
        Select,
        Badge,
        Card,
        CardHeader,
        CardTitle,
        CardContent,
        Tabs,
        TabsList,
        TabsTrigger,
        TabsContent,
        t, locale,
        // A stored calendar day stays that day in every time zone.
        formatDay: day => formatDate(`${day}T00:00:00Z`, { timeZone: 'UTC' }),
        ProposalLink: ({
          id
        }) => <Button className="max-md:min-h-[44px]" asChild variant="outline" size="sm"><Link to={spacePath(spaceId, `/proposals/${encodeURIComponent(id)}`)}>{t('plugin_ui.review')}</Link></Button>,
        projectDocuments: documents?.notes,
        projectMaterialFiles: entry?.project_documents === 'materials' ? documents?.files : undefined,
        ProjectFilesLink: ({ folderId, path, children }) => {
          if (!projectId) return null;
          const params = new URLSearchParams();
          if (folderId) params.set('folder', folderId);
          if (path) params.set('path', path);
          return <Button asChild size="sm" variant="outline" className="max-md:min-h-[44px]">
            <Link to={{ pathname: spacePath(spaceId, `/projects/${encodeURIComponent(projectId)}/files`), search: params.toString() }}>{children}</Link>
          </Button>;
        },
        NoteLink: ({
          noteId,
          children
        }) => <Button className="max-md:min-h-[44px]" asChild variant="outline" size="sm"><Link to={spacePath(spaceId, `/knowledge/notes/${encodeURIComponent(noteId)}`)}>{children}</Link></Button>,
        loadProjectTasks,
        formatInstant: formatDateTime,
        TaskLink: ({ id, children }) => <Link className="inline-flex items-center max-md:min-h-[44px] underline-offset-4 hover:underline focus-visible:underline" to={spacePath(spaceId, projectTaskHref(projectId ?? '', id))}>{children}</Link>,
        hasProjectOverview: Boolean(activeOverview),
        renderAgentSetup: shortcut => projectId && <PluginAgentSetup
          pluginId={pluginId}
          projectId={projectId}
          canWrite={projectCanWrite}
          searchShortcut={shortcut && { ...shortcut, revision: projectRevision, onSetup: () => activeOverview ? navigate(spacePath(spaceId, `/projects/${encodeURIComponent(projectId)}`)) : navigateEntry(shortcut.setupEntry) }}
        />,
        navigateEntry,
        entrySearch: search,
        setEntrySearch: value => navigate({search: value}),
        EntryLink: ({
          entry: target, search: targetSearch, action,
          children
        }) => {
          const pathname = areaPath(target);
          if (!pathname) return null;
          const to = { pathname, search: targetSearch };
          return action
            ? <Button asChild size="sm" variant="secondary" className="max-md:min-h-[44px]"><Link to={to}>{children}</Link></Button>
            : <Link className="inline-flex max-md:min-h-[44px] items-center hover:underline focus-visible:underline underline-offset-4" to={to}>{children}</Link>;
        }
      }
    };
  }, [bundle, state, catalog, spaceId, projectId, projectCanWrite, projectRevision, pluginId, t, locale, denied, search, navigate, loadProjectTasks, placement, activeOverview, entry?.project_documents]);
  const { t: translate } = useAppTranslation();
  if (state === 'disabled' && fallback) return <>{fallback}</>;
  const title = entry ? translate(`modules.plugin.${pluginId}.${entry.id}`, { defaultValue: entry.title }) : t('plugin_ui.title');
  const retry = () => setVersion(value => value + 1);
  const failure = (onRetry: () => void) => <>
    <Card><CardContent className="space-y-3">
      <p role="alert">{t('plugin_ui.error')}</p>
      <Button className="max-md:min-h-[44px]" variant="outline" onClick={onRetry}>{t('plugin_ui.retry')}</Button>
    </CardContent></Card>
    {fallback}
  </>;
  const gmail = bundle?.projectLayout?.gmailUpdates;
  return <section className={placement === 'project.overview.card' ? 'space-y-3' : 'p-4 space-y-3'} aria-label={title}>
    <h2 className={placement === 'project.overview.card' ? 'sr-only' : 'text-xl font-semibold'}>{title}</h2>
    {state === 'loading' && <p role="status" className="text-sm text-muted-foreground">{t('plugin_ui.loading')}</p>}
    {state === 'disabled' && <p role="status" className="text-sm text-muted-foreground">{t('plugin_ui.disabled')}</p>}
    {state === 'error' && failure(retry)}
    {state === 'module-error' && <><ModuleLoadFailurePanel />{fallback}</>}
    {state === 'enabled' && View && <ErrorBoundary key={`${scope}:${version}`} fallback={failure}>
      {placement === 'project.area' && projectId && !bundle?.projectLayout &&
        <PluginAgentSetup pluginId={pluginId} projectId={projectId} canWrite={projectCanWrite} />}
      {placement === 'project.area' && projectId && gmail?.entry === entryId &&
        !new URLSearchParams(search).get(gmail.detailParam) &&
        <ProjectGmailUpdates projectId={projectId} spaceId={spaceId} scopeKey={scope} />}
      <View ctx={ctx} />
    </ErrorBoundary>}
  </section>;
}
export function ProjectPluginPage() {
  const {
    pluginId = '',
    entryId = ''
  } = useParams();
  return <div data-plugin-page><PluginSlot {...{
      pluginId,
      entryId
    }} /></div>;
}
function EnabledProjectPluginSlots({
  placement
}: {
  placement: 'project.area' | 'project.overview.card';
}) {
  const {
    projectId = null
  } = useParams();
  const reaches = useProjectPluginReach(projectId);
  return <>{bundledOperationPlugins.filter(p => reaches(p.manifest)).flatMap(p => p.manifest.web?.entries.filter(e => e.placements.includes(placement) && e.id !== p.projectLayout?.overview).map(e => <PluginSlot key={`${p.manifest.id}:${e.id}`} pluginId={p.manifest.id} entryId={e.id} placement={placement} />) ?? [])}</>;
}
export function ProjectPluginSlots({
  placement
}: {
  placement: 'project.area' | 'project.overview.card';
}) {
  if (!bundledOperationPlugins.some(p => p.manifest.web?.entries.some(e => e.placements.includes(placement)))) return null;
  // A failing plugin contribution never takes the core Project surface down with it.
  return <ErrorBoundary fallback={() => null}><EnabledProjectPluginSlots placement={placement} /></ErrorBoundary>;
}
