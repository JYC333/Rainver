export const SOURCE_DECISION_GENERATOR='source_post_processing_decision_review';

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
