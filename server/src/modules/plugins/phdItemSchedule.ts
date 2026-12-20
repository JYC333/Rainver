import type {Queryable} from '../routeUtils/common.js';

export type PhdScheduleItem = {
  program_status:string; label:string|null; id: string; application_id: string; task_id: string | null; prior_task_id: string | null; kind: string;
  review_at:Date|null; mail_progress_at: Date|null; shared:boolean; title: string; due_on: string | null; official_at: Date | null; official_source: string | null;
  official_task_at: Date | null; opportunity_id: string | null;
  settlement_at: Date | null; effective_state: string; supplement_reopenable: boolean; visible: boolean; owned: boolean;
};

export async function phdScheduleItems(db: Queryable, project: string): Promise<PhdScheduleItem[]> {
  return (await db.query<PhdScheduleItem>(`
    SELECT CASE WHEN i.identity_key='submission' THEN (o.evidence->>'review_by')::timestamptz END AS review_at,
      a.status AS program_status,i.label,i.id,i.application_id,i.task_id,i.prior_task_id,i.kind,a.program AS title,i.mail_progress_at,a.project_shared AS shared,
      i.due_on::text,s.official_at,s.official_source,i.official_task_at,
      CASE WHEN s.official_at IS NOT NULL THEN a.opportunity_id END AS opportunity_id,
      s.settlement_at,s.effective_state,(i.kind='supplement' AND i.state IN ('waiting','done')) AS supplement_reopenable,
      (a.project_shared OR a.user_id=current_setting('rainver.user_id')) AS visible,
      (a.user_id=current_setting('rainver.user_id')) AS owned
    FROM application_items i JOIN application_item_schedule s USING(space_id,user_id,project_id,application_id,id)
    JOIN applications a ON (a.space_id,a.user_id,a.project_id,a.id)=(i.space_id,i.user_id,i.project_id,i.application_id)
    LEFT JOIN opportunities o ON o.space_id=a.space_id AND o.project_id=a.project_id AND o.id=a.opportunity_id AND o.project_shared
    WHERE i.space_id=current_setting('rainver.space_id') AND i.project_id=$1 AND a.archived_at IS NULL
      AND i.duplicate_of IS NULL AND NOT i.attended
      AND (i.task_id IS NOT NULL OR (a.user_id=current_setting('rainver.user_id') OR a.project_shared)
        AND (i.state IN ('action','waiting','review') OR i.due_on IS NOT NULL OR s.official_at IS NOT NULL OR i.identity_key='submission' AND o.evidence->>'review_by' IS NOT NULL))
    ORDER BY i.id`, [project])).rows;
}

export type ScheduledTask = {reopened_at: string | null; status: string; due_at: Date | null; due_date_only: boolean};
export const openTask = (task: ScheduledTask) => task.status !== 'done' && task.status !== 'cancelled';

export function activeItem(item: PhdScheduleItem, task?: ScheduledTask) {
  if (item.effective_state === 'review') return true;
  if (task && !openTask(task)) return false;
  // A terminal application fact does not close an independently open Core Task.
  // Its date is actionable only through the caller's authorized Task overlay.
  if (task?.reopened_at && ['done','cancelled'].includes(item.effective_state)
    && (!item.settlement_at || Date.parse(task.reopened_at) >= item.settlement_at.getTime())) return true;
  return ['action','event'].includes(item.effective_state)
    || (item.kind === 'references' && item.effective_state === 'waiting')
    || !!(task && item.supplement_reopenable && ['waiting','done'].includes(item.effective_state));
}

export function scheduledDate(item: PhdScheduleItem, task?: ScheduledTask) {
  if (item.official_at && (!task?.due_at || task.due_at.getTime() === item.official_task_at?.getTime())) {
    return {at: item.official_at, day: null, official: true};
  }
  if (task?.due_at && !['meeting','interview'].includes(item.kind)) {
    return {at: task.due_at, day: task.due_date_only ? task.due_at.toISOString().slice(0,10) : null, official: false};
  }
  return item.due_on ? {at: new Date(item.due_on + 'T00:00:00Z'), day: item.due_on, official: false} : null;
}

export type PendingOfficial = {key:unknown[]; title:string; message:string; item:string|null; closed:boolean; at:string|null};
export async function reminderPreference(db: Queryable, project:string) {
  return (await db.query<{enabled:boolean;zone:string;snooze_until:Date|null;item_snoozes:Record<string,string>;pending_official:Record<string,PendingOfficial>}>(`
    SELECT enabled,zone,snooze_until,item_snoozes,pending_official FROM reminder_preferences WHERE space_id=current_setting('rainver.space_id')
      AND user_id=current_setting('rainver.user_id') AND project_id=$1 FOR SHARE`,[project])).rows[0];
}

export async function mailTaskLink(db:Queryable,project_id:string,application_id:string,itemId:string) {
  return (await db.query<{task_id:string|null; mail_task_at:string|null; program:string; kind:string|null; due_on:string|null}>(`
      SELECT i.task_id,i.mail_task_at::text,a.program,i.kind,i.due_on::text FROM applications a
      LEFT JOIN application_items i ON i.space_id=a.space_id AND i.project_id=a.project_id AND i.application_id=a.id AND i.id=$3
      WHERE a.space_id=current_setting('rainver.space_id') AND a.project_id=$1 AND a.id=$2 AND a.project_shared
        AND a.archived_at IS NULL AND a.track='phd'`, [project_id,application_id,itemId])).rows[0];
}
