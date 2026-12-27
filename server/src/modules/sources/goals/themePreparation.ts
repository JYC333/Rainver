import {PROJECT_THEME_LIMITS} from '@rainver/protocol';
import {HttpError,type Queryable,type SpaceUserIdentity} from '../../routeUtils/common.js';
import type {ServerConfig} from '../../../config.js';
import {PgSourcesRepository} from '../repository.js';
import {retainedAnalysisPolicySql} from '../materialProcessing/policy.js';
import {ITEM_FETCH_JOB_SQL,JOINABLE_FETCH_TYPES_SQL} from '../extractionJobScope.js';
import {supersededByPdfSql} from '../pdfOriginals.js';
/** Deterministic extraction only, under existing retention/transport/quota
 * authority. Never asks an Agent to attest original text. Bounded per batch.
 * The authorized analysis needs the text, so it asks for it, item by item, as this owner (`itemAction`): each request
 * proves the item and its saved version again. A PDF already saved is read from that version, while an item this round
 * saw change is fetched again first.
 * An original whose fetch the collection already queued (followUpExtraction.ts: `extract_text` or
 * `snapshot`) is left to that one job (told that text is wanted), which wakes the round when it settles; a second job would only
 * rewrite its state and hold the barrier longer.
 * An original this owner may not read is not prepared for them, the round reads the item as having none, and the
 * collection's record counts it (`originals_not_readable`) without naming it. */
export async function prepareThemeOriginals(db:Queryable,config:ServerConfig,identity:SpaceUserIdentity,goalId:string,itemIds:string[],auditId:string):Promise<number>{
 if(!itemIds.length)return 0;
 const changed="EXISTS(SELECT 1 FROM source_goal_item_changes ch WHERE ch.space_id=i.space_id AND ch.goal_id=g.id AND ch.source_item_id=i.id AND ch.goal_run_id=$4)";
 const fetching=`EXISTS(SELECT 1 FROM extraction_jobs WHERE extraction_jobs.space_id=i.space_id AND extraction_jobs.source_item_id=i.id AND extraction_jobs.job_type IN ${JOINABLE_FETCH_TYPES_SQL}
   AND extraction_jobs.status IN ('pending','running') AND ${ITEM_FETCH_JOB_SQL})`;
 // Wanted: an item being fetched (its job is told), one without current text (none at all, or only that of a PDF replaced since), or one this round saw change.
 const items=(await db.query<{id:string;changed:boolean;fetching:boolean}>(`SELECT i.id,${changed} AS changed,${fetching} AS fetching FROM source_items i JOIN source_goals g ON g.space_id=i.space_id AND g.id=$2 JOIN source_connections c ON c.id=i.connection_id AND c.space_id=i.space_id
  WHERE i.space_id=$1 AND i.id=ANY($3::varchar[]) AND i.deleted_at IS NULL AND g.project_id IS NOT NULL
   AND g.compatibility_json->'theme_analysis'->>'enabled'='true' AND g.compatibility_json->'theme_analysis'->>'version_id'=g.active_version_id
   AND ${retainedAnalysisPolicySql('c')}
   AND (${changed} OR ${fetching} OR NOT EXISTS(SELECT 1 FROM source_snapshots original JOIN artifacts body ON body.id=original.artifact_id AND body.space_id=original.space_id
   WHERE original.source_item_id=i.id AND original.space_id=i.space_id AND original.snapshot_type='extracted' AND original.reading_role IS DISTINCT FROM 'analysis'
    AND body.metadata_json->>'extraction_method' IN ('structured_html_v1','markdown_v1','plain_text_v1','pdf_text_v1')
    AND NOT ${supersededByPdfSql('original.space_id','original.source_item_id','original.artifact_id')}))
  ORDER BY i.id`,[identity.spaceId,goalId,itemIds,auditId])).rows;
 const repository=new PgSourcesRepository(db,config);let prepared=0,unreadable=0;
 for(const i of items){
  if(!i.fetching&&prepared>=PROJECT_THEME_LIMITS.originalPreparations)continue;
  try{await repository.itemAction(identity,i.id,{action:'extract_text',refetch:i.changed});if(!i.fetching)prepared++;}
  catch(error){if(!(error instanceof HttpError)||![403,404].includes(error.statusCode))throw error;unreadable++;}
 }
 return unreadable;
}
