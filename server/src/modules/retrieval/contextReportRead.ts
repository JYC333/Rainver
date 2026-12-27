import type {pinReportReleaseBatch as pinBatch} from "./reportReleaseBatch.js";
import {OperationRefusal} from '../systemActions/operations/errors.js';
import {ContentAccessAuditService} from '../contentAccess/audit.js';
import type {RetrievalObjectType} from '@rainver/protocol';
import {HttpError,type Queryable,type SpaceUserIdentity} from '../routeUtils/common.js';
import {lockActivePerson} from '../access/activePerson.js';
import {isSpaceOwnerOrAdminIn} from '../routeUtils/access.js';
import {canInitiateContextOpsScan,canReviewSpaceOpsPackets} from '../contextOps/reviewPolicy.js';
import type { ContentReadOptions } from '../access/artifactContentDecision.js';
import {contentResourceDefinition} from '../access/contentAccessRegistry.js';
import {knowledgeRetrievalRegistry} from '../knowledge/retrievalAdapter.js';
import {memoryRetrievalRegistry} from '../memory/retrievalAdapter.js';
import {projectRetrievalRegistry} from '../projects/retrievalAdapter.js';
import {IncompleteSummaryReleaseClosure,lockRetrievalReleaseClosure,withheldPinnedReleaseRefs,type ReleaseRef} from './releaseClosure.js';
import {contextReportReferences,schemaSuggestionFindingsClosed,type ContextReportRef} from './reportClosureContract.js';

import type { ContentAccessDecision } from "../access/contentAccessTypes.js";

/** Admission and result release use the same current person, Space role and
 * Context Ops opt-in. The caller cannot use an old queue receipt as authority. */
export async function authorizeContextReport(db:Queryable,i:SpaceUserIdentity,op:string,raw:unknown){
 await db.query('SELECT pg_advisory_xact_lock_shared(hashtext($1))',[`runtime-egress-settings:${i.spaceId}`]);
 await lockActivePerson(db,i.spaceId,i.userId);
 await db.query("SELECT id FROM settings WHERE scope_type='space' AND scope_id=$1 ORDER BY id FOR SHARE",[i.spaceId]);
 const b=raw as {review_scope?:string;job_id?:string;llm_judge_enabled?:boolean;llm_extraction_enabled?:boolean};
 if(b.llm_judge_enabled||b.llm_extraction_enabled)throw new OperationRefusal(422,'context_ops','The requested provider adapter is unavailable');
 if(op==='knowledge.eval.report'){
  if(!await isSpaceOwnerOrAdminIn(db,i.spaceId,i.userId))throw new HttpError(404,'Report not found');
 }else if(op!=='memory.consolidation.run'&&!await canInitiateContextOpsScan(db,i.spaceId,i.userId))throw new HttpError(404,'Report not found');
 if(b.review_scope==='space_ops'&&!await canReviewSpaceOpsPackets(db,i.spaceId,i.userId))throw new HttpError(404,'Report not found');
 if(op==='memory.maintenance.job.run'){
  const job=(await db.query<{owner_user_id:string;review_scope:string}>('SELECT owner_user_id,review_scope FROM memory_maintenance_jobs WHERE space_id=$1 AND id=$2',[i.spaceId,b.job_id])).rows[0];
  // Running another person's report would evaluate it as its owner. A shared
  // read permission never delegates that person's execution authority.
  if(!job||job.owner_user_id!==i.userId)throw new HttpError(404,'Maintenance job not found');
  if(job.review_scope==='space_ops'&&!await canReviewSpaceOpsPackets(db,i.spaceId,i.userId))throw new HttpError(404,'Maintenance job not found');
 }
}
export async function checkContextReportRelease(
 pinReportReleaseBatch: typeof pinBatch,
 decide: (db: Queryable, identity: SpaceUserIdentity, type: string, id: string, options: ContentReadOptions) => Promise<ContentAccessDecision>,tx:Queryable,i:SpaceUserIdentity,op:string,input:unknown,
 value:unknown,auditReason:string|null,exclude:ContextReportRef|undefined,options:ContentReadOptions,
):Promise<number>{
 // Schema suggestion counts must name every counted row (poll result
 // `report.findings`, stored report `findings`); a count without its rows
 // (an older result) cannot be rechecked.
 if(op==='knowledge.object_schema.suggestions.scan'){const v=value&&typeof value==='object'?value as {report?:{findings?:unknown};findings?:unknown}:{};if(!schemaSuggestionFindingsClosed(v.report?v.report.findings:v.findings))return 1;}
 try{
  await pinReportReleaseBatch(tx,i,[input,value]);
 }catch(error){
  if(!(error instanceof IncompleteSummaryReleaseClosure))throw error;
  await authorizeContextReport(tx,i,op,input);
  return 1;
 }
 const all=contextReportReferences([input,value]).filter(r=>!exclude||r.type!==exclude.type||r.id!==exclude.id);
 const refs=all.filter(r=>r.type!=='project_public_summary');
 const summaries:ReleaseRef[]=all.filter(r=>r.type==='project_public_summary').map(r=>({object_type:'project_public_summary',object_id:r.id}));
 const knowledge:ReleaseRef[]=[],memory:ReleaseRef[]=[];
 for(const r of refs){if(r.type==='memory')memory.push({object_type:'memory_entry',object_id:r.id});
  if(r.type==='space_object'){const row=(await tx.query<{object_type:RetrievalObjectType}>('SELECT object_type FROM space_objects WHERE space_id=$1 AND id=$2',[i.spaceId,r.id])).rows[0];if(row&&knowledgeRetrievalRegistry.objectTypes().includes(row.object_type))knowledge.push({object_type:row.object_type,object_id:r.id});}}
 const groups=[{registry:knowledgeRetrievalRegistry,refs:knowledge},{registry:memoryRetrievalRegistry,refs:memory},{registry:projectRetrievalRegistry,refs:summaries}].filter(g=>g.refs.length);
 try{
  await lockRetrievalReleaseClosure(tx,i.spaceId,i.userId,groups,refs.map(r=>({object_type:r.type as never,object_id:r.id})));
 }catch(error){
  if(!(error instanceof IncompleteSummaryReleaseClosure))throw error;
  await authorizeContextReport(tx,i,op,input);
  return 1;
 }
 await authorizeContextReport(tx,i,op,input);
 for(const r of refs){if(!contentResourceDefinition(r.type)||await decide(tx,i,r.type,r.id,options)!=='full')return 1;}
 const withheld=await withheldPinnedReleaseRefs(tx,i,groups,null,{canonical:true,...options});
 if(withheld||auditReason===null)return withheld;
 for(const type of new Set(refs.map(r=>r.type)))await new ContentAccessAuditService(tx).recordReads({spaceId:i.spaceId,viewerUserId:i.userId,resourceType:type,resourceIds:refs.filter(r=>r.type===type).map(r=>r.id),accessType:'read',reason:auditReason});
 return 0;
}
