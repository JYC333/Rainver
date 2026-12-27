import type { RunRecord } from "../../runs/runRepositoryTypes.js";
import { readRunRecord } from "../../runs/runRecordRead.js";
import { HttpError, type Queryable } from "../../routeUtils/common.js";
import { deepReadOf } from "../../sources/deepReading/runContract.js";
import { sourceCollectionContextOf } from "../../sources/goals/collectionRunContract.js";
import { generationOf, generationVersionRefs } from "./generationContract.js";
import { readingMethodOf } from "./runtime.js";
import { trialContext } from "./trialContract.js";

export async function readingRunDependencies(db:Queryable,run:RunRecord){
 const generation=generationOf(run);
 if(generation)return {itemId:generation.item_id,projectId:generation.project_id,artifactId:null,caseId:null,connectionId:generation.item_id?(await db.query<{connection_id:string|null}>(`SELECT connection_id FROM source_items WHERE id=$1 AND space_id=$2`,[generation.item_id,run.space_id])).rows[0]?.connection_id??null:null};
 const deep=deepReadOf(run);if(deep){const workflow=(run.contract_snapshot_json as {workflow_input_json:{material_processing:{item_id:string}}}).workflow_input_json;const connection=(await db.query<{connection_id:string|null}>('SELECT connection_id FROM source_items WHERE id=$1 AND space_id=$2',[workflow.material_processing.item_id,run.space_id])).rows[0];return {itemId:workflow.material_processing.item_id,projectId:deep.project_id,connectionId:connection?.connection_id??null,artifactId:deep.original?.artifact_id??null,caseId:null};}
 const collection=sourceCollectionContextOf(run);
 if(collection){const goal=(run.contract_snapshot_json as {workflow_input_json:{source_goal:{source_connection_id:string;project_id?:string|null}}}).workflow_input_json.source_goal;return {itemId:null,projectId:goal.project_id??collection.project_id,connectionId:goal.source_connection_id,artifactId:null,caseId:null};}
 const trial=trialContext(run);const method=readingMethodOf(run);if(!trial&&!method)return null;
 const workflow=(run.contract_snapshot_json as {workflow_input_json?:{material_processing?:{item_id:string};source_goal?:{goal_id?:string;project_id?:string|null;source_connection_id?:string}}})?.workflow_input_json;
 if(trial){const row=(await db.query<{eval_suite_ref_json:{item_id:string;project_id:string|null;case_id:string}}>(`SELECT eval_suite_ref_json FROM evolvable_asset_evaluation_runs WHERE id=$1 AND space_id=$2`,[trial.evaluation_id,run.space_id])).rows[0];if(!row)throw new HttpError(403,'Trial missing');return {itemId:row.eval_suite_ref_json.item_id,projectId:row.eval_suite_ref_json.project_id,artifactId:((await db.query<{input_json:{authority_proof?:{artifact_id?:string}}}>(`SELECT input_json FROM evaluation_cases WHERE id=$1 AND space_id=$2`,[row.eval_suite_ref_json.case_id,run.space_id])).rows[0]?.input_json.authority_proof?.artifact_id)??null,caseId:row.eval_suite_ref_json.case_id,connectionId:(await db.query<{connection_id:string|null}>(`SELECT connection_id FROM source_items WHERE id=$1 AND space_id=$2`,[row.eval_suite_ref_json.item_id,run.space_id])).rows[0]?.connection_id??null};}
 const goal=workflow?.source_goal;
 const connection=goal?.source_connection_id??(workflow?.material_processing?.item_id?(await db.query<{connection_id:string|null}>(`SELECT connection_id FROM source_items WHERE id=$1 AND space_id=$2`,[workflow.material_processing.item_id,run.space_id])).rows[0]?.connection_id:null);
 return {itemId:workflow?.material_processing?.item_id??null,projectId:goal?.project_id??method!.project_id,connectionId:connection??null,artifactId:null,caseId:null};
}

/** Private candidate provenance must also guard later comparisons made with that strategy. Published method text follows the accepted deployment's scope. */
export async function readingDependencyRuns(db:Queryable,run:RunRecord):Promise<RunRecord[]>{
 const runs=[run];
 const trial=trialContext(run);
 if(trial){
  const versions=(await db.query<{content_json:unknown;status:string}>(`SELECT v.content_json,v.status FROM evolvable_asset_versions v JOIN evolvable_asset_evaluation_runs e ON v.id=e.candidate_version_id WHERE e.id=$1 AND e.space_id=$2`,[trial.evaluation_id,run.space_id])).rows;
  for(const v of versions)if(!['approved','deprecated'].includes(v.status))for(const id of generationVersionRefs(v.content_json)){const parent=await readRunRecord(db, run.space_id,id);if(!parent||!generationOf(parent))throw new HttpError(403,'Candidate provenance missing');runs.push(parent);}
 }
 return runs;
}
