import { createHash } from 'node:crypto';
import { HttpError, type Queryable, type SpaceUserIdentity } from '../../routeUtils/common.js';
import { canReadProject, projectReaderIds } from '../../projects/access.js';
import { briefReadableByAll } from '../../projects/briefReadability.js';
import { sourceItemFullContentReadClause, sourceConnectionReaderConsentClause } from '../sourceItemAccess.js';
import { contentAccessLevelSql } from '../../access/contentAccessSql.js';
import { contentResourceDefinition } from '../../access/contentAccessRegistry.js';
import { requireProcessingItem, materialAuthority } from '../materialProcessing/items.js';
import { assertSourcePromptEgressAllowed, assertSourceEgressAllowedForDestination, resolveAgentPromptEgressDestination } from '../sourcePromptEgress.js';
import { lineageRelease } from '../../retrieval/lineageRelease.js';
import { sourcedObjectKey } from '../../retrieval/objectSourceConnections.js';
import { runDestination } from '../../runtimeContext/runDestination.js';
import type {SourceConnectionRow} from '../sourceRepositoryRows.js';
import type { RunRecord } from '../../runs/repository.js';

export async function readingProjectContext(db:Queryable, identity:SpaceUserIdentity, projectId:string|null) {
  if(!projectId) return null;
  if(!await canReadProject(db,identity.spaceId,projectId,identity.userId)) throw new HttpError(404,'Project not found');
  const row=(await db.query(`SELECT p.id,p.name,p.active_instruction_version_id AS instruction_version_id,b.id AS brief_id,b.goal,b.constraints,b.success_definition,b.scope_included,b.scope_excluded FROM projects p LEFT JOIN project_brief_versions b ON b.id=p.active_brief_version_id AND b.project_id=p.id WHERE p.id=$1 AND p.space_id=$2 AND p.deleted_at IS NULL`,[projectId,identity.spaceId])).rows[0];
  if(!row)throw new HttpError(404,'Project not found');
  // The Brief restates its citations: it informs the reading only while its whole audience reads its Source lineage.
  if(row.brief_id&&!await briefReadableByAll(db,identity.spaceId,String(row.brief_id),await projectReaderIds(db,identity.spaceId,projectId)))
    return {...row,goal:null,constraints:null,success_definition:null,scope_included:null,scope_excluded:null,brief_withheld:true};
  return row;
}
/** Text going into project investigation is available to its complete current audience, never oversight. */
export async function assertReadingAudience(db:Queryable, identity:SpaceUserIdentity, projectId:string|null, itemId:string|null, connectionId:string|null) {
  const readers=projectId?await projectReaderIds(db,identity.spaceId,projectId):[identity.userId];
  if(!readers.length)throw new HttpError(403,'No reading audience');
  for(const user of readers){
    if(itemId && !(await db.query(`SELECT i.id FROM source_items i WHERE i.space_id=$1 AND i.id=$2 AND i.deleted_at IS NULL AND ${sourceItemFullContentReadClause('i','$3')}`,[identity.spaceId,itemId,user])).rows.length)throw new HttpError(403,'Material is not shared with the whole reading audience');
    if(connectionId && !(await db.query(`SELECT c.id FROM source_connections c WHERE c.space_id=$1 AND c.id=$2 AND c.deleted_at IS NULL AND c.status<>'archived' AND ${sourceConnectionReaderConsentClause('c','$3','now()', {includeOversight:false})} AND ${contentAccessLevelSql({definition:contentResourceDefinition('source_connection')!,alias:'c',userExpr:'$3',includeOversight:false})}='full'`,[identity.spaceId,connectionId,user])).rows.length)throw new HttpError(403,'Source is not shared with the whole reading audience');
  }
}
export async function readingItemContext(db:Queryable,identity:SpaceUserIdentity,itemId:string,projectId?:string|null) {
  const {item,source}=await requireProcessingItem(db,identity,itemId,false);
  const scope=projectId??item.project_id;
  if(item.project_id && scope!==item.project_id) throw new HttpError(403,'Material scope mismatch');
  const context=await readingProjectContext(db,identity,scope);
  await assertReadingAudience(db,identity,scope,item.id,source?.id??null);
  return {item,source,projectId:scope,context,authority:createHash('sha256').update(JSON.stringify([materialAuthority(item,source),item.extracted_artifact_id,item.raw_artifact_id])).digest('hex'),contextHash:createHash('sha256').update(JSON.stringify(context)).digest('hex')};
}
/**
 * The material's Source must consent to the reading Run's model. With
 * `briefProjectId` (the Project whose context the Run's reading carries), the
 * Project Brief that context restates must also reach that model: its whole
 * Source lineage released to every reader of the context, the Run's Agent and
 * its destination (`lineageRelease`). A Brief the context already withholds
 * from its audience (`readingProjectContext`) is not sent and needs nothing.
 */
export async function assertReadingRunEgress(db:Queryable,run:RunRecord,connectionId:string|null,briefProjectId:string|null=null) {
  if(briefProjectId)await assertReadingBriefEgress(db,run,briefProjectId);
  if(!connectionId)return;
  const source=(await db.query<SourceConnectionRow>(`SELECT * FROM source_connections WHERE id=$1 AND space_id=$2 AND deleted_at IS NULL AND status<>'archived'`,[connectionId,run.space_id])).rows[0];
  if(!source)throw new HttpError(403,'Source unavailable');
  const {readingProviderOf,assertReadingProviderEgress}=await import('../../prompts/index.js');
  const provider=readingProviderOf(run);
  if(provider){if(run.execution_kind!=='provider_task'||(run.model_provider_id&&run.model_provider_id!==provider.id))throw new HttpError(403,'Reading ProviderTask destination mismatch');await assertReadingProviderEgress(db,{spaceId:run.space_id,userId:run.instructed_by_user_id!},provider,connectionId);return;}
  if(run.runtime_key) await assertSourceEgressAllowedForDestination(db,source,await runDestination(db,run.space_id,run));
  else if(run.agent_id&&run.requested_runtime_profile_id)await assertSourcePromptEgressAllowed(db,source,run.agent_id,run.requested_runtime_profile_id);
}

async function assertReadingBriefEgress(db:Queryable,run:RunRecord,projectId:string){
  const brief=(await db.query<{id:string}>(`SELECT b.id FROM projects p JOIN project_brief_versions b ON b.id=p.active_brief_version_id AND b.project_id=p.id WHERE p.id=$1 AND p.space_id=$2 AND p.deleted_at IS NULL`,[projectId,run.space_id])).rows[0];
  if(!brief)return;
  const audience=await projectReaderIds(db,run.space_id,projectId);
  if(!await briefReadableByAll(db,run.space_id,brief.id,audience))return;
  const {readingProviderOf}=await import('../../prompts/index.js');
  const provider=readingProviderOf(run);
  const destination=provider?await runDestination(db,run.space_id,{runtime_key:null,model_provider_id:provider.id})
    :run.runtime_key?await runDestination(db,run.space_id,run)
    :run.agent_id?await resolveAgentPromptEgressDestination(db,run.space_id,run.agent_id,run.requested_runtime_profile_id??undefined)
    :'external_provider';
  const ref={resource_type:'project_brief_version',id:brief.id};
  for(const viewerUserId of audience){
    const released=await lineageRelease(db,run.space_id,[ref],{viewerUserId,agentId:provider?null:run.agent_id??null,destination});
    if(released.get(sourcedObjectKey(ref))!==null)throw new HttpError(403,'The Project Brief in this reading context may not reach its model');
  }
}

/** New Project context may influence only material whose canonical owner is that Project. */
export async function collectionReadingContext(db:Queryable,identity:SpaceUserIdentity,projectId:string|null,sourceProjectId:string|null){
 const bound=sourceProjectId===projectId?projectId:null;
 return {projectId:bound,context:await readingProjectContext(db,identity,bound)};
}
