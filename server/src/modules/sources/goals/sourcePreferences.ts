import {randomUUID} from 'node:crypto';
import {SourceGoalSourceAdjustSchema,SourceGoalSourcePreferenceSetSchema,type SourceGoalSourcePreference} from '@rainver/protocol';
import {contentDecisionFromDb} from '../../access/contentAccessQuery.js';
import {HttpError,type Queryable,type SpaceUserIdentity} from '../../routeUtils/common.js';
import {sourceGoalError} from './dispatchError.js';
import type {GoalRow} from './access.js';

/**
 * One follow's own choice of its Sources (`source_goal_source_changes`, append-only).
 *
 * - The latest row per goal and Source is the current choice: `pinned` (collected first; no
 *   Agent may exclude it or a plan drop it), `excluded` (never collected or planned for this
 *   follow), `none`. Other follows of the same Source are never affected.
 * - A person's choice outranks an Agent's: an Agent acts only where the latest choice is its
 *   own or `none`, only on a credential-free Source the topic owner owns and already uses,
 *   within a daily budget, and always records why. Adding a new Source stays the existing plan
 *   write + owner confirmation; accounts, paid Sources, wider authority and deletion stay with
 *   their own approvals and are refused here (`source_goal_source_change_requires_confirmation`).
 * - Undo is a new row reversing one change, allowed only while that change is still the
 *   latest for its Source, so it never overwrites a later choice. A person's command names the
 *   change its page showed (`expected_change_id`) for the same reason.
 *
 * Callers hold the goal row lock (`lockGoal`); collection reads the choice at claim time, so an
 * in-flight collection finishes and the next check honours the change.
 */
export const AGENT_SOURCE_CHANGE_DAILY_BUDGET=20;
export interface SourceChangeRow {
  id:string;seq:number;space_id:string;goal_id:string;source_connection_id:string;
  preference:SourceGoalSourcePreference;previous_preference:SourceGoalSourcePreference;
  actor_kind:'person'|'agent';actor_user_id:string;run_id:string|null;reason:string;
  undo_of_change_id:string|null;undone_at:string|null;created_at:string;
}

/** The current choice of a goal for a Source, as SQL over two column expressions. */
export const goalSourcePreferenceSql=(goal:string,connection:string)=>`COALESCE((SELECT pref.preference FROM source_goal_source_changes pref WHERE pref.goal_id=${goal} AND pref.source_connection_id=${connection} ORDER BY pref.seq DESC LIMIT 1),'none')`;
/** A binding still collected for its follow (not excluded by its owner or Agent). */
export const bindingIncludedSql=(b:string)=>`${goalSourcePreferenceSql(`${b}.goal_id`,`${b}.source_connection_id`)}<>'excluded'`;
/** Pinned bindings are collected first within the same check. */
export const bindingPinnedOrderSql=(b:string)=>`(${goalSourcePreferenceSql(`${b}.goal_id`,`${b}.source_connection_id`)}='pinned') DESC`;

export async function latestSourceChange(db:Queryable,goalId:string,connectionId:string){
 return (await db.query<SourceChangeRow>('SELECT * FROM source_goal_source_changes WHERE goal_id=$1 AND source_connection_id=$2 ORDER BY seq DESC LIMIT 1',[goalId,connectionId])).rows[0]??null;
}

/** Current choices of one goal, keyed by Source. */
export async function goalSourceChoices(db:Queryable,goalId:string){
 const rows=await db.query<SourceChangeRow>('SELECT DISTINCT ON (source_connection_id) * FROM source_goal_source_changes WHERE goal_id=$1 ORDER BY source_connection_id,seq DESC',[goalId]);
 return new Map(rows.rows.map(r=>[r.source_connection_id,r]));
}

async function insertChange(db:Queryable,g:GoalRow,connectionId:string,input:{preference:SourceGoalSourcePreference;previous:SourceGoalSourcePreference;actor:'person'|'agent';userId:string;runId?:string|null;reason:string;undoOf?:string|null}){
 const id=randomUUID();
 await db.query(`INSERT INTO source_goal_source_changes(id,space_id,goal_id,source_connection_id,preference,previous_preference,actor_kind,actor_user_id,run_id,reason,undo_of_change_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
  [id,g.space_id,g.id,connectionId,input.preference,input.previous,input.actor,input.userId,input.runId??null,input.reason,input.undoOf??null]);
 return id;
}

interface ChoosableSource {id:string;owner_user_id:string|null;project_id:string|null;credential_id:string|null;status:string;bound:boolean;unavailable:boolean}
/** This follow uses the Source in its active plan (a binding left paused by an older plan does not count). */
export const goalUsesSourceSql=(goal:string,connection:string)=>`EXISTS(SELECT 1 FROM source_goal_bindings ub JOIN source_goals ug ON ug.id=ub.goal_id AND ug.space_id=ub.space_id WHERE ub.goal_id=${goal} AND ub.source_connection_id=${connection} AND (ub.status<>'paused' OR EXISTS(SELECT 1 FROM source_goal_versions uv CROSS JOIN LATERAL jsonb_array_elements(uv.plan_json->'sources') us WHERE uv.id=ug.active_version_id AND us->>'source_connection_id'=ub.source_connection_id)))`;
/**
 * The Source as the person reads it now (no Space oversight), and whether this follow already uses it.
 *
 * `narrowing` admits a Source the person can no longer read (deleted, archived away, access revoked)
 * only for a change that collects less from it — clearing a pin, excluding it, undoing to either —
 * and only when this follow already binds it or has a recorded choice for it. That is the one safe
 * release of a pin on a vanished Source (otherwise clear, undo, a new plan and resume would all stay
 * blocked); it names nothing about the Source and never lets an unknown id be probed.
 */
async function requireChoosableSource(db:Queryable,identity:SpaceUserIdentity,g:GoalRow,connectionId:string,narrowing=false):Promise<ChoosableSource>{
 const readable=await contentDecisionFromDb(db,identity,'source_connection',connectionId,{includeOversight:false})!=='deny';
 const row=readable?(await db.query<ChoosableSource>(`SELECT sc.id,sc.owner_user_id,sc.project_id,sc.credential_id,sc.status,${goalUsesSourceSql('$3','sc.id')} AS bound,false AS unavailable
  FROM source_connections sc WHERE sc.id=$1 AND sc.space_id=$2 AND sc.deleted_at IS NULL FOR SHARE`,[connectionId,g.space_id,g.id])).rows[0]:undefined;
 if(row)return row;
 if(narrowing){
  const known=(await db.query<{bound:boolean}>(`SELECT ${goalUsesSourceSql('$1','$2')} AS bound,(EXISTS(SELECT 1 FROM source_goal_bindings kb WHERE kb.goal_id=$1 AND kb.source_connection_id=$2) OR EXISTS(SELECT 1 FROM source_goal_source_changes kc WHERE kc.goal_id=$1 AND kc.source_connection_id=$2)) AS known`,[g.id,connectionId])).rows[0] as {bound:boolean;known:boolean}|undefined;
  if(known?.known)return {id:connectionId,owner_user_id:null,project_id:null,credential_id:null,status:'unavailable',bound:known.bound,unavailable:true};
 }
 throw sourceGoalError(404,'source_goal_source_unavailable');
}
/** Within the follow's scope: the topic owner's own Source in the same Project (or personal). */
const inGoalScope=(source:ChoosableSource,g:GoalRow)=>source.owner_user_id===g.owner_user_id&&source.project_id===g.project_id;

/** Person command: pin, exclude or clear one Source for a follow they manage (goal row locked). */
export async function setGoalSourcePreference(db:Queryable,identity:SpaceUserIdentity,g:GoalRow,raw:unknown){
 const input=SourceGoalSourcePreferenceSetSchema.parse(raw);
 if(g.status==='deleted')throw sourceGoalError(409,'source_goal_stopped');
 const source=await requireChoosableSource(db,identity,g,input.source_connection_id,input.preference!=='pinned');
 // Choosing (or excluding) a Source the follow does not use must stay within its scope, so another
 // Project's or person's Source never joins this follow's list. Wider authority goes through
 // Source/Project approvals. An unavailable Source only ever narrows here (see requireChoosableSource).
 if(!source.unavailable&&!source.bound&&input.preference!=='none'&&!inGoalScope(source,g))throw sourceGoalError(409,'source_goal_source_out_of_scope');
 const latest=await latestSourceChange(db,g.id,source.id);
 if((latest?.id??null)!==input.expected_change_id)throw sourceGoalError(409,'source_goal_source_change_superseded');
 const current=latest?.preference??'none';
 const base={id:g.id,space_id:g.space_id};
 if(current===input.preference&&(input.preference==='none'||latest?.actor_kind==='person'))return {...base,change_id:latest?.id??null,preference:current,previous_preference:current,status:'unchanged' as const};
 const changeId=await insertChange(db,g,source.id,{preference:input.preference,previous:current,actor:'person',userId:identity.userId,reason:input.reason??defaultReason(input.preference)});
 return {...base,change_id:changeId,preference:input.preference,previous_preference:current,status:'applied' as const};
}

/** Person command: reverse one change while it is still the latest for its Source. */
export async function undoGoalSourceChange(db:Queryable,identity:SpaceUserIdentity,g:GoalRow,changeId:string){
 if(g.status==='deleted')throw sourceGoalError(409,'source_goal_stopped');
 const target=(await db.query<SourceChangeRow>('SELECT * FROM source_goal_source_changes WHERE id=$1 AND goal_id=$2 AND space_id=$3 FOR UPDATE',[changeId,g.id,g.space_id])).rows[0];
 if(!target)throw new HttpError(404,'Source change not found');
 if(target.undone_at)throw sourceGoalError(409,'source_goal_source_change_undone');
 const latest=await latestSourceChange(db,g.id,target.source_connection_id);
 if(latest?.id!==target.id)throw sourceGoalError(409,'source_goal_source_change_superseded');
 // Restoring a pin is choosing the Source again: the person must still read it and, unless the
 // follow uses it, it must still be in the follow's scope. Undoing to `none`/`excluded` only narrows.
 const restoresPin=target.previous_preference==='pinned';
 const source=await requireChoosableSource(db,identity,g,target.source_connection_id,!restoresPin);
 if(restoresPin&&!source.bound&&!inGoalScope(source,g))throw sourceGoalError(409,'source_goal_source_out_of_scope');
 const id=await insertChange(db,g,target.source_connection_id,{preference:target.previous_preference,previous:target.preference,actor:'person',userId:identity.userId,reason:`Undo: ${target.reason}`.slice(0,500),undoOf:target.id});
 await db.query('UPDATE source_goal_source_changes SET undone_at=now() WHERE id=$1',[target.id]);
 return {id:g.id,space_id:g.space_id,change_id:id,preference:target.previous_preference,previous_preference:target.preference,status:'undone' as const};
}

/** Agent action within a bound goal Run (goal row locked by the caller). */
export async function adjustGoalSourceByAgent(db:Queryable,g:GoalRow,runId:string,raw:unknown){
 const input=SourceGoalSourceAdjustSchema.parse(raw);
 if(g.status==='deleted'||g.status==='paused')throw sourceGoalError(409,'source_goal_stopped');
 const identity={spaceId:g.space_id,userId:g.owner_user_id};
 const source=await requireChoosableSource(db,identity,g,input.source_connection_id);
 // Only a Source this follow already uses; adding one is a plan write the owner confirms.
 if(!source.bound)throw sourceGoalError(409,'source_goal_source_not_in_topic');
 // A public Source the topic owner owns; accounts and other people's Sources need the person.
 if(source.credential_id!==null||source.owner_user_id!==g.owner_user_id)throw sourceGoalError(409,'source_goal_source_change_requires_confirmation');
 const latest=await latestSourceChange(db,g.id,source.id);
 if(latest&&latest.actor_kind==='person'&&latest.preference!=='none')throw sourceGoalError(409,'source_goal_source_person_choice');
 const current=latest?.preference??'none';
 const wanted:SourceGoalSourcePreference=input.action==='exclude'?'excluded':'none';
 if(current===wanted)return {goal_id:g.id,source_connection_id:source.id,status:'unchanged',preference:current,change_id:latest?.id??null};
 if(input.action==='exclude'){
  // Never silently stop the whole follow: at least one other Source keeps collecting.
  const others=await db.query(`SELECT 1 FROM source_goal_bindings b WHERE b.goal_id=$1 AND b.source_connection_id<>$2 AND b.status NOT IN ('paused') AND ${bindingIncludedSql('b')} LIMIT 1`,[g.id,source.id]);
  if(!others.rows[0])throw sourceGoalError(409,'source_goal_source_last_included');
 }
 const used=await db.query<{n:number}>(`SELECT count(*)::int AS n FROM source_goal_source_changes WHERE goal_id=$1 AND actor_kind='agent' AND created_at>now()-interval '1 day'`,[g.id]);
 if((used.rows[0]?.n??0)>=AGENT_SOURCE_CHANGE_DAILY_BUDGET)throw sourceGoalError(409,'source_goal_source_change_budget_exhausted');
 const changeId=await insertChange(db,g,source.id,{preference:wanted,previous:current,actor:'agent',userId:g.owner_user_id,runId,reason:input.reason});
 return {goal_id:g.id,source_connection_id:source.id,status:'applied',preference:wanted,change_id:changeId,undo:'The topic owner can undo this change in Information Center → All Sources.'};
}

/** A plan write keeps the follow's Source choices: no excluded Source, and no person-pinned Source the active plan uses dropped.
 * A pin on a Source the follow could no longer collect (`sourceStillChoosable`: deleted, archived, read only in summary,
 * moved to another Project or owner, access revoked) does not hold a plan: the plan could not include it anyway, so
 * keeping it would leave the follow with no plan it may write. The pin itself stays recorded until the person clears it. */
export async function assertPlanKeepsSourceChoices(db:Queryable,g:GoalRow,connectionIds:string[]){
 const choices=await goalSourceChoices(db,g.id);
 for(const [connection,choice] of choices){
  if(choice.preference==='excluded'&&connectionIds.includes(connection))throw sourceGoalError(409,'source_goal_source_excluded');
  if(choice.preference==='pinned'&&choice.actor_kind==='person'&&!connectionIds.includes(connection)&&g.active_version_id){
   const active=await db.query('SELECT 1 FROM source_goal_bindings WHERE goal_id=$1 AND source_connection_id=$2 AND status<>\'paused\'',[g.id,connection]);
   if(active.rows[0]&&await sourceStillChoosable(db,g,connection))throw sourceGoalError(409,'source_goal_source_pinned');
  }
 }
}

/**
 * The follow could still collect this Source: the topic owner reads it in full (no Space oversight), and it is live
 * (not deleted or archived), theirs and in the follow's Project (or personal) — the same gates `requireGoalSource`
 * applies before collecting. A Source failing any of them neither holds a plan through a pin nor blocks the planning
 * Agent's read; clearing such a pin stays available as a narrowing change (`requireChoosableSource`).
 */
export async function sourceStillChoosable(db:Queryable,g:Pick<GoalRow,'space_id'|'owner_user_id'|'project_id'>,connectionId:string){
 if(await contentDecisionFromDb(db,{spaceId:g.space_id,userId:g.owner_user_id},'source_connection',connectionId,{includeOversight:false})!=='full')return false;
 return !!(await db.query(`SELECT 1 FROM source_connections WHERE id=$1 AND space_id=$2 AND deleted_at IS NULL AND status IN ('active','paused') AND owner_user_id=$3 AND project_id IS NOT DISTINCT FROM $4`,[connectionId,g.space_id,g.owner_user_id,g.project_id])).rows[0];
}

/** Connection ids this follow currently excludes. */
export async function excludedGoalSources(db:Queryable,goalId:string){
 return new Set([...(await goalSourceChoices(db,goalId)).values()].filter(c=>c.preference==='excluded').map(c=>c.source_connection_id));
}

function defaultReason(preference:SourceGoalSourcePreference){
 return preference==='pinned'?'Chosen by the topic owner':preference==='excluded'?'Excluded by the topic owner':'Choice cleared by the topic owner';
}
