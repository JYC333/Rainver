import type {ServerConfig} from '../../config.js';
import {operationTransaction} from '../../db/operationTransaction.js';
import {getDbPool} from '../../db/pool.js';
import {withTransaction} from '../../db/tx.js';
import { contentRowDecision } from "../access/contentRowAccess.js";
import {instanceUpdatePending} from '../deployment/drainAdmission.js';
import {emitProjectNotification} from '../notifications/projectDelivery.js';
import type {Queryable} from '../routeUtils/common.js';
import {sessionActor} from '../systemActions/operations/actor.js';
import {withPluginDb} from './operationDb.js';
import {lockOperationPluginScope} from './operationEnablement.js';
import {operationPackageFacts} from './registry.js';
import {applicationRecipients, phdNoticeKey, phdRecipientAdmitted} from './phdSearchNotices.js';
import {isPluginProjectBound} from './projectBindings.js';
import {reopenedTaskAt} from './taskReopening.js';
import {type PendingOfficial,activeItem, reminderPreference, openTask, phdScheduleItems, scheduledDate, type PhdScheduleItem, type ScheduledTask} from './phdItemSchedule.js';

const plugin = 'phd_application';
const dayMs = 86_400_000;
type Recipient = {space_id: string; project_id: string; user_id: string};
type ReminderTask = ScheduledTask & {id: string; title: string; responsible: boolean};
type DigestEntry = {item: PhdScheduleItem; day: string | null; days: number | null};

function reviewPriority({item, days}: DigestEntry) {
  if (item.review_at || item.effective_state === 'review') return 0;
  if (days !== null && days <= 7) return 1;
  if (item.effective_state === 'waiting') return 2;
  return 3;
}

function nextAction({item}: DigestEntry) {
  if (item.review_at || item.effective_state === 'review') return 'Verify the conflicting evidence before relying on a date';
  if (item.effective_state === 'waiting') return item.kind === 'references'
    ? 'Check which references are still missing' : 'Check whether the documents were received';
  switch (item.kind) {
    case 'funding': return 'Check eligibility and finish the funding application';
    case 'references': return 'Arrange the outstanding references';
    case 'supervisor_contact': return 'Follow up with the supervisor';
    case 'supplement': return 'Prepare the requested documents';
    case 'application': return 'Check the portal and finish the application';
    case 'interview': case 'meeting': return 'Confirm the time and prepare for the meeting';
    default: return 'Review the next open action';
  }
}

export async function scanPhdApplicationReminders(config: ServerConfig, now = new Date()): Promise<void> {
  if (!config.databaseUrl || !operationPackageFacts(config, plugin) || await instanceUpdatePending(config)) return;
  const db = getDbPool(config.databaseUrl);
  const recipients = await applicationRecipients(db,null);
  const errors: unknown[] = [];
  for (const recipient of recipients) {
    try {
      await withTransaction(db, tx => remind(tx, config, recipient, now));
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'PhD application reminder delivery failed');
}

async function remind(db: Queryable, config: ServerConfig, recipient: Recipient, now: Date) {
  const {space_id: spaceId, project_id: projectId, user_id: userId} = recipient;
  const scope = {spaceId, projectId, userId, now};
  const project = await db.query("SELECT id FROM projects WHERE id=$1 AND space_id=$2 AND status='active' AND deleted_at IS NULL FOR UPDATE", [projectId, spaceId]);
  if (!project.rows.length) return;
  await lockOperationPluginScope(db, plugin, spaceId, userId, config);
  if (!await isPluginProjectBound(db, plugin, spaceId, projectId, true) || !await phdRecipientAdmitted(db, config, spaceId, projectId, userId)) return;
  const port = operationTransaction(db);
  let items: PhdScheduleItem[] | null;
  let zone = 'UTC';
  let snoozes:Record<string,string> = {};
  const paused = (id:string) => Date.parse(snoozes[id] ?? '')>now.getTime();
  const resumed:{id:string;notice:PendingOfficial}[] = [];
  try {
    items = await withPluginDb(port.db, plugin, sessionActor(scope), async pdb => {
      const preference = await reminderPreference(pdb,projectId);
      if (preference && (!preference.enabled || preference.snooze_until && preference.snooze_until > now)) return null;
      zone = preference?.zone ?? zone;
      snoozes = preference?.item_snoozes ?? {};
      for (const [id,notice] of Object.entries(preference?.pending_official ?? {})) {
        if (notice.item && paused(notice.item)) continue;
        const current = await pdb.query(`SELECT a.id FROM applications a JOIN opportunities o
          ON o.space_id=a.space_id AND o.project_id=a.project_id AND o.id=a.opportunity_id AND o.project_shared
          WHERE a.space_id=current_setting('rainver.space_id') AND a.project_id=$1 AND a.id=$2 AND a.project_shared
          AND a.archived_at IS NULL AND a.status IN ('planning','preparing','ready')
          AND CASE WHEN $3::boolean THEN o.evidence #>> '{verification,status,state}'='closed'
            ELSE o.evidence #>> '{verification,status,state}' IS DISTINCT FROM 'closed'
              AND o.evidence #>> '{verification,deadline,at}'=$4 AND coalesce(o.evidence #> '{verification,conflicts}','[]')='[]'::jsonb END`,
          [projectId,id,notice.closed,notice.at]);
        if (current.rows.length) resumed.push({id,notice});
        await pdb.query(`UPDATE reminder_preferences SET pending_official=pending_official-$2::text
          WHERE space_id=current_setting('rainver.space_id') AND user_id=current_setting('rainver.user_id') AND project_id=$1`,[projectId,id]);
      }
      return phdScheduleItems(pdb,projectId);
    });
  } finally { port.close(); }
  if (!items) return;
  for (const {id,notice} of resumed) {
    await deliver(db,scope,notice.key,notice.title,notice.message,{kind:'application',id},[],'phd_opportunity_update');
  }
  const local = new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'});
  const today = local.format(now);
  const hour = Number(new Intl.DateTimeFormat('en-GB',{timeZone:zone,hour:'2-digit',hourCycle:'h23'}).format(now));
  const open: DigestEntry[] = [];
  const linkedTasks = items.flatMap(item => item.task_id ? [item.task_id] : []);
  const {rows: linked} = await db.query<ReminderTask>(`
    SELECT id,title,status,due_at,due_date_only,${reopenedTaskAt},coalesce(assigned_user_id,owner_user_id,created_by_user_id)=$4 AS responsible
    FROM tasks WHERE space_id=$1 AND project_id=$2 AND id=ANY($3::text[]) AND deleted_at IS NULL FOR SHARE`,
  [spaceId, projectId, linkedTasks, userId]);
  const taskById = new Map(linked.map(task => [task.id, task]));
  for (const item of items) {
    if (paused(item.id)) continue;
    const candidate = item.task_id ? taskById.get(item.task_id) : undefined;
    const task = candidate && await contentRowDecision(db, scope, 'task', candidate.id, {includeOversight: false}) === 'full'
      ? candidate : undefined;
    const actionable = item.visible && activeItem(item,task);
    const event = item.kind === 'interview' || item.kind === 'meeting';
    // A readable assigned Task is independent of its private application. Its reminder carries only Task facts.
    const taskReminder = !!task?.responsible && openTask(task) && (!item.visible || !event && activeItem(item, task));
    const taskDate = item.visible ? scheduledDate(item, task) : task?.due_at
      ? {at: task.due_at, day: task.due_date_only ? task.due_at.toISOString().slice(0,10) : null, official: false} : null;
    const date = scheduledDate(item);
    const distinctReview = item.effective_state === 'review' && (!taskDate || date?.at.getTime() !== taskDate.at.getTime() || !task || !openTask(task));
    const itemReminder = item.visible && item.owned && activeItem(item, task) && (!task || event || distinctReview);
    const due = (at: Date, lateAllowance = 0) => {
      const delta = at.getTime()-now.getTime();
      return delta >= -lateAllowance && delta <= dayMs;
    };
    if (item.visible && item.effective_state==='waiting' && task?.status!=='cancelled' && (item.mail_progress_at || !task && !date && item.kind!=='funding')) {
      const day = date?.day ?? (date && local.format(date.at));
      open.push({item,day,days:day ? (Date.parse(day)-Date.parse(today))/dayMs : null});
    } else if (actionable) {
      if (item.review_at && item.review_at.getTime()>=now.getTime()-dayMs) {
        await deliver(db,scope,[item.id,'verify',item.review_at.toISOString()],'Verify conflicting official dates',
          `${item.title} · Check before ${item.review_at.toISOString()}`,{kind:'application',id:item.application_id});
      }
      const when = taskDate ?? date;
      const day = when?.day ?? (when && local.format(when.at));
      const days = day ? (Date.parse(day)-Date.parse(today))/dayMs : null;
      if (days === null || days >= -7 || item.review_at) open.push({item, day, days});
      const fresh = item.mail_progress_at && now >= item.mail_progress_at && now.getTime()-item.mail_progress_at.getTime() < dayMs;
      const target = {kind:'application' as const,id:item.application_id};
      const urgent = days !== null && days >= -1 && days <= 1;
      if (item.shared && !itemReminder && !taskReminder && when && due(when.at,dayMs)) {
        await deliver(db,scope,[item.id,when.at.toISOString(),'shared'],'Shared application due',
          `${item.title} · ${day}`,target);
      } else if (fresh && !urgent && item.effective_state === 'action') {
        await deliver(db,scope,[item.id,item.mail_progress_at,'request'],'Application action requested',item.title,target);
      }
      if (when && days !== null && days <= 0 && !event && item.effective_state === 'action') {
        // Old imports never start a campaign. Only a previously notified deadline repeats.
        const stamp = when.at.toISOString();
        const keys = [[item.id,stamp,'application'],[item.id,stamp,'shared'],[task?.id,stamp,'task']]
          .map(key=>'operational_alert:'+phdNoticeKey([userId,...key]));
        // Space repeats out after the first overdue days. Retire the campaign after two weeks.
        if (hour>=9 && hour<19 && (days===0 ? hour>=12 : [-1,-2,-4,-7,-14].includes(days)) && (await db.query(`SELECT id FROM activity_records
            WHERE space_id=$1 AND aggregate_key=ANY($2::text[])
              AND coalesce((payload_json->>'reminded_at')::timestamptz,occurred_at) <= $3::timestamptz - interval '12 hours'`,
          [spaceId,keys,now])).rows.length) {
          await deliver(db,scope,[item.id,stamp,'repeat',today], 'Application still due',`${item.title} · ${day}`,target);
        }
      }
    }
    if (taskReminder && taskDate && due(taskDate.at, dayMs)) {
      const stamp = taskDate.at.toISOString();
      await deliver(db, scope, [task.id, stamp, 'task'], 'Project task due',
        `${task.title} · ${taskDate.day ?? stamp}`, {kind: 'task', id: task.id},
        [[item.id, stamp, 'application'], ...(item.prior_task_id ? [[item.prior_task_id, stamp, 'task']] : [])]);
    }
    if (itemReminder && date && due(date.at,event ? 0 : dayMs)) {
      const title = item.kind === 'interview' ? 'PhD interview coming up' : item.kind === 'meeting' ? 'PhD meeting coming up'
        : 'PhD application deadline coming up';
      const stamp = date.at.toISOString();
      const alias = date.official ? item.opportunity_id : item.task_id ?? item.prior_task_id;
      await deliver(db, scope, [item.id, stamp, 'application'], title,
        `${item.title} · ${date.day ?? stamp}${date.official && item.official_source ? ' · ' + item.official_source : ''}`,
        {kind: 'application', id: item.application_id},
        alias ? [[alias, stamp, date.official ? 'application' : 'task']] : []);
    }
  }
  if (hour >= 9 && hour < 19 && open.length) {
    const weekly = new Date(today).getUTCDay() === 1;
    const waiting = open.filter(({item})=>item.effective_state==='waiting').length;
    const review = open.filter(entry=>reviewPriority(entry)===0).length;
    const first = open.sort((a,b)=>reviewPriority(a)-reviewPriority(b)
      || (a.days ?? Infinity)-(b.days ?? Infinity))[0]!;
    const advice = ({item,day,days}:DigestEntry) => {
      const risk = item.review_at ? 'Conflicting dates, verify by '+local.format(item.review_at)
        : days===null ? 'No confirmed deadline' : days<0 ? 'Overdue since '+day : 'Due '+day;
      const action = days!==null && days<0 && !item.review_at && item.effective_state==='action'
        ? 'Check whether late submission is accepted before continuing' : nextAction({item,day,days});
      return [item.title,item.program_status.replaceAll('_',' '),item.label ?? item.kind,risk,action].join(' · ');
    };
    const week = open.filter(({days})=>days!==null && days<=7);
    const priorities = open.slice(0,weekly ? 3 : 1).map(advice);
    if (weekly && week.length>1) priorities.push('Check for overlapping deadlines and request missing documents before starting new applications');
    const funding = week.filter(({item})=>item.kind==='funding').length;
    const references = open.filter(({item})=>item.kind==='references').length;
    await deliver(db,scope,[projectId,today,'digest'],weekly?'Weekly application review':'Daily application summary',
      [`${open.length} open · ${waiting} waiting · ${review} to verify`,
        ...(weekly ? [`${week.length} overdue or due within 7 days, including ${funding} funding · ${references} reference requests open`] : []),
        ...priorities].join(' · '),
      {kind:'application',id:first.item.application_id});
  }
  const tasks = await db.query<{id: string; title: string; due_at: Date; due_date_only: boolean}>(`
    SELECT id,title,due_at,due_date_only FROM tasks WHERE space_id=$1 AND project_id=$2 AND assigned_user_id=$3 AND NOT (id=ANY($6::text[]))
      AND deleted_at IS NULL AND status NOT IN ('done','cancelled')
      AND due_at > $4::timestamptz AND due_at <= $5::timestamptz
      ORDER BY due_at,id FOR SHARE`,
    [spaceId, projectId, userId, new Date(now.getTime() - dayMs).toISOString(), now.toISOString(), linkedTasks]);
  for (const task of tasks.rows) {
    if (await contentRowDecision(db, scope, 'task', task.id, {includeOversight: false}) !== 'full') continue;
    const dueAt = task.due_at.toISOString();
    await deliver(db, scope, [task.id, dueAt, 'task'], 'Project task due',
      `${task.title} · ${task.due_date_only ? dueAt.slice(0, 10) : dueAt}`, {kind: 'task', id: task.id});
  }
}

async function deliver(db: Queryable, scope: {spaceId: string; projectId: string; userId: string; now:Date}, key: unknown[], title: string, message: string, target: {kind: 'application' | 'task'; id: string}, priorKeys: unknown[][] = [], kind:'phd_application_reminder'|'phd_opportunity_update'='phd_application_reminder') {
  const dedupeKey = phdNoticeKey([scope.userId, ...key]);
  const keys = [dedupeKey, ...priorKeys.map(prior => phdNoticeKey([scope.userId, ...prior]))];
  const existing = await db.query('SELECT id FROM activity_records WHERE space_id=$1 AND aggregate_key=ANY($2::text[])',
    [scope.spaceId, keys.map(key => 'operational_alert:' + key)]);
  if (existing.rows.length) return;
  // Derived reminders have no runs: only their notice is decided, as the work itself (ADR 0040) — the Project active and
  // its person still reading it, read now.
  const {workCapabilityRefusal} = await import('../access/workSubjects.js');
  if (await workCapabilityRefusal(db, 'phd_reminders', scope.spaceId, scope.projectId, 'notify', scope.userId)) return;
  await emitProjectNotification(db, {projectId: scope.projectId, eventKey: dedupeKey, alert: {...scope, kind, dedupeKey, title, message, sourceTaskId: target.kind === 'task' ? target.id : undefined,
    payload: {reminded_at:scope.now.toISOString(),...(target.kind === 'application' ? {application_id: target.id} : {})}}});
}
