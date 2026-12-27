import type {Queryable} from '../../routeUtils/common.js';
import {capturePolicyScanState} from '../capturePolicy.js';
import {enforceSourceRetentionPolicy} from '../sourceConsent.js';
import type {GoalRow} from './access.js';
import type {GoalBindingRow} from './worker.js';

/**
 * A follow's collection queues the same follow-up the Channel scan queues (`extractionWorker`
 * connection_scan): under the Source's capture policy, an `extract_text` or `snapshot` job for each
 * collected original of this Source that has no body yet and no such job pending, while the Source's current
 * retention policy still keeps what that job fetches. It runs in the
 * materialization transaction, so the job exists exactly when the membership does; the extraction
 * worker then fills the body and Information Library intake retains it (library/intake.ts).
 * Agent-supplied results are not fetched here: their original is read only by their own Reading path.
 */
export async function queueGoalFollowUpExtraction(tx:Queryable,g:GoalRow,b:GoalBindingRow,connectionId:string,goalRunId:string,itemIds:string[]){
 if(!itemIds.length||b.spec_json.implementation.kind==='agent_search')return [];
 const source=(await tx.query<{capture_policy:string;policy_json:unknown}>('SELECT capture_policy,policy_json FROM source_connections WHERE id=$1 AND space_id=$2',[connectionId,g.space_id])).rows[0];
 const policy=capturePolicyScanState(source?.capture_policy??'reference_only');
 if(!policy.followUpJobType)return [];
 // The Source's current retention (`policy_json.retention_policy`) decides too: a policy lowered below what the
 // fetch keeps (e.g. to metadata or summary) queues nothing, as the extraction worker would refuse it anyway.
 try{enforceSourceRetentionPolicy(source?.policy_json,policy.retention);}catch{return [];}
 const queued=await tx.query<{source_item_id:string}>(`INSERT INTO extraction_jobs(id,space_id,connection_id,source_item_id,job_type,status,metadata_json,created_at)
  SELECT gen_random_uuid()::text,si.space_id,si.connection_id,si.id,$4::varchar,'pending',jsonb_build_object('created_by','source_goal_collection','goal_id',$5::text,'goal_run_id',$6::text),now()
    FROM source_items si
   WHERE si.space_id=$1 AND si.id=ANY($2::varchar[]) AND si.connection_id=$3 AND si.deleted_at IS NULL
     AND si.item_type IN ('external_url','feed_entry') AND si.content_state IN ('metadata_only','excerpt_saved')
     AND NOT EXISTS(SELECT 1 FROM extraction_jobs j WHERE j.space_id=si.space_id AND j.source_item_id=si.id AND j.job_type=$4::varchar AND j.status IN ('pending','running') AND NOT COALESCE(j.metadata_json->'stored_original'='true'::jsonb,false))
  RETURNING source_item_id`,[g.space_id,itemIds,connectionId,policy.followUpJobType,g.id,goalRunId]);
 const ids=queued.rows.map(r=>r.source_item_id);
 if(ids.length)await tx.query('UPDATE source_items SET content_state=$3,updated_at=now() WHERE space_id=$1 AND id=ANY($2::varchar[])',[g.space_id,ids,policy.contentState]);
 return ids;
}
