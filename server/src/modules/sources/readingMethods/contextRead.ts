import { readingProviderOf } from '../../prompts/reading/generationContract.js';
import { assertReadingConnectionEgress } from './connectionEgress.js';
import { createHash } from 'node:crypto';
import { HttpError, type Queryable, type SpaceUserIdentity } from '../../routeUtils/common.js';
import { canReadProject, projectReaderIds } from '../../projects/access.js';
import { briefReadableWith } from '../../projects/briefLineageAccess.js';
import { requireProcessingItem, materialAuthority } from '../materialProcessing/itemAuthority.js';
import { resolveAgentPromptEgressDestination } from '../sourcePromptEgress.js';
import type { ReadObjectLineage, ReleaseObjectLineage } from '../../retrieval/lineageReadTypes.js';
import { sourcedObjectKey } from "../../retrieval/objectLineageRead.js";
import { runDestination } from '../../runtimeContext/runDestination.js';
import type { RunRecord } from '../../runs/repository.js';

import { assertReadingAudience } from "./audienceAccess.js";

export function readingContexts(readableObjectLineage: ReadObjectLineage, lineageRelease: ReleaseObjectLineage) {
  async function readingProjectContext(db:Queryable, identity:SpaceUserIdentity, projectId:string|null) {
    if(!projectId) return null;
    if(!await canReadProject(db,identity.spaceId,projectId,identity.userId)) throw new HttpError(404,'Project not found');
    const row=(await db.query(`SELECT p.id,p.name,p.active_instruction_version_id AS instruction_version_id,b.id AS brief_id,b.goal,b.constraints,b.success_definition,b.scope_included,b.scope_excluded FROM projects p LEFT JOIN project_brief_versions b ON b.id=p.active_brief_version_id AND b.project_id=p.id WHERE p.id=$1 AND p.space_id=$2 AND p.deleted_at IS NULL`,[projectId,identity.spaceId])).rows[0];
    if(!row)throw new HttpError(404,'Project not found');
    // The Brief restates its citations: it informs the reading only while its whole audience reads its Source lineage.
    if(row.brief_id&&!await briefReadableWith(readableObjectLineage,db,identity.spaceId,String(row.brief_id),await projectReaderIds(db,identity.spaceId,projectId)))
      return {...row,goal:null,constraints:null,success_definition:null,scope_included:null,scope_excluded:null,brief_withheld:true};
    return row;
  }
  async function readingItemContext(db:Queryable,identity:SpaceUserIdentity,itemId:string,projectId?:string|null) {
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
  async function assertReadingRunEgress(db:Queryable,run:RunRecord,connectionId:string|null,briefProjectId:string|null=null) {
    if(briefProjectId)await assertReadingBriefEgress(db,run,briefProjectId);
    await assertReadingConnectionEgress(db,run,connectionId);
  }

  async function assertReadingBriefEgress(db:Queryable,run:RunRecord,projectId:string){
    const brief=(await db.query<{id:string}>(`SELECT b.id FROM projects p JOIN project_brief_versions b ON b.id=p.active_brief_version_id AND b.project_id=p.id WHERE p.id=$1 AND p.space_id=$2 AND p.deleted_at IS NULL`,[projectId,run.space_id])).rows[0];
    if(!brief)return;
    const audience=await projectReaderIds(db,run.space_id,projectId);
    if(!await briefReadableWith(readableObjectLineage,db,run.space_id,brief.id,audience))return;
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
  async function collectionReadingContext(db:Queryable,identity:SpaceUserIdentity,projectId:string|null,sourceProjectId:string|null){
   const bound=sourceProjectId===projectId?projectId:null;
   return {projectId:bound,context:await readingProjectContext(db,identity,bound)};
  }

  return { readingProjectContext, readingItemContext, assertReadingRunEgress, collectionReadingContext };
}
