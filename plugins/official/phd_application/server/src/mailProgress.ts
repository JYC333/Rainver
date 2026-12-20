import {randomUUID} from 'node:crypto';
import type {PluginOperationContext} from '@rainver/protocol';
import type {inputs} from '../../operationManifest.js';
import {itemIdentity, itemScope, type ItemParent} from './items.js';

type Effect = Extract<(typeof inputs)['mail_fact.apply']['_output']['effect'], {kind:'item_progress'}>;
const review = {outcome:'conflict', reason:'item_review', before:null, after:null, deadlineId:null} as const;

export async function mailProgress(ctx: PluginOperationContext, project: string, app: ItemParent, effect: Effect, at: Date) {
  const {subject, stage, due_on} = effect;
  const portal = subject === 'portal';
  if (!ctx.syncMailItem || !app.project_shared || app.track !== 'phd'
    || ['rejected','declined','withdrawn'].includes(app.status)
    || (portal && !['planning','preparing','ready'].includes(app.status))
    || (stage !== 'requested' && (due_on || portal || subject === 'supervisor'))) return review;
  const kind = portal ? 'application' : subject === 'supervisor' ? 'supervisor_contact'
    : subject === 'references' ? 'references' : 'supplement';
  const label = {portal:'Formal application', supervisor:'Follow up with supervisor', references:'References',
    transcript:'Transcript', proposal:'Research proposal', supplement:'Supplementary documents'}[subject];
  const key = itemIdentity(app, {kind,label,material_id:null,due_on:null});
  const rows = (await ctx.db.query<{id:string; label:string|null; identity_key:string; state:string; mail_progress_at:Date|null;
    due_on:string|null; task_id:string|null; edited:boolean}>(`SELECT id,label,identity_key,state,mail_progress_at,due_on::text,task_id,
      (revision>1 AND mail_progress_at IS NULL) AS edited FROM application_items
    WHERE ${itemScope} AND application_id=$2 AND kind=$3 AND duplicate_of IS NULL FOR UPDATE`, [project,app.id,kind])).rows;
  const prior = rows.find(row => row.identity_key === key);
  // Only separate known, disjoint document types. Generic labels still need a person.
  const distinctDocument = (name:string|null) => {
    if (!name || !['transcript','proposal'].includes(subject)) return false;
    const other = subject === 'transcript' ? 'research proposal|研究计划' : 'transcripts?|成绩单';
    return new RegExp('^(writing samples?|写作样本|写作样例|'+other+')$', 'i').test(name.trim());
  };
  const renew = stage === 'requested' && (prior?.state === 'done' || prior?.state === 'waiting');
  if ((!prior && (stage !== 'requested' || rows.some(row => !row.mail_progress_at && row.identity_key !== 'outreach' && !distinctDocument(row.label))))
    || (prior && (prior.edited || ['review','cancelled'].includes(prior.state)
      || (!prior.mail_progress_at && (!portal || prior.task_id || prior.due_on))
      || (prior.mail_progress_at && prior.mail_progress_at >= at)
      || (stage === 'sent' && prior.state !== 'action')
      || (stage === 'confirmed' && prior.state === 'done')
      || (!renew && due_on && prior.due_on && prior.due_on !== due_on)))) return review;
  const id = prior?.id ?? randomUUID();
  const state = stage === 'requested' ? 'action' : stage === 'sent' ? 'waiting' : 'done';
  const task = await ctx.syncMailItem(id);
  if (!task) return {...review,deadlineId:prior?.id ?? null};
  const evidence = subject + ' ' + stage;
  if (!prior) await ctx.db.query(`INSERT INTO application_items
    (space_id,user_id,project_id,application_id,id,kind,label,identity_key,state,due_on,task_id,mail_progress_at,mail_task_at,evidence,source_kind,date_changed_at)
    VALUES(current_setting('rainver.space_id'),$2,$1,$3,$4,$5,$6,$7,'action',$8,$9,$10,$11,$12,'mail',$10)`,
    [project,app.user_id,app.id,id,kind,label,key,due_on ?? null,task.id,at.toISOString(),task.updated,evidence]);
  else await ctx.db.query(`UPDATE application_items SET state=$4,task_id=$5,mail_progress_at=$6,mail_task_at=$7,
    evidence=$8,revision=revision+1,updated_at=now(),due_on=CASE WHEN $10 THEN $9::date ELSE coalesce($9::date,due_on) END,
    date_changed_at=CASE WHEN $9::date IS NULL AND NOT $10 THEN date_changed_at ELSE $6 END,
    source_kind=CASE WHEN $9::date IS NULL THEN source_kind ELSE 'mail' END
    WHERE ${itemScope} AND application_id=$2 AND id=$3`,
    [project,app.id,id,state,task.id,at.toISOString(),task.updated,evidence,due_on ?? null,renew]);
  return {outcome:'recorded', reason:null, before:prior?.state ?? null, after:evidence, deadlineId:id} as const;
}
