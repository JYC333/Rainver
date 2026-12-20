import {randomUUID} from 'node:crypto';
import {PluginOperationRefusal, type PluginOperationContext, type Queryable} from '@rainver/protocol';
import {isMeetingKind, type ApplicationItemState} from '../../domain.js';

const space = "current_setting('rainver.space_id')";
const person = "current_setting('rainver.user_id')";
export const itemScope = `space_id=${space} AND project_id=$1`;
export type ItemParent = {
  id: string; user_id: string; institution: string; program: string; track: string; submission: string | null;
  status: string; project_shared: boolean;
};
type ItemRow = {
  id: string; application_id: string; kind: string; label: string | null; due_on: string | null;
  identity_key: string | null; official_task_at: Date | null; settled_task_at: Date | null; auto_cancelled_at: Date | null;
  task_id: string | null; state: ApplicationItemState;
  revision: number; source_kind: string; evidence: string | null; material_id: string | null;
  duplicate_of: string | null; review_reason: string | null; attended: boolean; prior_task_id?: string | null;
};
type Schedule = {
  effective_state: ApplicationItemState; official_at: Date | null; official_day: string | null;
  settlement_at: Date | null; can_reopen: boolean; available_official_at: Date | null;
};
export type ApplicationItem = Pick<ItemRow, 'id' | 'kind' | 'label' | 'due_on' | 'task_id' | 'state' | 'revision'
  | 'source_kind' | 'evidence' | 'material_id' | 'duplicate_of' | 'review_reason' | 'attended'> & {
  can_reopen?: boolean; available_official_at?: string; official_at?: string; task_unavailable?: boolean; task_open?: boolean; settlement_pending?: boolean; official_task_changed?: boolean;
};
type Context = PluginOperationContext;
export const itemError = (reason: string) => new PluginOperationRefusal('conflict', reason);
export const initialItemState = (kind: string, waiting?: boolean): ApplicationItemState =>
  isMeetingKind(kind) ? 'event' : (waiting ?? ['decision', 'references'].includes(kind)) ? 'waiting' : 'action';

const closedTask = (task: {status?: string}) => task.status === 'done' || task.status === 'cancelled';
const terminal = (state: string) => state === 'done' || state === 'cancelled';
const primaryKind = (app: ItemParent) => app.track === 'funding' ? 'funding' : 'application';
const normalized = (label?: string | null) => (label ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
export function itemIdentity(app: ItemParent, item: Pick<ItemRow, 'kind' | 'label' | 'due_on' | 'material_id'>) {
  return item.kind === primaryKind(app) ? 'submission' : item.kind === 'offer_reply' ? 'offer_reply'
    : JSON.stringify([item.kind, item.material_id, normalized(item.label), isMeetingKind(item.kind) ? item.due_on : null]);
}

function taskDate(row: ItemRow, schedule: Schedule, task?: {due_at?: string | null}) {
  const official = schedule.official_at?.toISOString();
  const followsOfficial = !!official && (!task?.due_at || task.due_at === row.official_task_at?.toISOString());
  return { due: followsOfficial ? official : task?.due_at ?? row.due_on,
    official: followsOfficial, officialChanged: followsOfficial && !!task?.due_at && task.due_at !== official };
}

/** A completed external fact can leave an open Task to a person. A later
 * Task reopening fences settlement so a manually reopened Task stays open. */
function pendingSettlement(row: ItemRow, schedule: Schedule, task: {status?: string; reopened_at?: string | null}) {
  return row.state === 'action' && terminal(schedule.effective_state) && !closedTask(task)
    && !!schedule.settlement_at
    && (!row.settled_task_at || row.settled_task_at < schedule.settlement_at)
    && (!task.reopened_at || Date.parse(task.reopened_at) < schedule.settlement_at.getTime());
}

async function readSchedule(db: Queryable, project: string, row: ItemRow) {
  return (await db.query<Schedule>(`SELECT effective_state,official_at,official_day,settlement_at,can_reopen,available_official_at FROM application_item_schedule
    WHERE ${itemScope} AND application_id=$2 AND id=$3`, [project, row.application_id, row.id])).rows[0]!;
}

export async function checkSubmissionItem(ctx: Context, project: string, app: ItemParent, id:string, revision:number) {
  const row = await lockItem(ctx.db,project,app.id,id);
  const schedule = await readSchedule(ctx.db,project,row);
  const task = row.task_id ? await ctx.core!.taskEdits!.read({project_id:project,task_id:row.task_id}) : undefined;
  if (row.revision !== revision || row.duplicate_of || row.kind !== primaryKind(app)
    || row.state !== 'action' || schedule.effective_state !== 'action'
    || (row.task_id && (!task || closedTask(task) || taskDate(row,schedule,task).officialChanged))) {
    throw itemError('revision_conflict');
  }
}

export async function readItems(ctx: Context, project: string, applications: string[]) {
  const grouped = new Map<string, ApplicationItem[]>();
  if (!applications.length) return grouped;
  const rows = (await ctx.db.query<ItemRow & Schedule>(`
    SELECT i.*,i.due_on::text,s.effective_state,s.official_at,s.official_day,s.settlement_at,s.can_reopen,s.available_official_at
    FROM application_items i JOIN application_item_schedule s USING(space_id,user_id,project_id,application_id,id)
    JOIN applications a ON (a.space_id,a.user_id,a.project_id,a.id)=(i.space_id,i.user_id,i.project_id,i.application_id)
    WHERE i.space_id=${space} AND i.project_id=$1 AND i.application_id=ANY($2::text[])
      AND (a.project_shared OR (NOT $3 AND a.user_id=${person}))
    ORDER BY i.created_at,i.id`, [project, applications, ctx.applicationRead!.projectOnly])).rows;
  for (const row of rows) {
    const {application_id, id, kind, label, due_on, revision, source_kind, evidence, material_id, duplicate_of, review_reason, attended} = row;
    const item: ApplicationItem = {id, kind, label, due_on, task_id: null, revision, source_kind, evidence,
      material_id, duplicate_of, review_reason, attended, state: row.effective_state};
    const task = row.task_id ? await ctx.core!.references!.resolve({type: 'task', id: row.task_id, includeTaskStatus: true}) : null;
    const date = taskDate(row, row, task ?? undefined);
    if (row.can_reopen) item.can_reopen = true;
    if (!date.official && row.available_official_at && (!row.task_id || task)) {
      item.available_official_at = row.available_official_at.toISOString();
    }
    if (date.official) {
      item.due_on = row.official_day;
      item.official_at = date.due!;
      item.source_kind = 'official';
      if (date.officialChanged) item.official_task_changed = true;
    } else if (task?.due_at && row.state !== 'review' && !isMeetingKind(kind)) {
      if (item.source_kind === 'official') item.source_kind = 'manual';
      item.due_on = task.due_at.slice(0,10);
      if (!task.due_date_only) item.official_at = task.due_at;
    }
    if (task) {
      item.task_id = task.id;
      if (pendingSettlement(row, row, task)) item.settlement_pending = true;
      if (row.kind === 'supplement' && !closedTask(task) && ['waiting','done'].includes(row.state)
        && !['cancelled','review'].includes(item.state)) item.state = 'action';
      if (item.state === 'action' || item.state === 'event') {
        if (task.status === 'cancelled') item.state = 'cancelled';
        if (task.status === 'done') item.state = kind === 'supplement' ? 'waiting' : 'done';
      }
      if (terminal(item.state) && !closedTask(task) && !item.settlement_pending) item.task_open = true;
    } else if (row.task_id && ctx.actor.principal.kind === 'user') {
      item.task_unavailable = true;
    }
    if (!grouped.has(application_id)) grouped.set(application_id, []);
    grouped.get(application_id)!.push(item);
  }
  for (const items of grouped.values()) {
    items.sort((a,b) => (a.due_on ?? '9999-12-31').localeCompare(b.due_on ?? '9999-12-31') || a.id.localeCompare(b.id));
  }
  return grouped;
}

export async function seedSubmission(db: Queryable, project: string, app: Pick<ItemParent, 'id' | 'user_id' | 'track' | 'submission'>) {
  await db.query(`INSERT INTO application_items (space_id,user_id,project_id,id,application_id,kind,state,identity_key)
    VALUES(${space},$2,$1,$3,$3,$4,$5,'submission')
    ON CONFLICT (space_id,project_id,application_id,identity_key) DO NOTHING`,
  [project, app.user_id, app.id, app.track === 'funding' ? 'funding' : 'application', app.submission === 'automatic' ? 'waiting' : 'action']);
}

export async function seedOffer(db: Queryable, project: string, app: ItemParent) {
  // A pre-existing decision date may have been entered as the reply deadline.
  // Promote it only when it is the sole candidate and an explicit reply item is absent.
  await db.query(`UPDATE application_items SET kind='offer_reply',identity_key='offer_reply',state='action',revision=revision+1,updated_at=now()
    WHERE ${itemScope} AND application_id=$2 AND kind='decision' AND state IN ('waiting','action')
      AND NOT EXISTS (SELECT 1 FROM application_items WHERE ${itemScope} AND application_id=$2 AND kind='offer_reply')
      AND (SELECT count(*) FROM application_items WHERE ${itemScope} AND application_id=$2 AND kind='decision' AND state IN ('waiting','action'))=1`, [project, app.id]);
  await db.query(`INSERT INTO application_items (space_id,user_id,project_id,id,application_id,kind,identity_key)
    SELECT ${space},$2,$1,$3,$4,'offer_reply','offer_reply'
    WHERE NOT EXISTS (SELECT 1 FROM application_items WHERE ${itemScope} AND application_id=$4 AND kind='offer_reply')
    ON CONFLICT DO NOTHING`, [project, app.user_id, randomUUID(), app.id]);
}

export async function lockItem(db: Queryable, project: string, appId: string, itemId: string) {
  const row = (await db.query<ItemRow>(`SELECT *,due_on::text FROM application_items WHERE ${itemScope} AND application_id=$2 AND id=$3 FOR UPDATE`,
    [project, appId, itemId])).rows[0];
  if (!row) throw itemError('item_unavailable');
  return row;
}

async function createActionTask(ctx: Context, project: string, app: ItemParent, item: {
  kind: string; label?: string | null; due_on?: string | null;
}) {
  const title = item.label || ({application: 'Submit application', funding: 'Submit funding application', supplement: 'Send supplementary material',
    references: 'Follow up references', offer_reply: 'Respond to offer', supervisor_contact: 'Contact supervisor'} as Record<string, string>)[item.kind] || 'Application follow-up';
  const task = await ctx.core!.tasks!.create({project_id: project, title: `${title} — ${app.institution}, ${app.program}`.slice(0, 300),
    ...(item.due_on ? {due_at: item.due_on} : {})});
  return task.task_id;
}

type NewItem = {
  kind: string; label?: string | null; due_on?: string | null; waiting?: boolean;
  evidence?: string; material_id?: string; createTask: boolean;
};
export async function createItem(ctx: Context, project: string, app: ItemParent, input: NewItem) {
  const kind = input.kind === 'decision' && app.status === 'offer' ? 'offer_reply' : input.kind;
  const submission = kind === (app.track === 'funding' ? 'funding' : 'application');
  if (submission && app.submission === 'automatic') throw itemError('no_submission');
  const active = !['declined', 'withdrawn', 'rejected'].includes(app.status);
  const state = initialItemState(kind, input.waiting ?? (input.createTask ? false : undefined));
  const material = input.material_id ? (await ctx.db.query<{ref_id: string | null; ref_type: string | null}>(
    `SELECT ref_id,ref_type FROM application_materials WHERE ${itemScope} AND application_id=$2 AND id=$3`,
    [project, app.id, input.material_id])).rows[0] : null;
  if (input.material_id && !material) throw itemError('material_unavailable');
  const key = itemIdentity(app, {kind, label: input.label ?? null, due_on: input.due_on ?? null, material_id: input.material_id ?? null});
  const rows = (await ctx.db.query<ItemRow>(`SELECT *,due_on::text FROM application_items WHERE ${itemScope} AND application_id=$2
    AND kind=$3 AND duplicate_of IS NULL AND review_reason IS DISTINCT FROM 'dismissed_legacy_date'
    ORDER BY id FOR UPDATE`, [project, app.id, kind])).rows;
  const existing = rows.filter(row => itemIdentity(app, row) === key);
  if (existing.length > 1 || existing[0]?.state === 'review') throw itemError('ambiguous_item');
  const prior = existing[0];
  const schedule = prior ? await readSchedule(ctx.db, project, prior) : undefined;
  const person = ctx.actor.principal.kind === 'user';
  const task = prior?.task_id && person ? await ctx.core!.taskEdits!.read({project_id: project, task_id: prior.task_id}) : undefined;
  if (prior && kind === 'supplement' && prior.state === 'waiting' && (!task || closedTask(task))) throw itemError('item_reopen_required');
  const reopenedSupplement = kind === 'supplement' && prior?.state === 'done' && task && !closedTask(task);
  if (prior && ((terminal(schedule!.effective_state) && !reopenedSupplement) || (task && closedTask(task)))) {
    throw itemError('item_reopen_required');
  }
  if (prior?.task_id && person && !task) throw itemError('item_task_unavailable');
  const date = prior && taskDate(prior, schedule!, task ?? undefined);
  const currentDate = date?.official ? schedule?.official_day : task?.due_at?.slice(0,10) ?? prior?.due_on;
  if (prior?.task_id && !person && input.due_on) throw itemError('item_task_date_person_required');
  if (currentDate && input.due_on && currentDate !== input.due_on) throw itemError('item_date_conflict');
  const due = input.due_on ?? prior?.due_on ?? null;
  const actionable = active && (prior?.state ?? state) === 'action'
    && (!submission || ['planning', 'preparing', 'ready'].includes(app.status))
    && (kind !== 'offer_reply' || app.status === 'offer');
  const officialAt = !due ? schedule?.official_at?.toISOString() : undefined;
  let taskId = prior?.task_id ?? null;
  let copiedOfficialAt = prior?.official_task_at?.toISOString() ?? null;
  const wantsTask = !taskId && input.createTask && actionable && app.project_shared;
  if (prior && (!input.due_on || (currentDate && (!date?.official || task?.due_at))) && !wantsTask) {
    const readable = taskId && await ctx.core!.references!.verify({type: 'task', id: taskId});
    return {item_id: prior.id, task_id: readable ? taskId : null, created: false, changed: false, revision: prior.revision};
  }
  if (wantsTask) {
    const reuse = material?.ref_type === 'task' ? material.ref_id : null;
    if (reuse) {
      if (!(await ctx.core!.references!.verify({type: 'task', id: reuse}))) throw itemError('reference_unavailable');
      if ((await ctx.db.query(`SELECT id FROM application_items WHERE ${itemScope} AND task_id=$2`, [project, reuse])).rows.length) {
        throw itemError('task_already_linked');
      }
      if (due || officialAt) {
        if (!person) throw itemError('item_task_date_person_required');
        const reused = await ctx.core!.taskEdits!.read({project_id: project, task_id: reuse});
        if (!reused || closedTask(reused)) throw itemError('item_task_unavailable');
        if (due || !reused.due_at) {
          await ctx.core!.taskEdits!.update({project_id: project, task_id: reuse, due_at: due ?? officialAt!});
          copiedOfficialAt = officialAt ?? null;
        }
      }
      taskId = reuse;
    } else {
      taskId = await createActionTask(ctx, project, app, {...input, kind, due_on: due ?? officialAt});
      copiedOfficialAt = officialAt ?? null;
    }
  }
  if (prior?.task_id && input.due_on && !task?.due_at && !prior.due_on) {
    if (!person) throw itemError('item_task_date_person_required');
    await ctx.core!.taskEdits!.update({project_id: project, task_id: prior.task_id, due_at: input.due_on});
  }
  const id = prior?.id ?? randomUUID();
  if (!prior) await ctx.db.query(`INSERT INTO application_items (space_id,user_id,project_id,id,application_id,kind,label,due_on,state,identity_key,evidence,material_id,task_id)
    VALUES(${space},$2,$1,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
  [project, app.user_id, id, app.id, kind, input.label ?? null, due, state, key, input.evidence ?? null, input.material_id ?? null, taskId]);
  else await ctx.db.query(`UPDATE application_items SET due_on=$4,task_id=$5,label=coalesce($6,label),evidence=coalesce($7,evidence),
    source_kind=CASE WHEN due_on IS DISTINCT FROM $4::date THEN 'manual' ELSE source_kind END,
    date_changed_at=CASE WHEN due_on IS DISTINCT FROM $4::date THEN now() ELSE date_changed_at END,
    official_task_at=$8,revision=revision+1,updated_at=now() WHERE ${itemScope} AND application_id=$2 AND id=$3`,
  [project, app.id, id, due, taskId, input.label ?? null, input.evidence ?? null, due ? null : copiedOfficialAt]);
  return {item_id: id, task_id: taskId, created: !prior, changed: true, revision: (prior?.revision ?? 0) + 1};
}

type ItemPatch = {due_on?: string | null; label?: string | null; evidence?: string;
  link_task?: boolean; kind?: string;
  transition?: 'sent' | 'confirmed' | 'complete' | 'cancel' | 'reopen' | 'settle_task' | 'sync_official_date' | 'follow_official_date'};
export async function updateItem(ctx: Context, project: string, app: ItemParent, row: ItemRow, input: ItemPatch) {
  const {transition} = input;
  if (row.duplicate_of) throw itemError('item_transition_invalid');
  const schedule = await readSchedule(ctx.db, project, row);
  if (ctx.actor.principal.kind !== 'user' && (input.due_on === null || input.evidence ||
      input.link_task !== undefined || (transition && transition !== 'cancel'))) throw itemError('item_person_required');
  const kind = input.kind ?? row.kind;
  if (kind !== row.kind && (['application', 'funding', 'offer_reply'].includes(row.kind) ||
      ['application', 'funding', 'offer_reply'].includes(kind) || (row.task_id && isMeetingKind(kind)))) {
    throw itemError('item_kind_fixed');
  }
  const follow = transition === 'follow_official_date';
  if (follow && (!schedule.available_official_at || input.due_on !== undefined || input.link_task)) throw itemError('item_transition_invalid');
  const dueOn = follow ? null : input.due_on === undefined ? row.due_on : input.due_on;
  const label = input.label === undefined ? row.label : input.label;
  const dateChanged = input.due_on !== undefined && input.due_on !== row.due_on;
  let state = kind === row.kind ? row.state : initialItemState(kind);
  let reviewReason = row.review_reason;
  let taskId = row.task_id;
  let officialTaskAt = row.official_task_at;
  let settledTaskAt = row.settled_task_at;
  let autoCancelledAt = row.auto_cancelled_at;
  const target = taskId ? {project_id: project, task_id: taskId} : null;
  const edits = ctx.core!.taskEdits!;
  const person = ctx.actor.principal.kind === 'user';
  if (target && !person && (input.due_on !== undefined || transition || input.link_task)) throw itemError('item_task_date_person_required');
  const task = target && person ? await edits.read(target) : undefined;
  if (target && person && task === null && (input.link_task || transition === 'cancel' || transition === 'reopen'
    || (transition === 'confirmed' && row.kind === 'supplement' && row.state === 'waiting'))) {
    taskId = null;
    officialTaskAt = null;
    settledTaskAt = null;
    autoCancelledAt = null;
  } else if (target && person && !task && (input.due_on !== undefined || transition || input.link_task)) {
    throw itemError('item_task_unavailable');
  }

  if (transition === 'sent' || transition === 'confirmed') {
    if (kind !== 'supplement' || !input.evidence || (!['action', 'waiting'].includes(state) && !(task && !closedTask(task)))) {
      throw itemError('item_transition_invalid');
    }
    state = transition === 'sent' ? 'waiting' : 'done';
  } else if (transition === 'complete') {
    if (kind === 'supplement') throw itemError('supplement_confirmation_required');
    state = 'done';
  } else if (transition === 'cancel') {
    if (state === 'review') reviewReason = 'dismissed_legacy_date';
    state = 'cancelled';
  } else if (transition === 'reopen') {
    if (!schedule.can_reopen) throw itemError('item_transition_invalid');
    state = initialItemState(kind, false);
    reviewReason = null;
    settledTaskAt = null;
    autoCancelledAt = null;
  }
  const identity = row.identity_key === 'outreach' ? 'outreach' : itemIdentity(app, {kind, label, due_on: dueOn, material_id: row.material_id});
  const identityChanged = kind !== row.kind || label !== row.label || (isMeetingKind(kind) && dateChanged) || transition === 'reopen';
  let nextKey = row.identity_key;
  if (reviewReason === 'dismissed_legacy_date') nextKey = null;
  else if (state !== 'review' && identityChanged && (row.state !== 'review' || transition === 'reopen')) {
    const others = (await ctx.db.query<ItemRow>(`SELECT *,due_on::text FROM application_items WHERE ${itemScope} AND application_id=$2
      AND id<>$3 AND kind=$4 AND duplicate_of IS NULL AND review_reason IS DISTINCT FROM 'dismissed_legacy_date'`,
    [project, app.id, row.id, kind])).rows;
    if (others.some(other => itemIdentity(app, other) === identity)) throw itemError(row.state === 'review' ? 'ambiguous_item' : 'item_identity_conflict');
    nextKey = identity;
  }

  if (task && target) {
    const official = schedule.official_at?.toISOString();
    if (follow) {
      await edits.update({...target, due_at: schedule.available_official_at!.toISOString()});
      officialTaskAt = schedule.available_official_at;
    } else if (transition === 'sync_official_date') {
      if (!official || !taskDate(row, schedule, task).official) throw itemError('item_date_conflict');
      await edits.update({...target, due_at: official});
      officialTaskAt = schedule.official_at;
    } else if (input.due_on !== undefined) {
      await edits.update({...target, due_at: input.due_on});
      officialTaskAt = null;
    }
    if (transition === 'settle_task') {
      if (!pendingSettlement(row, schedule, task)) throw itemError('item_transition_invalid');
      settledTaskAt = new Date((await edits.setStatus({...target, status: schedule.effective_state as 'done' | 'cancelled',
        expected_update: task.updated_at}))!);
      autoCancelledAt = schedule.effective_state === 'cancelled' && app.status === 'rejected' ? settledTaskAt : null;
    } else if (transition && !follow && transition !== 'sync_official_date' && (transition !== 'reopen' || closedTask(task))) {
      const status = transition === 'reopen' ? 'inbox' : transition === 'cancel' ? 'cancelled' : 'done';
      await edits.setStatus({...target, status});
    }
  } else if (transition === 'settle_task' || transition === 'sync_official_date') {
    throw itemError('item_task_unavailable');
  }
  if (input.link_task && !taskId) {
    if ((!app.project_shared && !row.task_id) || state !== 'action'
      || (schedule.effective_state !== 'action' && transition !== 'reopen')) throw itemError('item_task_unavailable');
    officialTaskAt = input.due_on === undefined ? schedule.official_at : null;
    taskId = await createActionTask(ctx, project, app, {kind, label, due_on: officialTaskAt?.toISOString() ?? dueOn});
  }
  if (dateChanged && row.attended && isMeetingKind(kind)) state = 'event';
  const revision = (await ctx.db.query<{revision: number}>(`UPDATE application_items SET
    mail_progress_at=NULL,mail_task_at=NULL,kind=$4,due_on=$5,label=$6,state=$7,evidence=coalesce($8,evidence),task_id=$9,identity_key=$10,
    date_changed_at=CASE WHEN $11 THEN now() ELSE date_changed_at END,
    source_kind=CASE WHEN $17 THEN 'official' WHEN $11 THEN 'manual' ELSE source_kind END,
    attended=attended AND NOT $12,review_reason=$13,official_task_at=$14,settled_task_at=$15,auto_cancelled_at=$16,
    prior_task_id=CASE WHEN task_id IS NOT NULL AND task_id IS DISTINCT FROM $9 THEN task_id ELSE prior_task_id END,
    revision=revision+1,updated_at=now()
    WHERE ${itemScope} AND application_id=$2 AND id=$3 RETURNING revision`,
  [project, app.id, row.id, kind, dueOn, label, state, input.evidence ?? null, taskId, nextKey,
    input.due_on !== undefined || follow, dateChanged || kind !== row.kind || transition === 'reopen',
    reviewReason, officialTaskAt, settledTaskAt, autoCancelledAt, follow])).rows[0]!.revision;
  return {item_id: row.id, revision};
}

/** Only a person (including a proposal's approver) may settle through the Task port. */
export async function settleApplicationTasks(ctx: Context, project: string, app: ItemParent, nextStatus: string) {
  const edits = ctx.core?.taskEdits;
  if (!edits || (ctx.actor.principal.kind !== 'user' && !ctx.approval) || app.status === nextStatus) return;
  const {rows} = await ctx.db.query<ItemRow & Schedule>(`
    SELECT i.*,s.effective_state,s.settlement_at FROM application_items i
    JOIN application_item_schedule s USING(space_id,user_id,project_id,application_id,id)
    WHERE i.space_id=${space} AND i.project_id=$1 AND i.application_id=$2 AND i.task_id IS NOT NULL
      AND (i.state IN ('action','waiting') OR i.auto_cancelled_at IS NOT NULL)
    ORDER BY i.task_id`, [project, app.id]);
  for (const row of rows) {
    const target = {project_id: project, task_id: row.task_id!};
    const task = await edits.read(target);
    if (!task) continue;
    // Earlier manual settlements recorded only settled_task_at. Recover those
    // only when the Task still carries that exact cancellation.
    const cancellation = row.auto_cancelled_at ?? (row.kind === 'supplement' ? row.settled_task_at : null);
    if (app.status === 'rejected' && nextStatus !== 'rejected' && cancellation) {
      const reopenedAfterSubmission = row.effective_state === 'done' && row.identity_key === 'submission'
        && row.settlement_at && task.reopened_at && Date.parse(task.reopened_at) >= row.settlement_at.getTime();
      if ((!terminal(row.effective_state) || reopenedAfterSubmission) && task.status === 'cancelled' && !!task.cancelled_at && Date.parse(task.cancelled_at) === cancellation.getTime()) {
        await edits.setStatus({...target, status: 'inbox', expected_update: task.updated_at});
      }
      await ctx.db.query(`UPDATE application_items SET auto_cancelled_at=NULL,settled_task_at=NULL,revision=revision+1
        WHERE ${itemScope} AND application_id=$2 AND id=$3`, [project, app.id, row.id]);
    } else if (pendingSettlement(row, row, task)) {
      const status = row.effective_state as 'done' | 'cancelled';
      const settledAt = await edits.setStatus({...target, status, if_open: true, expected_update: task.updated_at});
      if (settledAt) await ctx.db.query(`UPDATE application_items SET settled_task_at=$4,auto_cancelled_at=$5,revision=revision+1
        WHERE ${itemScope} AND application_id=$2 AND id=$3`,
      [project, app.id, row.id, settledAt, status === 'cancelled' && nextStatus === 'rejected' ? settledAt : null]);
    }
  }
}
