import {SourceGoalPlanSchema,type SourceGoalPlan,type SourceGoalFollow} from '@rainver/protocol';
import type {ServerConfig} from '../../../config.js';
import type {Queryable,SpaceUserIdentity} from '../../routeUtils/common.js';
import {HttpError} from '../../routeUtils/common.js';
import type {GoalRow} from './access.js';
import {activateGoalVersion,markSupersededCollectionsIn} from './activation.js';
import {AGENT_SOURCE_CHANGE_DAILY_BUDGET,goalSourceChoices} from './sourcePreferences.js';
import {approvedRecipeMatches} from './recipeApproval.js';

/**
 * An Agent adding Sources to a follow its owner already confirmed and is running.
 *
 * A plan the bound planning Run writes normally stays a draft until the owner confirms it. One that
 * only *adds* Sources within what the owner already authorized takes effect at once, through the same
 * activation the owner's confirmation uses:
 *
 * - every Source of the active plan is kept exactly as it is, and nothing else changes (filters, cadence,
 *   search path, title/brief aside);
 * - each added Source is the topic owner's own, in the follow's Project (or personal), credential-free
 *   (no account, no paid access) and runs a connector or the Source's own approved recipe — its active,
 *   approved `source_recipe_versions` row with identical content (`recipeApproval.ts`), never an inline
 *   or edited recipe and never generated code; execution checks the same again before every run;
 *   a brand-new Source must first exist through the Source activation proposal and its approval;
 * - a Source the person excluded is never added (`assertPlanKeepsSourceChoices` runs first), and it
 *   counts against the follow's daily Agent change budget: Agent Source changes and additions of the
 *   last 24 hours (older additions age out, so a full budget frees again the next day). The caller
 *   holds the goal lock (`writeVersion`), so concurrent writes are counted one after another.
 *
 * Each added binding keeps the Agent's reason in its spec, the version names the Run, and the topic
 * owner undoes an addition by excluding the Source (a person's choice no Agent overrides) or by
 * confirming an earlier plan. Anything else — removing or changing a Source, a credential, wider scope —
 * stays a draft for the owner. A refusal of the activation itself rolls back only its savepoint and is
 * recorded as the follow's `last_error`; the plan write stands.
 */
export async function activateAgentSourceAddition(db:Queryable,config:ServerConfig,identity:SpaceUserIdentity,goalId:string,versionId:string,plan:SourceGoalPlan):Promise<{added:string[]}|null>{
 const g=(await db.query<GoalRow&{follow_json?:SourceGoalFollow|null}>('SELECT * FROM source_goals WHERE id=$1',[goalId])).rows[0];if(!g)return null;
 const follow=g.follow_json;
 if(!g.active_version_id||g.status!=='running'||g.compatibility_json?.execution_mode==='manual'||!follow||follow.confirmed_by_user_id!==g.owner_user_id)return null;
 const activeRow=(await db.query<{plan_json:unknown}>('SELECT plan_json FROM source_goal_versions WHERE id=$1 AND goal_id=$2',[g.active_version_id,g.id])).rows[0];if(!activeRow)return null;
 const active=SourceGoalPlanSchema.parse(activeRow.plan_json);
 const same=(a:unknown,b:unknown)=>JSON.stringify(a??null)===JSON.stringify(b??null);
 if(!same(active.filters,plan.filters)||!same(active.interval_seconds,plan.interval_seconds)||(active.search_path_snapshot??'api')!==(plan.search_path_snapshot??'api'))return null;
 const kept=new Map(plan.sources.map(s=>[s.source_connection_id,s]));
 if(active.sources.some(s=>!same(kept.get(s.source_connection_id),s)))return null;
 const activeIds=new Set(active.sources.map(s=>s.source_connection_id));
 const added=plan.sources.filter(s=>!activeIds.has(s.source_connection_id));
 if(!added.length||added.some(s=>s.implementation.kind!=='connector'&&s.implementation.kind!=='recipe'))return null;
 const owned=await db.query<{id:string}>(`SELECT id FROM source_connections WHERE id=ANY($1::varchar[]) AND space_id=$2 AND owner_user_id=$3 AND project_id IS NOT DISTINCT FROM $4 AND credential_id IS NULL AND status='active' AND deleted_at IS NULL`,[added.map(s=>s.source_connection_id),g.space_id,g.owner_user_id,g.project_id]);
 if(owned.rows.length!==added.length)return null;
 for(const s of added)if(s.implementation.kind==='recipe'&&!await approvedRecipeMatches(db,s.source_connection_id,s.implementation.recipe))return null;
 const choices=await goalSourceChoices(db,g.id);
 if(added.some(s=>choices.get(s.source_connection_id)?.preference==='excluded'))return null;
 const used=(await db.query<{n:number}>(`SELECT (SELECT count(*)::int FROM source_goal_source_changes WHERE goal_id=$1 AND actor_kind='agent' AND created_at>now()-interval '1 day')+(SELECT count(*)::int FROM source_goals sg,jsonb_array_elements(COALESCE(sg.follow_json->'agent_additions','[]'::jsonb)) a WHERE sg.id=$1 AND (a->>'at')::timestamptz>now()-interval '1 day') AS n`,[g.id])).rows[0]?.n??0;
 if(used+added.length>AGENT_SOURCE_CHANGE_DAILY_BUDGET)return null;
 await db.query('SAVEPOINT source_goal_agent_addition');
 try{
  await activateGoalVersion(db,config,identity,g,{versionId,mode:'continuous',key:follow.idempotency_key,requirePreview:false,reusePreview:true});
  await markSupersededCollectionsIn(db,identity,g.id,versionId);
  await db.query('RELEASE SAVEPOINT source_goal_agent_addition');
 }catch(error){
  await db.query('ROLLBACK TO SAVEPOINT source_goal_agent_addition');
  if(!(error instanceof HttpError))throw error;
  const body=(error.responseBody as {error?:unknown}|undefined)?.error;
  await db.query(`UPDATE source_goals SET follow_json=follow_json||jsonb_build_object('last_error',$2::text) WHERE id=$1`,[g.id,typeof body==='string'&&/^source_[a-z_]+$/.test(body)?body:'source_goal_activation_refused']);
  return null;
 }
 // The follow records what the Agent added and when (kept to the last day, for the budget and the history).
 const at=new Date().toISOString();
 await db.query(`UPDATE source_goals SET follow_json=follow_json||jsonb_build_object('activated_version_id',$2::text,'last_error',NULL,'agent_additions',
   COALESCE((SELECT jsonb_agg(a) FROM jsonb_array_elements(COALESCE(follow_json->'agent_additions','[]'::jsonb)) a WHERE (a->>'at')::timestamptz>now()-interval '1 day'),'[]'::jsonb)||$3::jsonb) WHERE id=$1`,
  [g.id,versionId,JSON.stringify(added.map(s=>({source_connection_id:s.source_connection_id,version_id:versionId,reason:s.reason,at})))]);
 return {added:added.map(s=>s.source_connection_id)};
}
