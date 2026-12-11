import type { PhdSearchScheduleView } from '@rainver/protocol';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { rankOpportunities, verificationStatus, type Opportunity } from '../../discovery';
import { buildHomeSchedule, byWindowEnd, daysBetween, addDays, type AgendaEntry, type Deadline, type HomeItem, type OverviewRecord, type WaitItem, type When } from './homeSchedule';
import { OpportunitiesPreview } from './opportunityResultCards';
import { recordName, type Contact } from './records';
import { deadlineDisplay, k, Notice, TaskStatusBadge, touch, useOperations, type Ctx, type NextTask } from './viewKit';

const sevenDays = 7 * 86_400_000;
const NOW_VISIBLE = 4;
const WAITING_VISIBLE = 5;

function recordSearch(record: OverviewRecord) {
  const params = new URLSearchParams({record: record.id});
  if (record.track === 'funding') params.set('tab', 'funding');
  return `?${params}`;
}

export function Overview({ctx}: {ctx: Ctx}) {
  const ui = ctx.ui;
  const {Button, Badge, Card, CardHeader, CardTitle, CardContent, EntryLink, TaskLink, CalendarDayLink, t, formatInstant, loadProjectTasks} = ui;
  const {query, command, reason} = useOperations(ctx);
  const [attendanceBusy, setAttendanceBusy] = useState<string>();
  const [attendanceError, setAttendanceError] = useState('');
  const [retry, setRetry] = useState(0);
  const [records, setRecords] = useState<OverviewRecord[] | null>();
  const [tasks, setTasks] = useState<NextTask[] | null>();
  const [contacts, setContacts] = useState<Contact[] | null>();
  const [opportunities, setOpportunities] = useState<Opportunity[] | null>();
  const [schedule, setSchedule] = useState<PhdSearchScheduleView | null>();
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
    window.addEventListener('pageshow', wake);
    return () => { document.removeEventListener('visibilitychange', wake); window.removeEventListener('pageshow', wake); };
  }, []);
  useEffect(() => {
    let current = true;
    const read = <T,>(promise: Promise<T>, update: (value: T | null) => void) =>
      void promise.then(value => { if (current) update(value); }, () => { if (current) update(null); });
    // Apply the two inputs together so a faster Board read cannot briefly show
    // a linked Task's obsolete date before its current deadline arrives.
    void Promise.allSettled([
      query<{overview: {records: OverviewRecord[]}}>('application.summary', {include_overview: true}).then(value => value.overview.records),
      loadProjectTasks(),
    ]).then(([applications, board]) => {
      if (!current) return;
      setRecords(applications.status === 'fulfilled' ? applications.value : null);
      setTasks(board.status === 'fulfilled' ? board.value : null);
    });
    read(query<{items: Contact[]}>('contact.list', {}).then(value => value.items), setContacts);
    read(query<{items: Opportunity[]}>('opportunity.list', {unstarted_only: true}).then(value => value.items), setOpportunities);
    void query<PhdSearchScheduleView | null>('opportunity_schedule.get', {}).then(value => {
      if (current) { setSchedule(value); setScheduleFailed(false); }
    }, () => {
      if (current) { setSchedule(null); setScheduleFailed(true); }
    });
    return () => { current = false; };
  }, [query, loadProjectTasks, ctx.projectRevision, retry]);

  const now = Date.now();
  const searchIssue = scheduleFailed ? 'overview_search_unavailable'
    : schedule?.status === 'paused' ? 'overview_search_paused'
    : schedule?.failure_reason || schedule?.outcome === 'failed' || schedule?.outcome === 'unavailable' ? 'overview_search_failed'
    : null;
  const retryRead = () => setRetry(value => value + 1);
  const confirmAttendance = async (deadline: Deadline, key: string) => {
    setAttendanceBusy(key);
    setAttendanceError('');
    try {
      const result = await command('deadline.confirm_attendance', {deadline_id: deadline.id, due_on: deadline.due_on});
      if (!('status' in result) || result.status !== 'succeeded') throw result;
      setRecords(previous => previous?.map(record => ({
        ...record, deadlines: record.deadlines.map(item => item.id === deadline.id && item.due_on === deadline.due_on
          ? {...item, attended: true} : item),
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
  const dayHeading = (day: string) => {
    const relative = home && day === home.today ? t(k('home_today')) : home && day === addDays(home.today, 1) ? t(k('home_tomorrow')) : weekday(day);
    return `${relative} · ${ui.formatDay(day)}`;
  };

  const itemLabel = (item: HomeItem): string => {
    const name = item.record ? recordName(item.record) : '';
    switch (item.kind) {
      case 'task': return item.task!.title;
      case 'opportunity': return `${t(k('overview_decide_to_apply'))} · ${item.opportunity!.title}`;
      case 'offer': return `${t(k('offer_awaiting_response'))} · ${name}`;
      case 'closed': return `${t(k('overview_opportunity_closed'))} · ${name}`;
      case 'materials': return `${t(k('overview_materials_needed'), {count: item.record!.pending_materials})} · ${name}`;
      default: return `${deadlineDisplay(ui, item.deadline!).label} · ${name}`;
    }
  };
  const itemLink = (item: HomeItem, label: ReactNode = itemLabel(item)) => item.kind === 'task' ? <TaskLink id={item.task!.id}>{label}</TaskLink>
    : item.kind === 'opportunity' ? <EntryLink entry="opportunities" search={`?opportunity=${encodeURIComponent(item.opportunity!.id)}`}>{label}</EntryLink>
    : <EntryLink entry="board" search={recordSearch(item.record!)}>{label}</EntryLink>;
  /** Why the item is where it is, from its own recorded dates, priority and kind. */
  const itemReason = (item: HomeItem): string => {
    const due = item.due;
    const date = due ? whenText(due) : '';
    const left = due && home ? daysBetween(home.today, due.day) : 0;
    if (item.kind === 'attendance') return t(k(item.confirmable ? 'home_reason_attendance' : 'home_reason_attendance_later'), {date});
    // A follow-up is current once its recorded date is reached, or earlier once its linked Task's start arrives.
    if (item.kind === 'follow_up') return left > 0 && item.started && item.start
      ? `${t(k('home_reason_started'), {date: whenText(item.start)})} · ${t(k('home_reason_follow_up_upcoming'), {date})}`
      : t(k('home_reason_follow_up'), {date});
    if (item.kind === 'opportunity') return t(k('home_reason_verified_match'), {date});
    const parts: string[] = [];
    if (item.started && item.start) parts.push(t(k('home_reason_started'), {date: whenText(item.start)}));
    if (due) {
      parts.push(item.state === 'overdue'
        ? t(k(left === 0 ? 'home_reason_overdue_today' : 'home_reason_overdue'), {count: -left, date})
        : left === 0 ? t(k('home_reason_due_today'), {date}) : t(k('home_reason_due_in'), {count: left, date}));
      const submission = item.deadline && (item.deadline.kind === 'application' || item.deadline.kind === 'funding');
      if (submission && item.record!.pending_materials > 0) parts.push(t(k('overview_materials_needed'), {count: item.record!.pending_materials}));
    } else if (item.priority) parts.push(t(k(`home_reason_priority_${item.priority}`)));
    else if (item.kind === 'offer') parts.push(t(k('home_reason_offer')));
    else if (item.kind === 'closed') parts.push(t(k('home_reason_closed')));
    else if (item.kind === 'materials') parts.push(t(k('home_reason_materials')));
    else if (!item.started) parts.push(t(k('home_reason_no_date')));
    return parts.join(' · ');
  };
  const stateBadge = (item: HomeItem) => item.kind === 'attendance' ? <Badge variant="warning">{t(k('interview_attendance_pending'))}</Badge>
    : item.state === 'overdue' ? <Badge variant="destructive">{t(k('overview_overdue'))}</Badge>
    : item.state === 'closed' ? <Badge variant="muted">{t(k('home_state_closed'))}</Badge>
    : item.state === 'done' ? <Badge variant="success">{t(k('home_state_done'))}</Badge>
    : item.priority && !item.due ? <Badge variant="outline">{t(k(`home_priority_${item.priority}`))}</Badge>
    : null;
  const itemActions = (item: HomeItem) => <>
    {item.kind !== 'task' && item.task && <TaskLink id={item.task.id}>{t(k('open_task'))}</TaskLink>}
    {item.kind === 'task' && <TaskStatusBadge ctx={ctx} status={item.task!.status} />}
    {item.kind === 'attendance' && item.confirmable && ctx.projectCanWrite && <Button size="sm" variant="outline" className={touch}
      disabled={attendanceBusy !== undefined} onClick={() => void confirmAttendance(item.deadline!, item.key)}>
      {t(k(attendanceBusy === item.key ? 'saving' : 'interview_mark_attended'))}
    </Button>}
  </>;

  const nowRow = (item: HomeItem) => <li key={item.key} className="flex min-w-0 flex-col gap-0.5 break-words py-1.5 md:py-2">
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">{stateBadge(item)}{itemLink(item)}{itemActions(item)}</span>
    <span className="text-xs text-muted-foreground">{itemReason(item)}</span>
  </li>;
  const first = home?.now[0];
  const nowCard = <Card role="region" aria-label={t(k('home_now'))} className="mb-0 px-4 pt-3 pb-2 md:px-5 md:pt-4">
    <CardHeader className="mb-1"><CardTitle>{t(k('home_now'))}</CardTitle></CardHeader>
    <CardContent className="space-y-2">
      {!home && state(records === null || tasks === null)}
      <Notice text={attendanceError} tone="alert" />
      {home && !first && <div className="space-y-1">
        <Notice text={t(k('home_now_empty'))} />
        {available.length > 0 && <EntryLink entry="opportunities">{t(k('view_opportunities'))}</EntryLink>}
      </div>}
      {first && <section aria-label={t(k('home_first'))} className="rounded-md border border-border bg-muted px-3 py-2.5">
        <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 break-words text-base font-semibold">
          {stateBadge(first)}{itemLink(first)}
        </p>
        <p className="mt-1 text-sm text-muted-foreground">{itemReason(first)}</p>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm empty:hidden">{itemActions(first)}</div>
      </section>}
      {home && home.now.length > 1 && <ul className="divide-y divide-border text-sm">{home.now.slice(1, NOW_VISIBLE).map(nowRow)}</ul>}
      {home && home.now.length > NOW_VISIBLE && <details className="border-t border-border text-sm">
        <summary className="cursor-pointer rounded-sm py-1.5 font-medium max-md:min-h-[44px] max-md:py-3 focus-visible:outline-2 focus-visible:outline-ring">
          {t(k('overview_more_actions'), {count: home.now.length - NOW_VISIBLE})}
        </summary>
        <ul className="divide-y divide-border">{home.now.slice(NOW_VISIBLE).map(nowRow)}</ul>
      </details>}
    </CardContent>
  </Card>;

  const locate = (day: string) => {
    setSelectedDay(day);
    setLocating({day});
  };
  /** One dated point: its own time and Start/Due mark, so a start and a later due never share a day's row. */
  const agendaRow = ({key, item, when, mark}: AgendaEntry) => <li key={key} className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 break-words py-1.5">
    {when.at !== undefined && <time className="text-xs tabular-nums text-muted-foreground" dateTime={new Date(when.at).toISOString()}>{timeOf(when.at)}</time>}
    {mark && <span className="text-xs text-muted-foreground">{t(k(mark === 'start' ? 'home_tag_start' : 'home_tag_due'))}</span>}
    {itemLink(item)}
    {item.state === 'done' && <Badge variant="success">{t(k('home_state_done'))}</Badge>}
    {item.kind !== 'task' && item.task && item.state !== 'done' && <TaskLink id={item.task.id}>{t(k('open_task'))}</TaskLink>}
  </li>;
  const windowEmpty = home ? home.days.every(({entries}) => !entries.length) : false;
  // An empty week stays compact: only a selected day shows its heading and empty state to locate.
  const shownDays = home ? home.days.filter(({day}) => !windowEmpty || day === selected) : [];
  const nextCard = home && <Card role="region" aria-label={t(k('home_next'))} className="mb-0 px-4 pt-3 pb-2 md:px-5 md:pt-4">
    <CardHeader className="mb-1 flex flex-row flex-wrap items-center justify-between gap-x-3">
      <CardTitle>{t(k('home_next'))}</CardTitle>
      {CalendarDayLink && <span className="text-sm"><CalendarDayLink day={selected ?? home.today}>{t(k('home_open_calendar'))}</CalendarDayLink></span>}
    </CardHeader>
    <CardContent className="space-y-2">
      <div role="group" aria-label={t(k('home_days'))} className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1">
        {home.days.map(({day, entries}) => <Button key={day} type="button" size="sm" variant={selected === day ? 'default' : 'outline'}
          aria-pressed={selected === day} aria-controls={shownDays.some(shown => shown.day === day) ? `${dayIds}-${day}` : undefined} aria-label={`${dayHeading(day)} · ${t(k('home_day_count'), {count: entries.length})}`}
          className="h-auto min-w-[3.25rem] shrink-0 flex-col gap-0 px-2 py-1.5 max-md:min-h-[44px]" onClick={() => locate(day)}>
          <span className="text-xs font-normal">{day === home.today ? t(k('home_today')) : weekday(day)}</span>
          <span className="text-sm font-semibold">{monthDay(day)}</span>
          <span aria-hidden="true" className={`size-1.5 rounded-full ${entries.length ? 'bg-current' : 'bg-transparent'}`} />
        </Button>)}
      </div>
      {windowEmpty && <Notice text={t(k('home_window_empty'))} />}
      {shownDays.length > 0 && <ol className="space-y-1">
        {shownDays.map(({day, entries}) => <li key={day} id={`${dayIds}-${day}`} ref={element => { if (element) daySections.current.set(day, element); else daySections.current.delete(day); }}
          aria-labelledby={`${dayIds}-${day}-heading`} className={`scroll-mt-20 max-md:scroll-mb-40 rounded-md px-2 py-1 ${selected === day ? 'bg-muted ring-1 ring-ring' : ''}`}>
          <h3 id={`${dayIds}-${day}-heading`} className="text-xs font-semibold text-muted-foreground">{dayHeading(day)}</h3>
          {entries.length ? <ul className="divide-y divide-border text-sm">{entries.map(agendaRow)}</ul>
            : <p className="text-xs text-muted-foreground">{day === home.today && home.now.length ? t(k('home_today_in_now')) : t(k('home_day_empty'))}</p>}
        </li>)}
      </ol>}
      {home.beyond ? <p className="text-sm">
        <span className="text-muted-foreground">{t(k('home_beyond'), {date: ui.formatDay(home.beyond.when.day)})} · </span>{itemLink(home.beyond.item)}
      </p> : windowEmpty && <Notice text={t(k('home_beyond_none'))} />}
    </CardContent>
  </Card>;

  const waitRow = (item: WaitItem) => {
    const link = item.contact
      ? <EntryLink entry="contacts" search={`?contact=${encodeURIComponent(item.contact.id)}`}>{item.contact.name}</EntryLink>
      : <EntryLink entry="board" search={recordSearch(item.record!)}>{recordName(item.record!)}</EntryLink>;
    const facts: string[] = [];
    if (item.lastContact) facts.push(t(k('home_wait_last_contact'), {date: ui.formatDay(item.lastContact.day), channel: t(k(`channel.${item.lastContact.channel}`), {defaultValue: item.lastContact.channel})}));
    if (item.followUp) facts.push(t(k('home_wait_follow_up'), {date: ui.formatDay(item.followUp.day), label: deadlineDisplay(ui, item.followUp.deadline).label}));
    else if (item.followUpArrived) facts.push(t(k('home_wait_follow_up_arrived')));
    else facts.push(t(k('home_wait_no_follow_up')));
    if (item.nextStep) facts.push(t(k('home_wait_next_step'), {text: item.nextStep}));
    return <li key={item.key} className="flex min-w-0 flex-col gap-0.5 break-words py-1.5">
      <span>{link}<span className="text-muted-foreground"> · {t(k(item.status))}</span></span>
      <span className="text-xs text-muted-foreground">{facts.join(' · ')}</span>
    </li>;
  };
  const waitingCard = home && (home.waiting.length > 0 || contacts === null) && <Card role="region" aria-label={t(k('home_waiting'))} className="mb-0 px-4 pt-3 pb-2 md:px-5 md:pt-4">
    <CardHeader className="mb-1"><CardTitle>{t(k('overview_waiting'), {count: home.waiting.length})}</CardTitle></CardHeader>
    <CardContent className="space-y-1">
      {contacts === null && state(true)}
      <ul className="divide-y divide-border text-sm">{home.waiting.slice(0, WAITING_VISIBLE).map(waitRow)}</ul>
      {home.waiting.length > WAITING_VISIBLE && <details className="border-t border-border text-sm">
        <summary className="cursor-pointer rounded-sm py-1.5 font-medium max-md:min-h-[44px] max-md:py-3 focus-visible:outline-2 focus-visible:outline-ring">
          {t(k('home_more_waiting'), {count: home.waiting.length - WAITING_VISIBLE})}
        </summary>
        <ul className="divide-y divide-border">{home.waiting.slice(WAITING_VISIBLE).map(waitRow)}</ul>
      </details>}
    </CardContent>
  </Card>;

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

  const opportunitiesEmpty = opportunities != null && !available.length;
  const newOpportunities = <Card className="mb-0 px-4 py-2 md:px-5 md:py-3">
    <CardHeader className="mb-0"><CardTitle>
      <EntryLink entry="opportunities">
        <span className="flex flex-col gap-0.5">
          {t(k('new_opportunities'))}
          {opportunitiesEmpty && <span className="text-xs font-normal normal-case tracking-normal">
            {t(k('overview_opportunities_empty'))}
          </span>}
        </span>
      </EntryLink>
    </CardTitle></CardHeader>
    <CardContent className="space-y-2">
      {ctx.projectCanWrite && ui.renderAgentSetup({label: k('find_opportunities'), setupEntry: 'board', hideWhenUnconfigured: true})}
      {opportunities == null ? state(opportunities === null) : !opportunitiesEmpty &&
        <OpportunitiesPreview ctx={ctx} items={[...urgent.map(({item}) => item), ...available.filter(item => !urgentIds.has(item.id))].slice(0, 3)} urgentIds={urgentIds} />}
    </CardContent>
  </Card>;

  return <div className="flex min-w-0 flex-col gap-3 md:gap-4">
    {ui.renderOverviewGmailNotice?.()}
    {searchIssue && <div className="flex flex-wrap items-center gap-x-3 rounded-md border border-border bg-muted px-3 py-2 text-sm">
      <span role="status">{t(k(searchIssue))}</span>
      <EntryLink entry="opportunities" search="?view=search">{t(k('search_attention'))}</EntryLink>
      {scheduleFailed && <Button size="sm" variant="ghost" className={touch} onClick={retryRead}>{t(k('retry'))}</Button>}
    </div>}
    {nowCard}
    {nextCard}
    {waitingCard}
    {newOpportunities}
    {(replies.length > 0 || contacts === null) && <Card className="mb-0">
      <CardHeader><CardTitle>{t(k('overview_correspondence'))}</CardTitle></CardHeader>
      <CardContent>{contacts === null ? state(true) : <ul className="divide-y divide-border text-sm">
        {replies.slice(0, 5).map(row => <li key={row.key} className="break-words py-1">{row.content}</li>)}
      </ul>}</CardContent>
    </Card>}
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <EntryLink entry="board">{t(k('application_progress'))}</EntryLink>
      {ui.ProjectUpdatesLink && <ui.ProjectUpdatesLink />}
    </div>
    {ui.renderAgentSetup(undefined, {compact: true})}
  </div>;
}
