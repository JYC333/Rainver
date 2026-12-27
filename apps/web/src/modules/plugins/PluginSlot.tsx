import { ArrowLeft } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, useRef, type ReactNode } from 'react';
import { Link, useParams, useLocation, useNavigate, useOutletContext } from 'react-router-dom';
import { pluginFrontendEntries, type OfficialPluginListItem } from '@rainver/protocol';
import { activityApi, pluginsApi, projectsApi, queryPluginOperation, callPluginOperation } from '../../api/client';
import { useSpace } from '../../contexts/SpaceContext';
import { useAppTranslation } from '../../i18n';
import { registerInMemoryResidue, sessionEpoch } from '../../lib/sessionResidue';
import { calendarSpaceAvailable, spacePath } from '../../core/navigation';
import { notifyReviewAttentionChanged } from '../../core/reviewAttention';
import { mergeAbortSignals } from '../../lib/mergeAbortSignals';
import { commandReceipt } from '../../api/operations';
import ErrorBoundary from '../../core/ErrorBoundary';
import { isModuleLoadFailure, ModuleLoadFailurePanel } from '../../core/ModuleLoadFailure';
import { Button } from '../../components/ui/button';
import { FileCover } from '../../components/file/FileCover';
import { Input } from '../../components/ui/input';
import { Textarea } from '../../components/ui/textarea';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog';
import { DatePicker } from '../../components/ui/date-picker';
import { Select } from '../../components/ui/select';
import { Badge } from '../../components/ui/badge';
import { formatDate, formatDateTime } from '../../i18n/format';
import { scheduleRuleText } from '../../i18n/scheduleRuleText';
import { Card, CardHeader, CardTitle, CardContent } from '../../components/ui/card';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../../components/ui/tabs';
import { bundledPlugin, bundledOperationPlugins } from './manifestCatalog';
import type { PluginOps, PluginSlotComponent, PluginSlotContext } from './slotTypes';
import { ProjectGmailUpdates } from '../sources/gmail/ProjectGmailUpdates';
import { useProjectPluginReach } from './ProjectPluginNavigation';
import { onProjectPluginBindingsChanged, readProjectPluginBindings } from './useProjectPluginBindings';
import { useProjectLiveRefresh } from '../../hooks/useProjectLiveRefresh';
import { onPluginStateChanged } from './pluginStateEvents';
import type { ProjectAreaOutletContext } from '../projects/ProjectAreaLayout';
import { ScheduleRow, WorkDisclosure, WorkList, WorkRow, WorkSection } from '../projects/overview/WorkList';
import { projectTaskHref } from '../projects/taskHref';
import { projectDocuments, textUploadState } from './projectDocuments';
import { PluginAgentSetup } from './PluginAgentSetup';
import { PluginProjectReading } from '../projects/reading/PluginProjectReading';
import { onTabReturn } from '../../lib/tabReturn';
type Placement = 'navigation' | 'project.area' | 'project.overview.card';
export function PluginSlot({
  pluginId,
  entryId,
  placement,
  fallback,
  entryPath,
  onAvailability
}: {
  pluginId: string;
  entryId: string;
  placement?: Placement;
  fallback?: ReactNode;
  /**
   * Where this package's own `project.area` entries open; the Project's plugin routes by default.
   * A slot given one is outside the Project (the standalone entry), where there is no Project
   * chat panel, so it offers no assistant setup or shortcut.
   */
  entryPath?: (entry: string) => string;
  /** Told when the slot shows its view (true) or its disabled state (false). */
  onAvailability?: (available: boolean) => void;
}) {
  const layout = useOutletContext<Partial<ProjectAreaOutletContext> | null>()?.pluginLayout;
  const activeOverview = layout?.pluginId === pluginId ? layout.overview : undefined;
  const params = useParams(),
    {
      userId,
      activeSpaceId,
      preferredSpaceId,
      spaces
    } = useSpace(),
    {
      t, locale
    } = useAppTranslation();
  const spaceId = params.spaceId ?? activeSpaceId ?? preferredSpaceId ?? '',
    projectId = params.projectId ?? null;
  const surface = placement ?? (projectId ? 'project.area' : 'navigation');
  const scope = `${surface}:${userId}:${spaceId}:${projectId}:${pluginId}:${entryId}`;
  // The Calendar's own Space gate; the Calendar page rechecks membership when opened.
  const calendarAvailable = spaces?.some(space => space.id === spaceId && calendarSpaceAvailable(space)) ?? false;
  return <ScopedSlot key={scope} {...{
    activeOverview, calendarAvailable,
    userId, spaceId,
    projectId,
    pluginId,
    entryId,
    scope,
    t, locale, fallback, entryPath, onAvailability,
    placement: surface
  }} />;
}
function ScopedSlot({
  activeOverview, calendarAvailable,
  userId, spaceId,
  projectId,
  pluginId,
  entryId,
  scope,
  t, locale, fallback, entryPath, onAvailability,
  placement
}: {
  entryPath?: (entry: string) => string;
  onAvailability?: (available: boolean) => void;
  activeOverview?: string;
  calendarAvailable: boolean;
  userId?: string | null;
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
  // Retain an unsent editor only across transient catalog failures in this
  // keyed slot. Access loss, account changes and navigation drop the draft.
  const overviewDraft = useRef<unknown>(undefined);
  const denied = useCallback(() => {
    overviewDraft.current = undefined;
    ++lifetime.current.generation;
    lifetime.current.controller.abort();
    setView(null);
    setCatalog(null);
    setState('disabled');
  }, []);
  useEffect(() => registerInMemoryResidue(denied), [denied]);
  useEffect(() => {
    if (state === 'enabled' || state === 'disabled') onAvailability?.(state === 'enabled');
  }, [state, onAvailability]);
  useEffect(() => {
    const epoch = sessionEpoch();
    let activeRead: AbortController | undefined;
    let sequence = 0,
      live = true;
    const refresh = async (event?: Event) => {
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
        }) : Promise.resolve(null), projectBound ? readProjectPluginBindings(projectId!, spaceId, userId, controller.signal, event) : Promise.resolve(null)]);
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
        if ([401,403,404].includes(Number((error as {status?:number}).status))) return denied();
        ++lifetime.current.generation;
        lifetime.current.controller.abort();
        setCatalog(null);
        setView(null);
        setState(isModuleLoadFailure(error) ? 'module-error' : 'error');
      }
    };
    ++lifetime.current.generation;
    void refresh();
    const focus = (event?: Event) => void refresh(event);
    const stopReturn = onTabReturn(() => void refresh());
    // A slot mounted on its own (a Project plugin route) follows a binding change in this tab at once, not on the next poll.
    const unsubscribeBinding = projectId && bundle?.manifest.project_binding === 'required' ? onProjectPluginBindingsChanged(projectId, focus) : () => {};
    // An enable/disable on the Plugins page in this tab is followed at once too.
    const unsubscribeState = onPluginStateChanged(focus);
    const unsubscribe = () => { unsubscribeBinding(); unsubscribeState(); };
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void refresh(); }, 30000);
    return () => {
      live = false;
      activeRead?.abort();
      window.clearInterval(timer);
      stopReturn();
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
  // A catalog refresh rebuilds the adapter while the same upload can still be retried.
  const stagedUploads = useMemo(textUploadState, [scope, lifetime.current.controller, state]);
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
    // The Project's own route for an entry: what Activity targets name.
    const projectAreaPath = (target: string) => projectId && bundle?.manifest.web?.entries.some(
      entry => entry.id === target && entry.placements.includes('project.area'),
    ) ? spacePath(spaceId, `/projects/${encodeURIComponent(projectId)}/plugins/${encodeURIComponent(pluginId)}/${encodeURIComponent(target)}`) : null;
    const areaPath = (target: string) => {
      const path = projectAreaPath(target);
      return path && (entryPath?.(target) ?? path);
    };
    const navigateEntry = (target: string, targetSearch?: string) => {
      const pathname = areaPath(target);
      if (pathname) navigate({ pathname, search: targetSearch });
    };
    const openFile = (path: string) => navigate({
      pathname: spacePath(spaceId, path),
      search: new URLSearchParams({ project_id: projectId!, returnTo: window.location.pathname + window.location.search }).toString(),
    });
    const documents = projectId && placement === 'project.area' && entry?.project_documents
      ? projectDocuments(projectId, stagedUploads, projectAccess, {
        document: artifactId => openFile(`/artifacts/${encodeURIComponent(artifactId)}`),
        upload: uploadId => openFile(`/artifacts/uploads/${encodeURIComponent(uploadId)}`),
      }) : undefined;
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
        FileCover,
        Input,
        Textarea,
        Select,
        DatePicker,
        Dialog,
        DialogContent,
        DialogTitle,
        DialogDescription,
        Badge,
        Card,
        CardHeader,
        CardTitle,
        CardContent,
        Tabs,
        TabsList,
        TabsTrigger,
        TabsContent,
        WorkSection, WorkList, WorkRow, ScheduleRow, WorkDisclosure,
        t, locale,
        // A stored calendar day stays that day in every time zone.
        formatDay: day => formatDate(`${day}T00:00:00Z`, { timeZone: 'UTC' }),
        formatSchedule: spec => scheduleRuleText(spec, t),
        ProposalLink: ({
          id
        }) => <Button className="max-md:min-h-[44px]" asChild variant="outline" size="sm"><Link to={spacePath(spaceId, `/proposals/${encodeURIComponent(id)}`)}>{t('plugin_ui.review')}</Link></Button>,
        projectDocuments: documents?.notes,
        projectMaterialFiles: entry?.project_documents === 'materials' ? documents?.files : undefined,
        // A stable component (state survives address changes); only on the Materials entry of a Project.
        ProjectReading: documents && entry?.project_documents === 'materials' ? PluginProjectReading : undefined,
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
        overviewDraft: placement === 'project.overview.card' ? overviewDraft : undefined,
        completeProjectTask: projectId && placement === 'project.overview.card' && projectCanWrite ? async id => {
          const options = await projectAccess(true);
          const cards = await loadProjectTasks();
          if (!cards.some(card => card.id === id)) throw new Error('Unavailable task');
          await commandReceipt('task.set_status',{task_id:id,status:'done'},crypto.randomUUID(),options);
        } : undefined,
        loadReminders: projectId && placement === 'project.overview.card' && bundle?.projectLayout?.gmailUpdates ? async () => {
          const options = await projectAccess();
          const rows = await activityApi.list({project_id:projectId,status:'raw',source_type:'operational_alert',limit:100},options);
          const board = projectAreaPath(bundle.projectLayout!.gmailUpdates!.entry);
          const opportunities = projectAreaPath('opportunities');
          return rows.flatMap(row => {
            const kind = row.metadata_json?.alert_kind;
            if (!row.target_path || row.project_id !== projectId ||
              (kind !== 'phd_application_reminder' && kind !== 'phd_opportunity_update')) return [];
            const target = spacePath(spaceId,row.target_path);
            const search = opportunities && target === opportunities ? '?view=search'
              : opportunities && target.startsWith(opportunities+'?batch=') ? target.slice(opportunities.length) : undefined;
            const related = search && row.metadata_json?.related_application_id;
            const application = board && target.startsWith(board+'?record=') ? new URLSearchParams(target.split('?')[1]).get('record')
              : typeof related === 'string' ? related : null;
            const task = row.source_task_id && target === spacePath(spaceId,`/projects/${projectId}/tasks/${row.source_task_id}`) ? row.source_task_id : null;
            if (!task && !application && !search) return [];
            const key = crypto.randomUUID();
            return [{id:row.id,title:row.title ?? '',at:row.updated_at,search,task,application,markRead:async () => {
              await commandReceipt('activity.archive',{activity_id:row.id},key,await projectAccess());
              notifyReviewAttentionChanged();
            }}];
          });
        } : undefined,
        formatInstant: formatDateTime,
        TaskLink: ({ id, className, children }) => <Link className={className ?? 'inline-flex items-center max-md:min-h-[44px] underline-offset-4 hover:underline focus-visible:underline'} to={spacePath(spaceId, projectTaskHref(projectId ?? '', id))}>{children}</Link>,
        // Inside the Project the navigation already has Updates; the standalone entry's does not.
        ProjectUpdatesLink: entryPath && placement === 'project.overview.card' && projectId ? () =>
          <Link className="inline-flex items-center max-md:min-h-[44px] hover:underline underline-offset-4"
            to={spacePath(spaceId, `/projects/${encodeURIComponent(projectId)}/updates`)}>{t('collab_ui.nav.updates')}</Link> : undefined,
        renderOverviewGmailNotice: placement === 'project.overview.card' && projectId && bundle?.projectLayout?.gmailUpdates ? () => {
          const href = areaPath(bundle.projectLayout!.gmailUpdates!.entry);
          return href && <ProjectGmailUpdates projectId={projectId} spaceId={spaceId} scopeKey={scope}
            overviewHref={`${href}#gmail-application-updates`} />;
        } : undefined,
        hasProjectOverview: Boolean(activeOverview),
        CalendarDayLink: !entryPath && placement === 'project.overview.card' && calendarAvailable ? ({ day, children }) =>
          <Link className="inline-flex items-center max-md:min-h-[44px] hover:underline focus-visible:underline underline-offset-4"
            to={{ pathname: spacePath(spaceId, '/calendar'), search: `?date=${encodeURIComponent(day)}` }}>{children}</Link> : undefined,
        renderAgentSetup: (shortcut, options) => projectId && !entryPath && <PluginAgentSetup
          pluginId={pluginId}
          projectId={projectId}
          canWrite={projectCanWrite}
          compact={options?.compact}
          searchShortcut={shortcut && { ...shortcut, revision: projectRevision, onSetup: () => activeOverview ? navigate(spacePath(spaceId, `/projects/${encodeURIComponent(projectId)}`)) : navigateEntry(shortcut.setupEntry) }}
        />,
        navigateEntry,
        captureViewAlerts: placement === 'project.area' && projectId ? async signal => {
          const path = projectAreaPath(entryId);
          if (!path) return async () => false;
          const options = { spaceId, signal: mergeAbortSignals(lifetime.current.controller.signal, signal) };
          // Activity resolves targets under the caller's live access. Freeze that server read
          // rather than comparing database timestamps with the browser clock.
          const records = await activityApi.list({
            project_id: projectId, status: 'raw', source_type: 'operational_alert', limit: 100,
          }, options);
          const pending = records.flatMap(record => {
            const target = record.target_path && spacePath(spaceId, record.target_path);
            const titles = record.content?.split('\n').map(title => title.trim()).filter(Boolean) ?? [];
            return record.source_type === 'operational_alert' && target?.startsWith(path + '?batch=') && titles.length
              ? [{ id: record.id, search: target.slice(path.length), titles, key: crypto.randomUUID() }] : [];
          });
          const archived = new Set<string>();
          return async isViewing => {
            const current = () => !options.signal?.aborted && epoch === sessionEpoch();
            const eligible = (record: typeof pending[number]) =>
              !archived.has(record.id) && isViewing(record.search, record.titles);
            const matching = pending.filter(eligible);
            if (!current() || !matching.length) return false;
            await projectAccess();
            if (!current()) return false;
            const results = await Promise.allSettled(matching.filter(eligible).map(async record => {
              await commandReceipt('activity.archive', {activity_id: record.id}, record.key, options);
              archived.add(record.id);
            }));
            if (results.some(result => result.status === 'fulfilled')) notifyReviewAttentionChanged();
            return results.some(result => result.status === 'rejected');
          };
        } : undefined,
        entrySearch: search,
        // A tab reports one click twice, on press and on focus, before the address reaches it
        // again; the second report must not leave Back an identical entry to step through.
        setEntrySearch: value => { if (value !== window.location.search) navigate({search: value}); },
        EntryLink: ({
          entry: target, search: targetSearch, action, className,
          children
        }) => {
          const pathname = areaPath(target);
          if (!pathname) return null;
          const to = { pathname, search: targetSearch };
          if (action === 'back') return <Button asChild size="icon" variant="ghost" className="max-md:size-11">
            <Link to={to} title={typeof children === 'string' ? children : undefined}>
              <ArrowLeft aria-hidden="true" />
              <span className="sr-only">{children}</span>
            </Link>
          </Button>;
          return action
            ? <Button asChild size="sm" variant="secondary" className="max-md:min-h-[44px]"><Link to={to}>{children}</Link></Button>
            : <Link className={className ?? 'inline-flex max-md:min-h-[44px] items-center hover:underline focus-visible:underline underline-offset-4'} to={to}>{children}</Link>;
        }
      }
    };
  }, [stagedUploads, bundle, state, catalog, calendarAvailable, spaceId, projectId, projectCanWrite, projectRevision, pluginId, t, locale, denied, search, navigate, loadProjectTasks, placement, activeOverview, entryId, entry?.project_documents, scope, entryPath]);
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
