import type { HistoryEntry } from '../../operationManifest';
import { HistoryChange } from './applicationHistory';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { deadlineDisplay, deadlineLabel, k, Notice, TaskStatusBadge, touch, useOperations, type Ctx, type NextTask } from './viewKit';
import { ApplicationDetail, NewApplication } from './applicationDetail';
import { ContactsTab } from './contactsTab';
import { MaterialBrowser } from './materialBrowser';
import { recordName, statusVariant, type Application, type Focus, type Open, type Tab } from './records';
import { Opportunities, OpportunitiesPreview } from './opportunitiesView';
import { verificationStatus, type Opportunity } from '../../discovery';
import { CLOSED_STATUSES } from '../../domain';

/**
 * Bundled views of the PhD Application package: one Project entry with four
 * tabs (institution applications by default, funding, the material library, contacts).
 * They use only the host's scoped operation port and shared controls; every read and
 * write is a declared operation through the Operation Core, exactly what an authorized
 * Agent calls.
 */
interface Summary {
  total: number; open: number; by_status: Record<string, number>; materials: { done: number; total: number }; funding: { total: number; open: number };
  recent_changes: HistoryEntry[];
  upcoming: { application_id: string; track: string; institution: string; program: string; kind: string; label: string | null; due_on: string; official_at?: string }[];
}
const TABS = ['programs', 'funding'] as const;
const entryFor = (tab: Tab) => tab === 'contacts' ? 'contacts' : tab === 'library' ? 'materials' : 'board';
type FundingFilter = 'all' | 'linked' | 'independent';

function entrySearch(tab: Tab, record?: string, history?: string) {
  const params = new URLSearchParams();
  if (tab === 'funding') params.set('tab', tab);
  if (record) params.set('record', record);
  if (history) params.set('history', history);
  return params.size ? '?' + params.toString() : '';
}

function Board({ ctx, area }: { ctx: Ctx; area?: 'library' | 'contacts' }) {
  const { ui } = ctx, { Tabs, TabsList, TabsTrigger, TabsContent, t } = ui;
  const params = new URLSearchParams(ui.entrySearch);
  const requestedTab = params.get('tab');
  const tab = area ?? TABS.find(value => value === requestedTab) ?? 'programs';
  const record = params.get('record');
  const detailStart = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (record) detailStart.current?.scrollIntoView({ block: 'start' });
  }, [record]);
  const setTab = (target: Tab) => ui.setEntrySearch(entrySearch(target));
  const [focus, setFocus] = useState<Focus | null>(null);
  const contact = params.get('contact');
  // Opening a linked record shows it in its own tab: the funding page and an application's detail read the same record.
  const open: Open = (target, how) => {
    setFocus(target === 'contacts' || how.createFor ? { tab: target, ...how, seq: (focus?.seq ?? 0) + 1 } : null);
    const search = target === 'contacts' && how.id ? `?contact=${encodeURIComponent(how.id)}` : entrySearch(target, how.id);
    if (entryFor(target) === entryFor(tab)) ui.setEntrySearch(search);
    else ui.navigateEntry(entryFor(target), search);
  };
  if (area === 'library') return <MaterialBrowser ctx={ctx} onOpen={open} />;
  if (area === 'contacts') return <ContactsTab key={contact} ctx={ctx} focus={contact} onOpen={open} />;
  if (record) return <div ref={detailStart} className="space-y-4 pb-24 md:pb-0">
    <ui.EntryLink entry="board" search={entrySearch(tab)}>{t(k('back_to_list'))}</ui.EntryLink>
    <ApplicationDetail key={record} ctx={ctx} applicationId={record} onOpen={open} />
  </div>;
  const mine = (target: Tab) => focus?.tab === target ? focus : null;
  return <div className="flex flex-col gap-4">
    {!ui.hasProjectOverview && ui.renderAgentSetup()}
    <p className="max-w-2xl text-sm text-muted-foreground">{t(k('area_hint'))}</p>
    <Tabs value={tab} onValueChange={v => setTab(v as Tab)} className="flex flex-col gap-4">
      <TabsList aria-label={t(k('tabs_label'))} className="h-auto max-w-full flex-wrap justify-start self-start">
        {TABS.map(id => <TabsTrigger key={id} value={id} className={touch}>{t(k(`tab.${id}`))}</TabsTrigger>)}
      </TabsList>
      <TabsContent value="programs" className="mt-0"><RecordList ctx={ctx} track="phd" focus={mine('programs')} onOpen={open} /></TabsContent>
      <TabsContent value="funding" className="mt-0"><RecordList ctx={ctx} track="funding" focus={mine('funding')} onOpen={open} /></TabsContent>
    </Tabs>
  </div>;
}

/**
 * Program applications grouped by institution (each program stays its own application),
 * or funding records filtered by whether they apply to a program application yet.
 */
function RecordList({ ctx, track, focus, onOpen }: { ctx: Ctx; track: 'phd' | 'funding'; focus: Focus | null; onOpen: Open }) {
  const { ui } = ctx, { Button, Badge, Card, CardContent, Select, t } = ui;
  const { query } = useOperations(ctx);
  const funding = track === 'funding';
  const [items, setItems] = useState<Application[] | null>(null), [programs, setPrograms] = useState<Application[]>([]), [failed, setFailed] = useState(false);
  const [archived, setArchived] = useState(false), [creating, setCreating] = useState<{ appliesTo: string[] } | null>(null);
  const [filter, setFilter] = useState<FundingFilter>('all');
  const load = useCallback(async () => {
    try {
      const [list, others] = await Promise.all([
        query<{ items: Application[] }>('application.list', { include_archived: true, track }),
        funding ? query<{ items: Application[] }>('application.list', { include_archived: true, track: 'phd' }) : Promise.resolve(null),
      ]);
      setItems(list.items); if (others) setPrograms(others.items); setFailed(false);
    } catch { setFailed(true); }
  }, [query, track, funding]);
  useEffect(() => { void load(); }, [load, ctx.projectRevision]);
  useEffect(() => {
    if (focus?.createFor) setCreating({ appliesTo: [focus.createFor] });
  }, [focus]);

  const byId = new Map(programs.map(p => [p.id, p]));
  const visible = (items ?? []).filter(a =>
    (archived || !a.archived) && (!funding || filter === 'all' || (filter === 'linked') === (a.applies_to.length > 0)));
  const groups: { name: string; rows: Application[] }[] = [];
  for (const a of visible) {
    const key = a.institution.trim().toLowerCase();
    const group = groups.find(g => g.name === key);
    if (group) group.rows.push(a); else groups.push({ name: key, rows: [a] });
  }
  const card = (a: Application) => <li key={a.id} id={`plugin-phd-application-record-${a.id}`}><Card className="mb-0 p-4"><CardContent className="space-y-3">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 space-y-1">
        <h3 className="break-words text-sm font-semibold">
          <ui.EntryLink entry="board" search={entrySearch(funding ? 'funding' : 'programs', a.id)}>{a.program}</ui.EntryLink>
        </h3>
        <p className="break-words text-xs text-muted-foreground">{funding ? [a.institution, a.intake].filter(Boolean).join(' · ') : [a.department, a.intake].filter(Boolean).join(' · ') || t(k('track_phd'))}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {a.archived && <Badge variant="outline">{t(k('archived'))}</Badge>}
        {a.submission && <Badge variant="secondary">{t(k(`submission.${a.submission}`))}</Badge>}
        <Badge variant={statusVariant(a.status)}>{t(k(`status.${a.status}`))}</Badge>
      </div>
    </div>
    <dl className="grid gap-2 text-sm sm:grid-cols-3">
      <div><dt className="text-xs text-muted-foreground">{t(k('next_deadline'))}</dt><dd>{a.next_deadline ? deadlineLabel(ui, a.next_deadline) : t(k('no_deadline'))}</dd></div>
      <div><dt className="text-xs text-muted-foreground">{t(k('materials'))}</dt><dd>{a.submission === 'automatic' ? t(k('no_checklist')) : t(k('materials_progress'), a.materials)}</dd></div>
      {funding ? <div><dt className="text-xs text-muted-foreground">{t(k('applies_to'))}</dt><dd className="break-words">{a.applies_to.length ? a.applies_to.map(id => byId.get(id)).filter(Boolean).map(p => recordName(p!)).join('; ') : t(k('independent'))}</dd></div>
        : <div><dt className="text-xs text-muted-foreground">{t(k('linked_funding'))}</dt><dd>{a.funding_ids.length}</dd></div>}
    </dl>
  </CardContent></Card></li>;

  return <div className="flex flex-col gap-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="max-w-2xl text-sm text-muted-foreground">{t(k(funding ? 'funding_hint' : 'programs_hint'))}</p>
      <div className="flex flex-wrap items-center gap-2">
        {funding && <Select size="sm" ariaLabel={t(k('funding_filter_label'))} value={filter} onChange={v => setFilter(v as FundingFilter)} options={(['all', 'linked', 'independent'] as const).map(v => ({ value: v, label: t(k(`funding_filter.${v}`)) }))} />}
        {ctx.projectCanWrite !== false && !creating && <Button className={touch} onClick={() => setCreating({ appliesTo: [] })}>{t(k(funding ? 'new_funding' : 'new'))}</Button>}
        <Button className={touch} variant="ghost" aria-pressed={archived} onClick={() => setArchived(v => !v)}>{archived ? t(k('hide_archived')) : t(k('show_archived'))}</Button>
      </div>
    </div>
    {ctx.projectCanWrite !== false && creating && <NewApplication key={creating.appliesTo.join()} ctx={ctx} track={track} programs={programs} appliesTo={creating.appliesTo} onCancel={() => setCreating(null)} onCreated={id => { onOpen(funding ? 'funding' : 'programs', { id }); }} />}
    {failed ? <div className="space-y-2"><Notice text={t(k('load_failed'))} tone="alert" /><Button className={touch} variant="outline" size="sm" onClick={() => void load()}>{t(k('retry'))}</Button></div>
      : items === null ? <p role="status" className="text-sm text-muted-foreground">{t(k('loading'))}</p>
      : visible.length === 0 ? <Card className="mb-0"><CardContent className="space-y-1"><p className="text-sm font-medium">{t(k(funding ? 'funding_empty' : 'empty'))}</p><p className="text-sm text-muted-foreground">{t(k(funding ? 'funding_empty_hint' : 'empty_hint'))}</p></CardContent></Card>
      : funding ? <ul className="space-y-3">{visible.map(card)}</ul>
      : <div className="space-y-5">{groups.map(g => <section key={g.name} className="space-y-2" aria-label={g.rows[0]!.institution}>
        <h3 className="flex flex-wrap items-baseline gap-2 text-sm font-semibold"><span className="break-words">{g.rows[0]!.institution}</span><span className="text-xs font-normal text-muted-foreground">{t(k('group_count'), { count: g.rows.length })}</span></h3>
        <ul className="space-y-3">{g.rows.map(card)}</ul>
      </section>)}</div>}
  </div>;
}

function SummaryCard({ ctx }: { ctx: Ctx }) {
  const { Button, Card, CardHeader, CardTitle, CardContent, EntryLink, TaskLink, renderAgentSetup, t, formatInstant, loadProjectTasks } = ctx.ui;
  const { query } = useOperations(ctx);
  const [retry, setRetry] = useState(0);
  const [summary, setSummary] = useState<Summary | null>();
  const [tasks, setTasks] = useState<NextTask[] | null>();
  const [opportunities, setOpportunities] = useState<Opportunity[] | null>();
  useEffect(() => {
    let active = true;
    void query<Summary>('application.summary', {}).then(value => { if (active) setSummary(value); }, () => { if (active) setSummary(null); });
    void loadProjectTasks().then(value => { if (active) setTasks(value); }, () => { if (active) setTasks(null); });
    void query<{items: Opportunity[]}>('opportunity.list', {}).then(value => { if (active) setOpportunities(value.items); }, () => { if (active) setOpportunities(null); });
    return () => { active = false; };
  }, [query, loadProjectTasks, ctx.projectRevision, retry]);
  const state = (value: unknown) => value === null ? <div className="space-y-2">
    <Notice tone="alert" text={t(k('overview_load_failed'))} />
    <Button className={touch} size="sm" variant="outline" onClick={() => setRetry(value => value + 1)}>{t(k('retry'))}</Button>
  </div> : <Notice text={t(k('overview_loading'))} />;
  const datedLabel = (date: string, label: string) => <span className="break-words">
    <span className="text-muted-foreground">{date}</span> · {label}
  </span>;
  const taskLink = (item: NextTask, label: ReactNode) => <span className="flex flex-wrap items-center gap-x-2">
    <TaskLink id={item.id}>{label}</TaskLink>
    <TaskStatusBadge ctx={ctx} status={item.status} />
  </span>;
  const activeTasks = tasks?.filter(item => item.status !== 'done' && item.status !== 'cancelled') ?? [];
  const due = [
    ...(summary?.upcoming ?? []).map((item, index) => {
      const deadline = deadlineDisplay(ctx.ui, item);
      return {
        key: `application:${index}`, timestamp: Date.parse(item.official_at ?? item.due_on),
        link: <EntryLink entry="board" search={entrySearch(item.track === 'funding' ? 'funding' : 'programs', item.application_id)}>
          {datedLabel(deadline.date, `${deadline.label} · ${item.institution} · ${item.program}`)}
        </EntryLink>,
      };
    }),
    ...activeTasks.flatMap(item => item.due_at ? [{
      key: item.id, timestamp: Date.parse(item.due_at),
      link: taskLink(item, datedLabel(formatInstant(item.due_at), item.title)),
    }] : []),
  ].sort((a, b) => a.timestamp - b.timestamp);
  const undated = activeTasks.filter(item => !item.due_at);
  const recent = opportunities?.filter(item => verificationStatus(item, Date.now()) !== 'closed').sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 3);
  return <div className="flex flex-col gap-4">
    {renderAgentSetup()}
    <Card className="mb-0"><CardHeader><CardTitle>{t(k('next_up'))}</CardTitle></CardHeader>
      <CardContent className="space-y-3">
        {(summary === null || tasks === null) ? state(null) : (summary === undefined || tasks === undefined) && state(undefined)}
        {summary && tasks && due.length === 0 && <Notice text={t(k('no_upcoming'))} />}
        {due.length > 0 && <ul className="space-y-1 text-sm">{due.slice(0, 8).map(item => <li key={item.key} className="break-words">
          {item.link}
        </li>)}</ul>}
        {tasks && <>
          <h4 className="text-sm font-medium">{t(k('undated_tasks'))}</h4>
          {undated.length ? <ul className="space-y-1 text-sm">{undated.slice(0, 5).map(item =>
          <li key={item.id} className="break-words">{taskLink(item, item.title)}</li>)}</ul> : <Notice text={t(k('undated_empty'))} />}
        </>}
      </CardContent>
    </Card>
    <Card className="mb-0">
      <CardHeader><CardTitle><EntryLink entry="opportunities">{t(k('new_opportunities'))}</EntryLink></CardTitle></CardHeader>
      <CardContent className="space-y-3">
        {ctx.projectCanWrite && renderAgentSetup({ label: k('find_opportunities'), setupEntry: 'board', hideWhenUnconfigured: true })}
        {recent ? <OpportunitiesPreview ctx={ctx} items={recent} /> : state(opportunities)}
      </CardContent>
    </Card>
    <Card className="mb-0">
      <CardHeader><CardTitle><EntryLink entry="board">{t(k('application_progress'))}</EntryLink></CardTitle></CardHeader>
      <CardContent className="space-y-3">
        {!summary ? state(summary) : summary.total === 0 && summary.funding.total === 0 ? <Notice text={t(k('summary_empty'))} /> : <>
          <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
            <div><dt className="text-xs text-muted-foreground">{t(k('summary_open'))}</dt><dd className="text-lg font-semibold">{summary.open}</dd></div>
            <div><dt className="text-xs text-muted-foreground">{t(k('summary_closed'))}</dt><dd className="text-lg font-semibold">{CLOSED_STATUSES.reduce((n, s) => n + (summary.by_status[s] ?? 0), 0)}</dd></div>
            <div><dt className="text-xs text-muted-foreground">{t(k('materials'))}</dt><dd className="text-lg font-semibold">{t(k('materials_ratio'), summary.materials)}</dd></div>
            <div><dt className="text-xs text-muted-foreground">{t(k('summary_funding'))}</dt><dd className="text-lg font-semibold">{summary.funding.open}</dd></div>
          </dl>
        </>}
      </CardContent>
    </Card>
    <Card className="mb-0">
      <CardHeader><CardTitle>{t(k('application_history.recent'))}</CardTitle></CardHeader>
      <CardContent>
        {!summary ? state(summary) : summary.recent_changes.length ? <ul className="divide-y divide-border">
          {summary.recent_changes.map(event => <li key={event.id} className="min-w-0 space-y-1 py-2 break-words">
            <EntryLink entry="board" search={entrySearch(event.track === 'funding' ? 'funding' : 'programs', event.application_id, event.id)}>
              {recordName(event)}
            </EntryLink>
            <HistoryChange ctx={ctx} event={event} compact />
          </li>)}
        </ul> : <Notice text={t(k('application_history.empty'))} />}
      </CardContent>
    </Card>
  </div>;
}

export default {
  board: Board,
  opportunities: Opportunities,
  materials: ({ctx}: {ctx: Ctx}) => <Board ctx={ctx} area="library" />,
  contacts: ({ctx}: {ctx: Ctx}) => <Board ctx={ctx} area="contacts" />,
  summary: SummaryCard,
};
