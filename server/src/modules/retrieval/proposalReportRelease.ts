import {withQueryableTransaction,type Queryable,type SpaceUserIdentity} from '../routeUtils/common.js';
import {releaseGatedArtifactType,retrievalArtifactWithheld} from './artifactRelease.js';
import {sourceItemFullContentReadClause} from '../sources/sourceItemAccess.js';
import {proposalReportDependencies} from './proposalReportDependencies.js';
export {proposalReportDependencies,withheldProposalTitle} from './proposalReportDependencies.js';

const SOURCE_DECISION_GENERATOR='source_post_processing_decision_review';

export function isSourceDecisionProposalSql(alias:string):string{
 const metadata=`${alias}.payload_json->'metadata'`;
 return `(${alias}.proposal_type='knowledge_create' AND (
   COALESCE(${metadata}->>'generated_by'='${SOURCE_DECISION_GENERATOR}',false)
   OR COALESCE(jsonb_typeof(${metadata}->'source_post_processing_decision_id')='string'
     AND btrim(${metadata}->>'source_post_processing_decision_id')<>'',false)
 ))`;
}

export function sourceDecisionProposalPayloadSql(alias:string):string{
 return `CASE WHEN ${isSourceDecisionProposalSql(alias)} THEN jsonb_build_object(
   'metadata',jsonb_build_object(
     'generated_by',${alias}.payload_json->'metadata'->'generated_by',
     'source_post_processing_decision_id',${alias}.payload_json->'metadata'->'source_post_processing_decision_id'
   ),
   'source_refs',${alias}.payload_json->'source_refs'
 ) END AS payload_json`;
}

/** Whether a report-derived Proposal's title, summary, rationale and
 * provenance must be withheld from this person NOW: every report Artifact it
 * derives from must exist, be a release-gated report and pass that report's
 * current closure (`retrievalArtifactWithheld` — report authority, every
 * referenced object `full` with its canonical Source policy, nested reports
 * recursively). Decision only; the Proposal's own visibility, approval and
 * revision gates are unchanged. One transaction, so a read waits on an
 * uncommitted withdrawal and sees its outcome. */
export async function proposalReportWithheld(db:Queryable,identity:SpaceUserIdentity,proposal:{proposal_type:string;payload_json:unknown}):Promise<boolean>{
 const deps=proposalReportDependencies(proposal.proposal_type,proposal.payload_json);
 if(!deps)return false;
 if(deps.malformed)return true;
 return withQueryableTransaction(db,async tx=>{
  for(const artifactId of deps.artifactIds){
   const row=(await tx.query<{id:string;artifact_type:string;metadata_json:unknown}>('SELECT id,artifact_type,metadata_json FROM artifacts WHERE space_id=$1 AND id=$2',[identity.spaceId,artifactId])).rows[0];
   if(!row||!releaseGatedArtifactType(row.artifact_type))return true;
   if(await retrievalArtifactWithheld(tx,identity,row,null))return true;
  }
  return false;
 });
}

/** Generated Source reviews copy titles and excerpts from their input item. */
export async function sourceDecisionProposalWithheld(
 db:Queryable,identity:SpaceUserIdentity,proposal:{proposal_type:string;payload_json:unknown},
):Promise<boolean>{
 if(proposal.proposal_type!=='knowledge_create')return false;
 const payload=proposal.payload_json as {metadata?:{generated_by?:unknown;source_post_processing_decision_id?:unknown};source_refs?:unknown}|null;
 const metadata=payload?.metadata;
 const decisionId=metadata?.source_post_processing_decision_id;
 if(!payload||(metadata?.generated_by!==SOURCE_DECISION_GENERATOR
   && !(typeof decisionId==='string'&&decisionId.trim())))return false;
 if(!Array.isArray(payload.source_refs)||!payload.source_refs.length)return true;
 const ids=new Set<string>();
 for(const ref of payload.source_refs){
  if(ref?.type!=='source_item'||typeof ref.id!=='string'||!ref.id.trim())return true;
  ids.add(ref.id);
 }
 const readable=await db.query(
  `SELECT i.id FROM source_items i WHERE i.space_id=$1 AND i.id=ANY($2::varchar[])
      AND i.deleted_at IS NULL AND ${sourceItemFullContentReadClause('i','$3')}`,
  [identity.spaceId,[...ids],identity.userId],
 );
 return readable.rows.length!==ids.size;
}

/** Whether a Proposal's displayed title and summary are withheld from this
 * person now: a report-derived one by its report (`proposalReportWithheld`,
 * which also gates acceptance), and a legacy definition Proposal by the
 * Sources its stored Brief cites (`legacyDefinitionWithheld`, display only). */
export async function proposalDisplayWithheld(db:Queryable,identity:SpaceUserIdentity,proposal:{proposal_type:string;payload_json:unknown}):Promise<boolean>{
 if(await sourceDecisionProposalWithheld(db,identity,proposal))return true;
 if(await proposalReportWithheld(db,identity,proposal))return true;
 const {legacyDefinitionWithheld}=await import('../projects/legacyDefinitionRelease.js');
 return legacyDefinitionWithheld(db,identity,proposal);
}
