import { isMeetingKind, type ApplicationItemState } from '../../domain';
import type { Contact } from './records';
import type { NextTask } from './viewKit';

/**
 * The PhD home's fixed, explainable ordering over data the Project already holds:
 * application records and their deadlines, readable Board Tasks (date, start,
 * status, priority) and contact history. Nothing here is inferred by an Agent and
 * nothing is written. Browser-safe and pure; `dayOf` supplies the local calendar day.
 */
export type Deadline = {
  revision: number; duplicate_of?:string|null; official_task_changed?:boolean;
  id: string; kind: string; label: string | null; due_on: string | null; official_at?: string; source_kind?: string;
  task_id: string | null; state: ApplicationItemState; attended?: boolean; settlement_pending?: boolean; task_unavailable?: boolean; task_open?: boolean;
};
export type OverviewRecord = {
  id: string; revision?: number; track: string; institution: string; program: string; status: string;
  submission: string | null; archived?: boolean; opportunity_closed: boolean; pending_materials: number; items: Deadline[];
};
/** A verified strong match whose fixed deadline is within the promotion window. */
export interface UrgentOpportunity { id: string; title: string; at: string }

/** A date-only value is a calendar day in every zone; an instant also keeps its exact time. */
export interface When { day: string; at?: number }
export type ItemKind = 'deadline' | 'meeting' | 'attendance' | 'task' | 'offer' | 'closed'
  | 'materials' | 'opportunity' | 'follow_up';
export type ItemState = 'open' | 'overdue' | 'done' | 'closed';
export interface HomeItem {
  key: string;
  kind: ItemKind;
  /** Now ordering: 0 dated, 1 explicitly prioritised without a date, 2 other undated work. */
  tier: 0 | 1 | 2;
  state: ItemState;
  due?: When;
  start?: When;
  /** Whether the start date has arrived (only set when the item has one). */
  started?: boolean;
  record?: OverviewRecord;
  deadline?: Deadline;
  task?: NextTask;
  opportunity?: UrgentOpportunity;
  priority?: 'urgent' | 'high';
  sourceAt?: number;
  /** Attendance: whether the server accepts a confirmation yet (its UTC date has passed). */
  confirmable?: boolean;
}
export interface WaitItem {
  deadline?:Deadline;
  key: string;
  record?: OverviewRecord;
  /** Translation key under the package namespace for what is awaited. */
  status: string;
  contact?: Contact;
  lastContact?: { day: string; channel: string };
  /** The earliest recorded date not yet reached (decision, references). */
  followUp?: { day: string; deadline: Deadline };
  /** A recorded date has been reached; its item is in Now. */
  followUpArrived?: boolean;
  nextStep?: string | null;
}
/**
 * One dated point of an item on the agenda. Work whose start and due fall on different days has
 * two entries, each on its own day with its own time and mark; on one day it has a single entry.
 */
export interface AgendaEntry { key: string; item: HomeItem; when: When; mark?: 'start' | 'due' }
export interface HomeSchedule {
  today: string;
  now: HomeItem[];
  days: { day: string; entries: AgendaEntry[] }[];
  /** The first dated entry after the window, when one is recorded. */
  beyond: AgendaEntry | null;
  waiting: WaitItem[];
  /** The next instant at which this projection can change: a recorded time, or the next local or UTC day. */
  refreshAt: number;
}

export const WINDOW_DAYS = 7;
const preparation = new Set(['planning', 'preparing', 'ready']);
const awaitingResult = new Set(['submitted', 'under_review', 'waitlisted']);
const explicitPriority: Record<string, 'urgent' | 'high'> = { urgent: 'urgent', high: 'high' };

export function localDay(ms: number) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
export function addDays(day: string, count: number) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + count);
  return d.toISOString().slice(0, 10);
}
export function daysBetween(from: string, to: string) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}
/** Whether an instant falls on a local day of the agenda window (today and the next six days) or before it. */
export function byWindowEnd(at: string | number, now: number, dayOf: (ms: number) => string = localDay) {
  return dayOf(typeof at === 'number' ? at : Date.parse(at)) <= addDays(dayOf(now), WINDOW_DAYS - 1);
}
/** The first instant after `now` that `dayOf` places on a later day (DST-safe: searched, not assumed to be 24h). */
export function nextDayStart(now: number, dayOf: (ms: number) => string = localDay) {
  const today = dayOf(now);
  let low = now, high = now + 36 * 3_600_000;
  while (dayOf(high) === today) high += 36 * 3_600_000;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (dayOf(middle) === today) low = middle; else high = middle;
  }
  return high;
}

const compareWhen = (a: When, b: When) => a.day.localeCompare(b.day) || (a.at ?? Infinity) - (b.at ?? Infinity);
const priorityRank = (item: HomeItem) => item.priority === 'urgent' ? 0 : item.priority === 'high' ? 1 : 2;
const bySource = (a: HomeItem, b: HomeItem) => (a.sourceAt ?? Infinity) - (b.sourceAt ?? Infinity) || a.key.localeCompare(b.key);

/** Now: dated work by its date, then explicitly prioritised undated work, then the rest; ties by source time and key. */
export function compareNow(a: HomeItem, b: HomeItem) {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.tier === 0) return compareWhen(a.due!, b.due!) || bySource(a, b);
  if (a.tier === 1) return priorityRank(a) - priorityRank(b) || bySource(a, b);
  return bySource(a, b);
}
const compareAgenda = (a: AgendaEntry, b: AgendaEntry) => compareWhen(a.when, b.when) || bySource(a.item, b.item) || a.key.localeCompare(b.key);
/** The agenda points of an item: start and due on their own days, or one point when they share a day. */
function agendaPoints(item: HomeItem): Omit<AgendaEntry, 'item' | 'key'>[] {
  const { start, due } = item;
  const dueMark = item.kind === 'meeting' || item.kind === 'follow_up' ? undefined : 'due' as const;
  if (start && due && start.day !== due.day) return [{ when: start, mark: 'start' }, { when: due, mark: dueMark }];
  if (start && (!due || !item.started)) return [{ when: start, mark: 'start' }];
  return due ? [{ when: due, mark: dueMark }] : [];
}

export function buildHomeSchedule(input: {
  now: number;
  records: OverviewRecord[];
  tasks: NextTask[];
  contacts: Contact[];
  urgentOpportunities?: UrgentOpportunity[];
  dayOf?: (ms: number) => string;
}): HomeSchedule {
  const { now } = input;
  const dayOf = input.dayOf ?? localDay;
  const today = dayOf(now);
  const windowEnd = addDays(today, WINDOW_DAYS - 1);
  // The server accepts attendance once the meeting's UTC date has passed, which can be later than the local day.
  const utcToday = new Date(now).toISOString().slice(0, 10);
  const nowItems: HomeItem[] = [];
  const agenda: AgendaEntry[] = [];
  const later: AgendaEntry[] = [];
  const waiting: WaitItem[] = [];
  // Every recorded time is a moment the projection can change (a start arrives, work becomes overdue).
  const instants: number[] = [];
  const instant = (value: string): When => {
    const at = Date.parse(value);
    instants.push(at);
    return { day: dayOf(at), at };
  };
  /** A Task's date-only due value covers its stored UTC day, as on the Task pages. */
  const taskDue = (task: NextTask): When | undefined =>
    !task.due_at ? undefined : task.due_date_only ? { day: task.due_at.slice(0, 10) } : instant(task.due_at);
  const deadlineDue = (deadline: Deadline): When | undefined => deadline.official_at ? instant(deadline.official_at) : deadline.due_on ? {day: deadline.due_on} : undefined;

  const arrived = (when: When) => when.at !== undefined ? when.at <= now : when.day <= today;
  const overdue = (when: When) => when.at !== undefined ? when.at < now : when.day < today;
  /** Puts each of the item's dated points on its own agenda day, or (open work only) after the window. */
  const schedule = (item: HomeItem, open = true) => {
    for (const point of agendaPoints(item)) {
      const entry = { key: point.mark ? `${item.key}:${point.mark}` : item.key, item, ...point };
      if (point.when.day >= today && point.when.day <= windowEnd) agenda.push(entry);
      else if (open && point.when.day > windowEnd) later.push(entry);
    }
  };
  /** Places open work: Now once its start has arrived (or it has none), and on the agenda by its start and due. */
  const place = (item: HomeItem) => {
    const { start, due } = item;
    if (start) item.started = arrived(start);
    schedule(item);
    if (start && !item.started && !(due && arrived(due))) return;
    item.tier = due ? 0 : item.priority ? 1 : 2;
    if (due && overdue(due)) item.state = 'overdue';
    nowItems.push(item);
  };
  /** Completed work stays on its agenda days within the window, marked done. */
  const placeDone = (item: HomeItem) => {
    if (item.start) item.started = arrived(item.start);
    schedule(item, false);
  };

  /** The latest recorded contact with anyone linked to this application, as recorded; nothing is inferred. */
  const lastContactOf = (recordId: string): { lastContact?: { day: string; channel: string } } => {
    const events = input.contacts.flatMap(contact => contact.last_event && contact.application_ids.includes(recordId) ? [contact.last_event] : []);
    const latest = events.sort((a, b) => b.occurred_on.localeCompare(a.occurred_on))[0];
    return latest ? { lastContact: { day: latest.occurred_on, channel: latest.channel } } : {};
  };
  const boardTasks = new Map(input.tasks.map(task => [task.id, task]));
  const represented = new Set<string>();
  for (const record of input.records) {
    if (record.archived) continue;
    if (preparation.has(record.status) && record.opportunity_closed) {
      nowItems.push({key: `${record.id}:closed`, kind: 'closed', tier: 2, state: 'closed', record});
    }
    if (record.status === 'interview' && !record.items.some(d => isMeetingKind(d.kind) && d.state !== 'cancelled')) {
      waiting.push({key: record.id, record, status: 'overview_interview_unscheduled', ...lastContactOf(record.id)});
    }
    if (awaitingResult.has(record.status)) {
      waiting.push({key: record.id, record, status: `status.${record.status}`, ...lastContactOf(record.id)});
    }
    for (const d of record.items) {
      if (d.duplicate_of) continue;
      const task = d.task_id ? boardTasks.get(d.task_id) : undefined;
      if (task && d.state !== 'review' && !d.task_open) represented.add(task.id);
      if (d.state === 'cancelled' && !d.settlement_pending) continue;
      const due = deadlineDue(d);
      const key = `${record.id}:${d.id}`;
      const start = task?.start_after ? instant(task.start_after) : undefined;
      const priority = task?.priority ? explicitPriority[task.priority] : undefined;
      const item: HomeItem = {key, kind: 'deadline', tier: 2, state: 'open', record, deadline: d, task, due, start, priority,
        ...(task?.updated_at && {sourceAt: Date.parse(task.updated_at)})};
      if (isMeetingKind(d.kind)) {
        if (d.state === 'event' && !d.attended && due && due.day < today) {
          nowItems.push({...item, kind: 'attendance', tier: 0, confirmable: !!d.due_on && d.due_on < utcToday});
        } else if (due) {
          schedule({...item, kind: 'meeting', state: d.attended || d.state === 'done' ? 'done' : 'open'}, d.state !== 'done' && !d.attended);
        }
        continue;
      }
      if (d.state === 'waiting') {
        const automatic = d.kind === 'funding' && record.submission === 'automatic';
        // A reminder point may be on the agenda while the item waits for somebody else.
        if (due) schedule({...item, kind: 'follow_up'});
        waiting.push({key, record, deadline:d,
          status: automatic ? 'overview_automatic_funding' : d.kind === 'references' ? 'overview_waiting_references' : 'overview_item_waiting',
          ...(due && {followUp: {day: due.day, deadline: d}, followUpArrived: arrived(due)}), ...lastContactOf(record.id)});
        continue;
      }
      if (d.kind === 'offer_reply') item.kind = 'offer';
      else if (d.kind === 'supervisor_contact' && task) item.kind = 'task';
      if (d.state === 'done' && !d.settlement_pending) { placeDone({...item, state: 'done'}); continue; }
      place(item);
    }
  }
  for (const task of input.tasks) {
    if (task.status === 'cancelled' || represented.has(task.id)) continue;
    const due = taskDue(task);
    const start = task.start_after ? instant(task.start_after) : undefined;
    const priority = task.priority ? explicitPriority[task.priority] : undefined;
    const item: HomeItem = { key: task.id, kind: 'task', tier: 2, state: 'open', task, ...(due && { due }), ...(start && { start }),
      ...(priority && { priority }), ...(task.updated_at && { sourceAt: Date.parse(task.updated_at) }) };
    if (task.status === 'done') { item.state = 'done'; placeDone(item); continue; }
    place(item);
  }
  // A promoted match is current work near its deadline; its closing day is also on the agenda.
  for (const opportunity of input.urgentOpportunities ?? []) {
    const due = instant(opportunity.at);
    const item: HomeItem = { key: opportunity.id, kind: 'opportunity', tier: 0, state: overdue(due) ? 'overdue' : 'open', opportunity, due };
    nowItems.push(item);
    schedule(item);
  }

  const active = new Set(input.records.filter(record => !record.archived && !['accepted','declined','withdrawn','rejected'].includes(record.status)).map(record => record.id));
  for (const contact of input.contacts) {
    const event = contact.last_event;
    if (!event || event.direction !== 'outbound' || event.response !== 'awaiting') continue;
    if (contact.application_ids.length && !contact.application_ids.some(id => active.has(id))) continue;
    waiting.push({ key: contact.id, contact, status: 'response.awaiting',
      lastContact: { day: event.occurred_on, channel: event.channel }, nextStep: event.next_step });
  }
  waiting.sort((a, b) => (a.followUp?.day ?? '￿').localeCompare(b.followUp?.day ?? '￿')
    || (a.lastContact?.day ?? '￿').localeCompare(b.lastContact?.day ?? '￿') || a.key.localeCompare(b.key));

  nowItems.sort(compareNow);
  agenda.sort(compareAgenda);
  later.sort(compareAgenda);
  const days = Array.from({ length: WINDOW_DAYS }, (_, index) => {
    const day = addDays(today, index);
    return { day, entries: agenda.filter(entry => entry.when.day === day) };
  });
  const utcTomorrow = Date.parse(`${addDays(utcToday, 1)}T00:00:00Z`);
  // A recorded time is reached when `now` equals it; it becomes overdue just after.
  const refreshAt = Math.min(nextDayStart(now, dayOf), utcTomorrow, ...instants.filter(at => at >= now).map(at => at + 1));
  return { today, now: nowItems, days, beyond: later[0] ?? null, waiting, refreshAt };
}

/** Why an item is in front of the person, as one word: the groups of the full list. */
export type Band = 'urgent' | 'today' | 'review' | 'next' | 'attendance';
export function bandOf(item: HomeItem, today: string): Band {
  const d = item.deadline;
  if (item.kind === 'attendance') return 'attendance';
  if (item.kind === 'closed' || d?.state === 'review' || d?.settlement_pending || d?.official_task_changed || d?.task_unavailable) return 'review';
  if (item.state === 'overdue' || item.priority === 'urgent' || (item.due?.day === addDays(today, 1) && !item.started)) return 'urgent';
  return item.due?.day === today || item.started ? 'today' : 'next';
}

/** Days either side of today within which a date counts as close. */
const NEAR_DAYS = 3;
/**
 * What to show first: today's work and meetings, then what is closest to its date (a day late before
 * a month late), then supplements and offers somebody is waiting for, then records to check, then the
 * rest in the Now order. Confirming a past meeting is bookkeeping and has its own place.
 */
export function prioritise(home: HomeSchedule): HomeItem[] {
  // A meeting whose start and date fall on two of these days has an agenda entry on each; it is one thing to do.
  const meetings = [...new Map(home.days.slice(0, NEAR_DAYS + 1).flatMap(({entries}) => entries)
    .filter(({item}) => item.kind === 'meeting' && item.state === 'open').map(({item}) => [item.key, item] as const)).values()];
  const rank = (item: HomeItem): [number, number, number] => {
    const distance = item.due ? daysBetween(home.today, item.due.day) : item.priority === 'urgent' ? 1 : Infinity;
    const asked = item.deadline?.kind === 'supplement' || item.kind === 'offer';
    const tie = item.state === 'overdue' ? 0 : asked || item.kind === 'meeting' ? 1 : 2;
    if (distance === 0) return [0, 0, tie];
    if (item.state === 'overdue' || distance <= NEAR_DAYS || item.priority === 'urgent') return [1, Math.min(Math.abs(distance), 365), tie];
    if (asked) return [2, 0, 0];
    if (bandOf(item, home.today) === 'review') return [3, 0, 0];
    return [item.started || item.priority ? 4 : 5, 0, 0];
  };
  return [...home.now.filter(item => item.kind !== 'attendance'), ...meetings]
    .map((item, index) => ({item, index, rank: rank(item)}))
    .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2] - b.rank[2] || a.index - b.index)
    .map(({item}) => item);
}
