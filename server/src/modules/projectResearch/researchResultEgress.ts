import {assertResearchArtifactReadable} from './reportAccess.js';
import {researchInputLineageRefs} from './researchInputLineage.js';
import { HttpError,objectValue,type Queryable } from "../routeUtils/common.js";
import type { RunRecord } from "../runs/repository.js";
import { assertReadingConnectionEgress } from "../sources/readingMethods/connectionEgress.js";
import { loadSourceConnectionIdsForTargets,sourceConnectionIdsFromMetadata } from "../retrieval/sourcePolicy.js";
import { lineageConnectionIds } from "../retrieval/objectLineageRead.js";
import { researchReportSources } from "./researchReportCitations.js";
/** A person's read entitlement is not permission to copy Sources into a model.
 * Resolve original provenance and use the Run's fixed destination owner gate. */
export async function assertResearchResultRunEgress(db:Queryable,run:RunRecord,operationId:string):Promise<void>{
 const result=await db.query<{progress_json:unknown;research_call_json:unknown}>(`SELECT progress_json,research_call_json FROM project_operations WHERE id=$1 AND space_id=$2 AND project_id=$3`,[operationId,run.space_id,run.project_id]);
 if(!result.rows[0])throw new HttpError(404,"Research result not found");
 const root=result.rows[0]!;
 const call=objectValue(root.research_call_json);
 const refs=Array.isArray(call.input_refs)?call.input_refs.map(objectValue):[];
 const inputs=refs.filter(ref=>ref.type==='artifact'&&typeof ref.id==='string').map(ref=>String(ref.id));
 const userId=run.instructed_by_user_id??run.owner_user_id;
 if(inputs.length&&!userId)throw new HttpError(403,'Research egress requires a content reader');
 const origins=inputs.length?await assertResearchArtifactReadable(db,{spaceId:run.space_id,userId:userId!},inputs):[];
 const seen=new Set<string>(),connections=new Set<string>(),lineageRefs:Array<{resource_type:string;id:string}>=[];
 for(const operation of [{id:operationId,...root},...origins]){
   if(seen.has(operation.id))continue;seen.add(operation.id);
   await collectOperationSources(db,run,operation.id,operation,connections,lineageRefs);
 }
 // Input Notes and Artifacts answer with their whole lineage, resolved once for every origin (refused when unverifiable).
 for(const id of await lineageConnectionIds(db,run.space_id,lineageRefs))connections.add(id);
 for(const connection of [...connections].sort())await assertReadingConnectionEgress(db,run,connection);
}
/** One proven origin's Sources, and the input Notes/Artifacts whose whole lineage answers too; the Run's egress gate is applied once to the union. */
async function collectOperationSources(db:Queryable,run:RunRecord,operationId:string,operation:{progress_json:unknown;research_call_json:unknown},connections:Set<string>,lineageRefs:Array<{resource_type:string;id:string}>):Promise<void>{
 const state=objectValue(operation.progress_json),call=objectValue(operation.research_call_json),scope=objectValue(call.scope);
 const strings=(value:unknown):string[]=>Array.isArray(value)?value.filter((x):x is string=>typeof x==='string'):[];
 // What every persisted report of the Operation cites (`researchReportSources`, the parse every Artifact lineage of a
 // Research output reads too) beside the Source items the Operation recorded.
 const cited=(await researchReportSources(db,run.space_id,[operationId])).get(operationId);
 const items=new Set([...strings(state.source_item_ids),...cited?.items??[]]);
 const reports=await db.query<{archive_artifact_id:string}>(`SELECT archive_artifact_id FROM project_research_reports WHERE operation_id=$1 AND space_id=$2 ORDER BY created_at,id`,[operationId,run.space_id]);
 const sources=await db.query<{id:string|null}>(`SELECT connection_id AS id FROM source_items WHERE space_id=$1 AND id=ANY($2::varchar[]) UNION SELECT source_connection_id FROM source_channels WHERE space_id=$1 AND id=ANY($3::varchar[])`,[run.space_id,[...items],[...strings(state.channel_ids),...strings(scope.source_channel_ids)]]);
 for(const row of sources.rows)if(row.id)connections.add(row.id);
 // A cited evidence row answers with its whole lineage, as every Artifact lineage of a Research output walks it
 // (`researchOriginLineage`): its item, origin item, snapshot and the Artifact it was copied from, each with its own
 // Sources — never one connection picked among them.
 for(const id of cited?.evidence??[])lineageRefs.push({resource_type:'extracted_evidence',id});
 for(const id of cited?.items??[])lineageRefs.push({resource_type:'source_item',id});
 // An input Note, Thread or Artifact answers with its whole lineage; a Task with its provenance (`researchInputLineageRefs`,
 // the same parse every Artifact lineage reader applies to a research output).
 const inputs=researchInputLineageRefs(operation.research_call_json);
 if(!inputs)throw new HttpError(409,'Research call binding requires reconciliation');
 lineageRefs.push(...inputs.lineage);
 const tasks=await loadSourceConnectionIdsForTargets(db,run.space_id,'task',inputs.tasks);
 for(const values of tasks.values())for(const id of values)connections.add(id);
 const artifacts=[...reports.rows.map(r=>r.archive_artifact_id),...strings(state.artifact_ids),...inputs.lineage.filter(r=>r.resource_type==='artifact').map(r=>r.id)];
 if(artifacts.length){
  const metadata=await db.query<{metadata_json:unknown}>(`SELECT metadata_json FROM artifacts WHERE space_id=$1 AND id=ANY($2::varchar[])`,[run.space_id,artifacts]);
  for(const row of metadata.rows)for(const id of sourceConnectionIdsFromMetadata(row.metadata_json))connections.add(id);
  const origins=await db.query<{connection_id:string|null}>(`SELECT connection_id FROM source_items WHERE space_id=$1 AND extracted_artifact_id=ANY($2::varchar[])`,[run.space_id,artifacts]);
  for(const row of origins.rows)if(row.connection_id)connections.add(row.connection_id);
 }
}
