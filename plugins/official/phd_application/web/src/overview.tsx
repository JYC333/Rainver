import {WorkActions,Unread,EvidenceEditor,itemAction,useReminders,type EvidenceDraft} from './workActions';
import {ReminderSettings,type Preference} from './reminderSettings';
import type {HistoryEntry} from '../../operationManifest';
import {HistoryChange} from './applicationHistory';
import type { PhdSearchScheduleView } from '@rainver/protocol';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { rankOpportunities, verificationStatus, type Opportunity } from '../../discovery';
import { addDays, bandOf, buildHomeSchedule, byWindowEnd, daysBetween, prioritise, type AgendaEntry, type Band, type Deadline, type HomeItem, type OverviewRecord, type WaitItem, type When } from './homeSchedule';
import { OpportunitiesPreview } from './opportunityResultCards';
import { recordName, type Contact } from './records';
import { deadlineDisplay, k, Notice, touch, useOperations, type Ctx, type NextTask, type WorkTone } from './viewKit';

const sevenDays = 7 * 86_400_000;
const PRIORITIES = 5;
const SCHEDULED = 5;
const LISTED = 10;
const bands: {band: Band; title: string}[] = [
  {band: 'urgent', title: 'desk_urgent'}, {band: 'today', title: 'desk_today'}, {band: 'review', title: 'desk_review'},
  {band: 'next', title: 'desk_next'}, {band: 'attendance', title: 'home_attendance'},
];
const tabLook = 'rounded-none border-b-2 border-transparent px-1 pb-2 pt-1 data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:shadow-none';
const views = ['today', 'all', 'waiting', 'unread'];

function recordSearch(record: Pick<OverviewRecord,'id'|'track'>) {
  const params = new URLSearchParams({record: record.id});
  if (record.track === 'funding') params.set('tab', 'funding');
  return `?${params}`;
}

/**
 * The application desk: what to do first, the whole list, what waits on somebody else, and unread
 * reminders. One item's long name is written once in each list — a short title says what to do and the
 * application is its basis line — and an item already among the priorities is not repeated under Coming up.
 */
export function Overview({ctx}: {ctx: Ctx}) {
  const ui = ctx.ui;
  const {Button, Badge, EntryLink, TaskLink, CalendarDayLink, WorkSection, WorkList, WorkRow, ScheduleRow, WorkDisclosure, Tabs, TabsList, TabsTrigger, TabsContent, t, formatInstant, loadProjectTasks} = ui;
  const {query, command, reason} = useOperations(ctx);
  const [attendanceBusy, setAttendanceBusy] = useState<string>();
  const [attendanceError, setAttendanceError] = useState('');
  const [retry, setRetry] = useState(0);
  const [refreshingEvidence, setRefreshingEvidence] = useState(false);
  const [preferences,setPreferences] = useState<Preference|null>();
  const [changes,setChanges] = useState<HistoryEntry[]>([]);
  const [records, setRecords] = useState<OverviewRecord[] | null>();
  const [tasks, setTasks] = useState<NextTask[] | null>();
  const [contacts, setContacts] = useState<Contact[] | null>();
  const [opportunities, setOpportunities] = useState<Opportunity[] | null>();
  const [searches, setSearches] = useState<PhdSearchScheduleView[]>();
  const [scheduleFailed, setScheduleFailed] = useState(false);
  const [selectedDay, setSelectedDay] = useState<string>();
  // Re-render at the projection's next time boundary and when the page is shown again (timers stall while hidden).
  const [tick, setTick] = useState(0);
  const daySections = useRef(new Map<string, HTMLLIElement>());
  const dayIds = useId();
  // The day's section may only render after selection (an empty week), so it is located once committed.
  const [locating, setLocating] = useState<{day: string}>();
  useEffect(() => {
    if (locating) daySections.current.get(locating.day)?.scrollIntoView({block: 'nearest', behavior: 'smooth'});
  }, [locating]);
  useEffect(() => {
    const wake = () => { if (document.visibilityState === 'visible') setTick(value => value + 1); };
    document.addEventListener('visibilitychange', wake);
    const refresh = () => setRetry(value=>value+1);
    window.addEventListener('focus',refresh);
    window.addEventListener('pageshow', wake);
    return () => { window.removeEventListener('focus',refresh); document.removeEventListener('visibilitychange', wake); window.removeEventListener('pageshow', wake); };
  }, []);
  useEffect(() => {
    let current = true;
    const read = <T,>(promise: Promise<T>, update: (value: T | null) => void) =>
      void promise.then(value => { if (current) update(value); }, () => { if (current) update(null); });
    // Apply the two inputs together so a faster Board read cannot briefly show
    // a linked Task's obsolete date before its current deadline arrives.
    void Promise.allSettled([
      query<{overview: {records: OverviewRecord[]};recent_changes:HistoryEntry[]}>('application.summary', {include_overview: true}),
      loadProjectTasks(),
    ]).then(([applications, board]) => {
      if (!current) return;
      setRefreshingEvidence(false);
      setRecords(applications.status === 'fulfilled' ? applications.value.overview.records : null);
      setChanges(applications.status === 'fulfilled' ? applications.value.recent_changes ?? [] : []);
      setTasks(board.status === 'fulfilled' ? board.value : null);
    });
    read(query<Preference>('reminder.get',{}),setPreferences);
    read(query<{items: Contact[]}>('contact.list', {}).then(value => value.items), setContacts);
    read(query<{items: Opportunity[]}>('opportunity.list', {unstarted_only: true}).then(value => value.items), setOpportunities);
    // Every one of the person's searches here counts (ADR 0039 §3): one paused or failing one needs attention.
    void query<{items: PhdSearchScheduleView[]}>('opportunity_schedule.list', {}).then(value => {
      if (current) { setSearches(value.items); setScheduleFailed(false); }
    }, () => {
      if (current) { setSearches([]); setScheduleFailed(true); }
    });
    return () => { current = false; };
  }, [query, loadProjectTasks, ctx.projectRevision, retry]);

  const reminders = useReminders(ctx, retry);

  const now = Date.now();
  const searchIssue = scheduleFailed ? 'overview_search_unavailable'
    : searches?.some(schedule => schedule.status === 'paused') ? 'overview_search_paused'
    : searches?.some(schedule => schedule.failure_reason || schedule.outcome === 'failed' || schedule.outcome === 'unavailable') ? 'overview_search_failed'
    : null;
  const retryRead = () => setRetry(value => value + 1);
  const confirmAttendance = async (application_id: string, deadline: Deadline, key: string) => {
    if (!deadline.due_on) return;
    setAttendanceBusy(key);
    setAttendanceError('');
    try {
      const result = await command<{revision: number}>('item.confirm_attendance', {
        application_id, item_id: deadline.id, expected_revision: deadline.revision, due_on: deadline.due_on,
      });
      if (!('status' in result) || result.status !== 'succeeded') throw result;
      setRecords(previous => previous?.map(record => ({
        ...record, items: record.items.map(item => record.id === application_id && item.id === deadline.id && item.revision === deadline.revision
          ? {...item, attended: true, revision: result.data.revision} : item),
      })));
      retryRead();
    } catch (error) {
      setAttendanceError(reason(error));
    } finally {
      setAttendanceBusy(undefined);
    }
  };
  const state = (failed: boolean) => failed ? <div className="space-y-2">
    <Notice tone="alert" text={t(k('overview_load_failed'))} />
    <Button className={touch} size="sm" variant="outline" onClick={retryRead}>{t(k('retry'))}</Button>
  </div> : <Notice text={t(k('overview_loading'))} />;

  // Only a verified strong match whose fixed deadline falls within Coming up's seven local days is
  // promoted; other results stay in their own entry.
  const available = rankOpportunities((opportunities ?? []).filter(item => !item.application_id && verificationStatus(item, now) !== 'closed'), now);
  const urgent = available.flatMap(item => {
    const deadline = item.verification?.deadline;
    return item.fit === 'strong' && deadline?.kind === 'fixed' && byWindowEnd(deadline.at, now)
      && verificationStatus(item, now) === 'verified' ? [{item, at: deadline.at}] : [];
  }).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const urgentIds = new Set(urgent.map(({item}) => item.id));
  const home = records && tasks ? buildHomeSchedule({
    now, records, tasks, contacts: contacts ?? [],
    urgentOpportunities: urgent.map(({item, at}) => ({id: item.id, title: item.title, at})),
  }) : null;
  // An unpromoted opportunity's fixed deadline closes it; a day boundary can promote it.
  const closings = available.flatMap(item => item.verification?.deadline?.kind === 'fixed' ? [Date.parse(item.verification.deadline.at) + 1] : []);
  const refreshAt = home ? Math.min(home.refreshAt, ...closings.filter(at => at > now)) : undefined;
  useEffect(() => {
    if (refreshAt === undefined) return;
    const timer = window.setTimeout(() => setTick(value => value + 1), Math.min(Math.max(refreshAt - Date.now(), 0), 2 ** 31 - 1));
    return () => window.clearTimeout(timer);
  }, [refreshAt, tick]);
  // A selected day that has left the window (the local date moved on) falls back to today.
  const selected = home && selectedDay ? home.days.some(({day}) => day === selectedDay) ? selectedDay : home.today : undefined;

  const dayFormat = (options: Intl.DateTimeFormatOptions) => (day: string) =>
    new Intl.DateTimeFormat(ui.locale, {...options, timeZone: 'UTC'}).format(new Date(`${day}T00:00:00Z`));
  const weekday = dayFormat({weekday: 'short'});
  const monthDay = dayFormat({day: 'numeric'});
  const timeOf = (at: number) => new Intl.DateTimeFormat(ui.locale, {hour: '2-digit', minute: '2-digit'}).format(new Date(at));
  const whenText = (when: When) => when.at !== undefined ? formatInstant(new Date(when.at).toISOString()) : ui.formatDay(when.day);
  const dayName = (day: string) => home && day === home.today ? t(k('home_today')) : home && day === addDays(home.today, 1) ? t(k('home_tomorrow')) : null;
  const shortDay = dayFormat({month: 'short', day: 'numeric', weekday: 'short'});
  const dayHeading = (day: string) => `${dayName(day) ?? weekday(day)} · ${ui.formatDay(day)}`;
  const shortWhen = (when: When, inSentence = false) => [(inSentence ? dayName(when.day)?.toLocaleLowerCase(ui.locale) : dayName(when.day)) ?? shortDay(when.day), when.at !== undefined && timeOf(when.at)].filter(Boolean).join(' ');

  /** What to do, without the application it is for: that is the basis line, or said to a screen reader. */
  const itemTitle = (item: HomeItem): string => {
    switch (item.kind) {
      case 'task': return item.task!.title;
      case 'opportunity': return t(k('overview_decide_to_apply'));
      case 'offer': return t(k('offer_awaiting_response'));
      case 'closed': return t(k('overview_opportunity_closed'));
      case 'materials': return t(k('overview_materials_needed'), {count: item.record!.pending_materials});
      default: {
        const d = item.deadline!;
        return d.kind === 'application' && (d.source_kind === 'official' || !d.label) ? t(k('home_submit_application'))
          : d.kind === 'funding' && !d.label ? t(k('home_submit_funding')) : deadlineDisplay(ui, d).label;
      }
    }
  };
  const itemSubject = (item: HomeItem) => item.kind === 'task' ? '' : item.opportunity?.title ?? (item.record ? recordName(item.record) : '');
  const itemLink = (item: HomeItem, children?: ReactNode, className = 'hover:underline focus-visible:underline underline-offset-4') => {
    const label = children ?? <>{itemTitle(item)}{itemSubject(item) && <span className="sr-only"> · {itemSubject(item)}</span>}</>;
    return item.kind === 'task' ? <TaskLink id={item.task!.id} className={className}>{label}</TaskLink>
      : item.kind === 'opportunity' ? <EntryLink entry="opportunities" className={className} search={`?opportunity=${encodeURIComponent(item.opportunity!.id)}`}>{label}</EntryLink>
      : <EntryLink entry="board" className={className} search={recordSearch(item.record!)}>{label}</EntryLink>;
  };
  /** The state or time that puts the item where it is, in words; the row's colour only repeats it. */
  const itemStatus = (item: HomeItem): {tone: WorkTone; text: string} => {
    const left = item.due && home ? daysBetween(home.today, item.due.day) : 0;
    if (item.kind === 'attendance') return {tone: 'decision', text: t(k('interview_attendance_pending'))};
    // Its own date, and the start still ahead on another day: one row keeps both.
    if (item.kind === 'meeting') return {tone: 'schedule', text: [shortWhen(item.due!),
      item.start && !item.started && item.start.day !== item.due!.day && `${t(k('home_tag_start'))} ${shortWhen(item.start, true)}`].filter(Boolean).join(' · ')};
    if (item.state === 'overdue') return {tone: 'urgent', text: left < 0 ? t(k('home_overdue_days'), {count: -left}) : t(k('overview_overdue'))};
    if (home && bandOf(item, home.today) === 'review') return {tone: 'decision', text: t(k('desk_review'))};
    if (item.due) return {tone: left <= 1 ? 'urgent' : item.kind === 'opportunity' || item.kind === 'offer' ? 'decision' : 'schedule',
      text: t(k('home_due'), {when: shortWhen(item.due, true)}) + (left > 1 ? ` · ${t(k('home_days_left'), {count: left})}` : '')};
    if (item.priority) return {tone: item.priority === 'urgent' ? 'urgent' : 'decision', text: t(k(`home_priority_${item.priority}`))};
    if (item.kind === 'offer') return {tone: 'decision', text: t(k('home_reason_offer'))};
    if (item.started && item.start) return {tone: 'schedule', text: t(k('home_reason_started'), {date: whenText(item.start)})};
    return {tone: 'neutral', text: t(k('home_reason_no_date'))};
  };
  /** Which application it is, then anything recorded that changes what the person does about it. */
  const itemBasis = (item: HomeItem): string => {
    const {deadline: d, due} = item;
    return [
      itemSubject(item),
      item.kind === 'task' && item.record && recordName(item.record),
      item.kind === 'task' && t(`board_ui.${item.task!.status}`, {defaultValue: item.task!.status}),
      item.kind === 'attendance' && t(k(item.confirmable ? 'home_reason_attendance' : 'home_reason_attendance_later'), {date: whenText(due!)}),
      item.kind === 'opportunity' && t(k('home_reason_verified_match')),
      item.kind === 'closed' && t(k('home_reason_closed')),
      item.kind === 'materials' && t(k('home_reason_materials')),
      d?.source_kind === 'official' && t(k('official_application_deadline')),
      d?.settlement_pending && t(k('item_settlement_pending')),
      d?.state === 'review' && t(k('item_review_dates')),
      d?.task_unavailable && t(k('item_unavailable_task')),
      d?.official_task_changed && t(k('item_official_date_changed')),
      item.state === 'overdue' && due && t(k('home_was_due'), {date: whenText(due)}),
    ].filter(Boolean).join(' · ');
  };
  const [draft,updateDraft]=useState(()=>ui.overviewDraft?.current as EvidenceDraft|undefined);
  const setDraft=(value?:EvidenceDraft)=>{
    if (ui.overviewDraft) ui.overviewDraft.current=value;
    updateDraft(value);
  };
  // Where the evidence dialog was opened from. Its row may be gone once the record is saved; the
  // person then goes on from the row that took its place, without the list moving.
  const root = useRef<HTMLDivElement>(null);
  const origin = useRef<{button: HTMLButtonElement; row: number}>(undefined);
  const listed = () => [...root.current?.querySelectorAll('[role="tabpanel"][data-state="active"] li[data-tone]') ?? []];
  const startDraft = (value: EvidenceDraft, button: HTMLButtonElement) => {
    origin.current = {button, row: listed().findIndex(row => row.contains(button))};
    setDraft(value);
  };
  useEffect(() => {
    const from = origin.current;
    if (draft || refreshingEvidence || !from) return;
    origin.current = undefined;
    if (document.activeElement && document.activeElement !== document.body) return;
    const rows = listed();
    const target = from.button.isConnected && !from.button.disabled ? from.button
      : rows[Math.min(Math.max(from.row, 0), rows.length - 1)]?.querySelector<HTMLElement>('button:enabled, a[href]')
        ?? root.current?.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
    target?.focus({preventScroll: true});
  }, [draft, refreshingEvidence]);
  // Discarding a rejected draft must not let the next one capture the same stale revision.
  const refreshEvidence = () => {
    setRefreshingEvidence(true);
    retryRead();
  };
  const controls = {ctx,editing:refreshingEvidence,start:startDraft,refresh:retryRead,snoozes:preferences?.item_snoozes};
  const itemActions = (item: HomeItem, lead: boolean) => {
    const step = item.kind === 'task' ? ui.completeProjectTask && !item.deadline || itemAction(item.record, item.deadline) : itemAction(item.record, item.deadline);
    return <>
      {(item.deadline || item.kind === 'task') && item.kind !== 'attendance' && item.kind !== 'meeting'
        && <WorkActions key={item.key} {...controls} lead={lead} record={item.record} deadline={item.deadline} task={item.task}/>}
      {item.kind === 'attendance' ? item.confirmable && ctx.projectCanWrite && <Button size="sm" variant="outline" className={touch}
        disabled={attendanceBusy !== undefined} onClick={() => void confirmAttendance(item.record!.id, item.deadline!, item.key)}>
        {t(k(attendanceBusy === item.key ? 'saving' : 'interview_mark_attended'))}
      </Button> : !(step && ctx.projectCanWrite) && <Button asChild size="sm" variant={lead ? 'default' : 'outline'} className={touch}>
        {itemLink(item, <>{t(k(item.kind === 'task' ? 'home_open_task' : item.kind === 'opportunity' ? 'home_open_opportunity' : 'open_outreach_application'))}<span className="sr-only"> · {itemTitle(item)}</span></>, '')}
      </Button>}
    </>;
  };
  const itemRow = (item: HomeItem, lead = false) => {
    const {tone, text} = itemStatus(item);
    const basis = itemBasis(item);
    const d = item.deadline;
    const missing = d && (d.kind === 'application' || d.kind === 'funding') ? item.record!.pending_materials : 0;
    const hint = [missing > 0 && t(k('overview_materials_needed'), {count: missing}),
      // How to go about it, on the one row the page leads with.
      lead && d && item.kind !== 'meeting' && t(k(home && bandOf(item, home.today) === 'review' ? 'desk_check'
        : d.kind === 'supplement' ? 'desk_send' : d.kind === 'application' ? 'desk_portal' : 'desk_open'))].filter(Boolean).join(' · ');
    return <WorkRow key={item.key} stack tone={tone} status={text} title={itemLink(item)} actions={itemActions(item, lead)} hint={hint || undefined}
      basis={<>{basis}{item.kind !== 'task' && item.task && <>{basis && ' · '}<TaskLink id={item.task.id} className="underline-offset-4 hover:underline focus-visible:underline">{t(k('open_task'))}</TaskLink></>}</>} />;
  };
  const actions = home ? prioritise(home) : [];
  const attendance = home?.now.filter(item => item.kind === 'attendance') ?? [];
  const leading = actions.slice(0, PRIORITIES);
  const view = new URLSearchParams(ui.entrySearch).get('list') ?? 'today';
  const tab = views.includes(view) ? view : 'today';
  // In the address, so Back from an application returns to the list it was opened from.
  const show = (next: string) => {
    const params = new URLSearchParams(ui.entrySearch);
    if (next === 'today') params.delete('list'); else params.set('list', next);
    ui.setEntrySearch(params.size ? `?${params}` : '');
  };
  const reading = !home && state(records === null || tasks === null);
  const priorities = <WorkSection headingId={`${dayIds}-now`} title={t(k('home_now'))}
    action={home && home.now.length > leading.length && <Button size="sm" variant="ghost" className={`${touch} -mr-2.5 text-accent-foreground`} onClick={() => show('all')}>{t(k('home_all'), {count: home.now.length})}</Button>}>
    {reading}
    {home && !leading.length && <div className="space-y-1 rounded-lg border border-border bg-card px-4 py-3">
      <Notice text={t(k('home_now_empty'))} />
      {available.length > 0 && <EntryLink entry="opportunities">{t(k('view_opportunities'))}</EntryLink>}
    </div>}
    {leading.length > 0 && <WorkList>{leading.map((item, index) => itemRow(item, index === 0))}</WorkList>}
  </WorkSection>;

  const locate = (day: string) => {
    setSelectedDay(day);
    setLocating({day});
  };
  const mark = (entry: AgendaEntry) => entry.mark && t(k(entry.mark === 'start' ? 'home_tag_start' : 'home_tag_due'));
  /** One dated point: its own time and Start/Due mark, so a start and a later due never share a day's row. */
  const agendaRow = (entry: AgendaEntry) => {
    const {key, item, when} = entry;
    return <li key={key} className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 break-words py-1.5">
      {when.at !== undefined && <time className="text-xs tabular-nums text-muted-foreground" dateTime={new Date(when.at).toISOString()}>{timeOf(when.at)}</time>}
      {entry.mark && <span className="text-xs text-muted-foreground">{mark(entry)}</span>}
      {itemLink(item)}
      {item.state === 'done' && <Badge variant="success">{t(k('home_state_done'))}</Badge>}
    </li>;
  };
  const windowEmpty = home ? home.days.every(({entries}) => !entries.length) : false;
  // An empty week stays compact: only a selected day shows its heading and empty state to locate.
  const shownDays = home ? home.days.filter(({day,entries}) => entries.length || day === selected || (!windowEmpty && day===home.today)) : [];
  const above = new Set(leading.map(item => item.key));
  const dated = home ? home.days.flatMap(({entries}) => entries).filter(({item}) => item.state !== 'done') : [];
  const upcoming = dated.filter(({item}) => !above.has(item.key));
  const repeated = new Set(dated.filter(({item}) => above.has(item.key)).map(({item}) => item.key)).size;
  const next = home && <WorkSection headingId={`${dayIds}-next`} title={t(k('home_next'))}
    action={CalendarDayLink && <span className="text-sm text-accent-foreground"><CalendarDayLink day={selected ?? home.today}>{t(k('home_open_calendar'))}</CalendarDayLink></span>}>
    {upcoming.length > 0 && <WorkList limit={SCHEDULED}>{upcoming.map(entry => <ScheduleRow key={entry.key} day={dayName(entry.when.day) ?? shortDay(entry.when.day)}
      time={[entry.when.at !== undefined && timeOf(entry.when.at), mark(entry)].filter(Boolean).join(' ') || t('project_ui.overview.all_day')}
      title={itemTitle(entry.item)} detail={itemSubject(entry.item) || undefined}
      link={props => itemLink(entry.item, props.children, props.className)} />)}</WorkList>}
    {repeated > 0 && <p className="text-xs text-muted-foreground">{t(k('home_in_priorities'), {count: repeated})}</p>}
    {windowEmpty && <Notice text={t(k('home_window_empty'))} />}
    {home.beyond ? <p className="text-sm">
      <span className="text-muted-foreground">{t(k('home_beyond'), {date: ui.formatDay(home.beyond.when.day)})} · </span>{itemLink(home.beyond.item)}
    </p> : windowEmpty && <Notice text={t(k('home_beyond_none'))} />}
    <WorkDisclosure title={t(k('home_by_day'))}>
      <div className="space-y-2">
        <div role="group" aria-label={t(k('home_days'))} className="-mx-1 grid grid-cols-7 gap-1 px-1 pb-1">
          {home.days.map(({day, entries}) => <Button key={day} type="button" size="sm" variant={selected === day ? 'default' : 'outline'}
            aria-pressed={selected === day} aria-controls={shownDays.some(shown => shown.day === day) ? `${dayIds}-${day}` : undefined} aria-label={`${dayHeading(day)} · ${t(k('home_day_count'), {count: entries.length})}`}
            className="h-auto min-w-0 flex-col gap-0 px-0 py-1.5 max-md:min-h-[44px]" onClick={() => locate(day)}>
            <span className="text-xs font-normal">{weekday(day)}</span>
            <span className="text-sm font-semibold">{monthDay(day)}</span>
            <span aria-hidden="true" className={`size-1.5 rounded-full ${entries.length ? 'bg-current' : 'bg-transparent'}`} />
          </Button>)}
        </div>
        {shownDays.length > 0 && <ol className="space-y-1">
          {shownDays.map(({day, entries}) => <li key={day} id={`${dayIds}-${day}`} ref={element => { if (element) daySections.current.set(day, element); else daySections.current.delete(day); }}
            aria-labelledby={`${dayIds}-${day}-heading`} className={`scroll-mt-20 max-md:scroll-mb-40 rounded-md px-2 py-1 ${selected === day ? 'bg-muted ring-1 ring-ring' : ''}`}>
            <h3 id={`${dayIds}-${day}-heading`} className="text-xs font-semibold text-muted-foreground">{dayHeading(day)}</h3>
            {entries.length ? <ul className="divide-y divide-border text-sm">{entries.map(agendaRow)}</ul>
              : <p className="text-xs text-muted-foreground">{day === home.today && home.now.length ? t(k('home_today_in_now')) : t(k('home_day_empty'))}</p>}
          </li>)}
        </ol>}
      </div>
    </WorkDisclosure>
  </WorkSection>;

  const waitRow = (item: WaitItem) => {
    const name = item.record ? recordName(item.record) : '';
    const title = item.contact
      ? <EntryLink entry="contacts" className="hover:underline focus-visible:underline underline-offset-4" search={`?contact=${encodeURIComponent(item.contact.id)}`}>{item.contact.name}</EntryLink>
      : <EntryLink entry="board" className="hover:underline focus-visible:underline underline-offset-4" search={recordSearch(item.record!)}>{item.deadline
        ? <>{deadlineDisplay(ui, item.deadline).label}<span className="sr-only"> · {name}</span></> : name}</EntryLink>;
    const followUp = item.followUp ? t(k(item.followUpArrived ? 'home_reason_follow_up' : 'home_wait_follow_up'), {date: ui.formatDay(item.followUp.day)}) : t(k('home_wait_no_follow_up'));
    const facts = [item.deadline && name,
      item.lastContact && t(k('home_wait_last_contact'), {date: ui.formatDay(item.lastContact.day), channel: t(k(`channel.${item.lastContact.channel}`), {defaultValue: item.lastContact.channel})}),
      item.nextStep && t(k('home_wait_next_step'), {text: item.nextStep})].filter(Boolean);
    return <WorkRow key={item.key} stack={Boolean(itemAction(item.record, item.deadline))} quiet tone={item.followUpArrived ? 'decision' : 'neutral'}
      status={`${t(k(item.status))} · ${followUp}`} title={title} basis={facts.join(' · ') || undefined}
      actions={item.deadline && <WorkActions {...controls} record={item.record} deadline={item.deadline}/>} />;
  };

  const replies: {key: string; day: string; content: ReactNode}[] = [];
  const recentReplyCutoff = new Date(now - sevenDays).toISOString().slice(0, 10);
  const activeRecords = new Set(records?.map(record => record.id));
  for (const contact of contacts ?? []) {
    const event = contact.last_event;
    if (!event || (records && contact.application_ids.length && !contact.application_ids.some(id => activeRecords.has(id)))) continue;
    if (event.direction === 'inbound' && event.channel === 'email' && event.occurred_on >= recentReplyCutoff) {
      replies.push({key: contact.id, day: event.occurred_on, content: <>
        <EntryLink entry="contacts" search={`?contact=${encodeURIComponent(contact.id)}`}>{contact.name}</EntryLink>
        <span className="text-muted-foreground"> · {ui.formatDay(event.occurred_on)} · {t(k('response.received'))}</span>
      </>});
    }
  }
  replies.sort((a, b) => b.day.localeCompare(a.day));

  const recentChanges = changes.filter((entry,i)=>records?.some(r=>r.id===entry.application_id && !r.archived) && changes.findIndex(row=>row.application_id===entry.application_id)===i).slice(0,4);
  const count = (value?: number) => value ? <span className="ml-1.5 rounded-md bg-foreground/7 px-1.5 py-0.5 text-xs font-normal tabular-nums text-muted-foreground">{value}</span> : null;

  return <div ref={root} className="flex min-w-0 flex-col gap-6">
    {draft && <EvidenceEditor ctx={ctx} draft={draft} change={setDraft} records={records} close={()=>setDraft(undefined)} refresh={refreshEvidence}/>}
    {ui.renderOverviewGmailNotice?.()}
    {searchIssue && <div className="flex flex-wrap items-center gap-x-3 rounded-md border border-border bg-muted px-3 py-2 text-sm">
      <span role="status">{t(k(searchIssue))}</span>
      <EntryLink entry="opportunities" search="?view=search">{t(k('search_attention'))}</EntryLink>
      {scheduleFailed && <Button size="sm" variant="ghost" className={touch} onClick={retryRead}>{t(k('retry'))}</Button>}
    </div>}
    <Notice text={attendanceError} tone="alert" />
    <Tabs value={tab} onValueChange={show} className="min-w-0">
      <TabsList aria-label={t(k('home_views'))} className="flex h-auto w-full justify-start gap-4 overflow-x-auto rounded-none border-b border-border bg-transparent p-0 md:gap-6">
        {([['today', 'home_today'], ['all', 'home_view_all', home?.now.length], ['waiting', 'home_waiting', home?.waiting.length], ['unread', 'desk_unread', reminders.rows?.length]] as const)
          .map(([value, label, total]) => <TabsTrigger key={value} value={value} className={`${tabLook} ${touch}`}>{t(k(label))}{count(total)}</TabsTrigger>)}
      </TabsList>
      <TabsContent value="today" className="mt-4 space-y-6">
        {priorities}
        {attendance.length > 0 && <WorkDisclosure title={t(k('home_attendance'))} count={attendance.length}><WorkList>{attendance.map(item => itemRow(item))}</WorkList></WorkDisclosure>}
        {next}
        <div className="space-y-2">
          {home && opportunities !== undefined && <WorkDisclosure title={t(k('new_opportunities'))} count={available.length || undefined} defaultOpen={!leading.length || opportunities === null}>
            {opportunities === null ? state(true)
              : <OpportunitiesPreview ctx={ctx} items={[...urgent.map(({item}) => item), ...available.filter(item => !urgentIds.has(item.id))].slice(0, 3)} urgentIds={urgentIds} />}
            <p className="pt-2 text-sm text-accent-foreground"><EntryLink entry="opportunities">{t(k('view_opportunities'))}</EntryLink></p>
          </WorkDisclosure>}
          {contacts === null && state(true)}
          {replies.length > 0 && <WorkDisclosure title={t(k('overview_correspondence'))} count={replies.length}>
            <ul className="divide-y divide-border text-sm">
              {replies.slice(0, 5).map(row => <li key={row.key} className="break-words py-1">{row.content}</li>)}
            </ul>
            {replies.length > 5 && <EntryLink entry="contacts">{t(k('home_all_contacts'))}</EntryLink>}
          </WorkDisclosure>}
          {recentChanges.length > 0 && <WorkDisclosure title={t(k('application_history.recent'))} count={recentChanges.length}>
            <ul className="space-y-2 divide-y divide-border text-sm">{recentChanges.map(event => <li key={event.id} className="pb-2">
              <EntryLink entry="board" search={recordSearch({id:event.application_id,track:event.track})+'&history='+event.id}>{event.institution} · {event.program}</EntryLink>
              <HistoryChange ctx={ctx} event={event} compact/>
            </li>)}</ul>
          </WorkDisclosure>}
        </div>
      </TabsContent>
      <TabsContent value="all" className="mt-4 space-y-6">
        {reading}
        {home && !home.now.length && <Notice text={t(k('home_now_empty'))} />}
        {home && bands.map(({band, title}) => {
          const rows = [...actions, ...attendance].filter(item => item.kind !== 'meeting' && bandOf(item, home.today) === band);
          return rows.length > 0 && <WorkSection key={band} headingId={`${dayIds}-${band}`} title={t(k(title))} count={rows.length}>
            <WorkList limit={LISTED}>{rows.map(item => itemRow(item))}</WorkList>
          </WorkSection>;
        })}
      </TabsContent>
      <TabsContent value="waiting" className="mt-4 space-y-3">
        {contacts === null ? state(true) : reading}
        {home && !home.waiting.length && contacts && <Notice text={t(k('home_waiting_empty'))} />}
        {home && home.waiting.length > 0 && <WorkList limit={LISTED}>{home.waiting.map(waitRow)}</WorkList>}
      </TabsContent>
      <TabsContent value="unread" className="mt-4 space-y-6">
        <Unread ctx={ctx} editing={controls.editing} start={startDraft} records={records ?? []} tasks={tasks ?? []} reminders={reminders}/>
        <section aria-label={t(k('remind_title'))}>
          <ReminderSettings ctx={ctx} value={preferences} refresh={retryRead}/>
        </section>
      </TabsContent>
    </Tabs>
    <div className="flex flex-col items-start gap-3 not-has-[a,button]:hidden [&>*]:max-w-full">
      {ctx.projectCanWrite && ui.renderAgentSetup({label: k('find_opportunities'), setupEntry: 'board', hideWhenUnconfigured: true})}
      <div className="w-full empty:hidden">{ui.renderAgentSetup(undefined, {compact: true})}</div>
      {ui.ProjectUpdatesLink && <span className="text-sm text-muted-foreground"><ui.ProjectUpdatesLink /></span>}
    </div>
  </div>;
}
