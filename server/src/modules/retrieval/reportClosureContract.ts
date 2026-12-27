import { optionalObject } from "../routeUtils/values.js";

/** Version of the dependency-closure contract a stored aggregate report
 * records (`dependency_closure.version`). Producers that aggregate — the
 * product diagnostics eval report and the object schema suggestion report —
 * write the complete set of contributing objects/Artifacts beside the numbers
 * and stamp this version. A stored aggregate without it (an older record
 * whose producer dropped the references) cannot be rechecked and fails
 * closed; a stamped report with an empty closure is a legitimate empty
 * report and is released. */
export const REPORT_DEPENDENCY_CLOSURE_VERSION=1;
export const reportDependencyClosureMarker=()=>({version:REPORT_DEPENDENCY_CLOSURE_VERSION});
/** A schema suggestion finding counts the visible rows behind it; every one
 * of those rows must be named in `evidence_refs` (one per counted row) so a
 * later withdrawal reaches the finding. A published Project public summary
 * is no exception: its ref is the Project id, rechecked against the current
 * publication, active Project and the publication's Source references. A
 * zero count with no refs is a legitimate empty finding. */
export function schemaSuggestionFindingsClosed(findings:unknown):boolean{
 if(!Array.isArray(findings))return false;
 return findings.every(f=>{
  const r=optionalObject(f);if(!r||!Array.isArray(r.evidence_refs))return false;
  const count=Number(r.visible_usage_count);if(!Number.isInteger(count)||count<0)return false;
  if(!r.evidence_refs.every(o=>{const v=optionalObject(o);return Boolean(v&&typeof v.object_type==='string'&&v.object_type&&typeof v.object_id==='string'&&v.object_id);}))return false;
  return r.evidence_refs.length===count;
 });
}

export type ContextReportRef = {type:string;id:string};
/** Every typed report reference is rechecked, including nested proposed actions
 * and input artifacts. No report fragment or count survives a refused reference. */
export function contextReportReferences(value:unknown):ContextReportRef[]{
 const refs=new Map<string,ContextReportRef>();
 const add=(type:string,id:unknown)=>{if(typeof id==='string'&&id)refs.set(type+':'+id,{type,id});};
 const keys:Record<string,string>={claim_id:'space_object',from_claim_id:'space_object',to_claim_id:'space_object',subject_object_id:'space_object',from_object_id:'space_object',to_object_id:'space_object',memory_id:'memory',target_memory_id:'memory',target_memory_ids:'memory',related_memory_ids:'memory',artifact_id:'artifact',last_report_artifact_id:'artifact',last_packet_proposal_id:'proposal',source_artifact_ids:'artifact',evidence_artifact_ids:'artifact',candidate_packet_artifact_id:'artifact',proposal_id:'proposal',proposal_ids:'proposal',proposals_created:'proposal',candidate_packet_proposal_id:'proposal',activity_id:'activity',activity_ids:'activity',activities_processed:'activity',activities_skipped:'activity',activities_failed:'activity',activities_awaiting_share:'activity',match_ids:'memory'};
 const visit=(v:unknown)=>{if(!v||typeof v!=='object')return;if(Array.isArray(v)){v.forEach(visit);return;}const r=v as Record<string,unknown>;
  if(typeof r.object_type==='string'&&typeof r.object_id==='string')add(['knowledge_item','note','claim','source','person','organization'].includes(r.object_type)?'space_object':r.object_type==='memory_entry'?'memory':r.object_type,r.object_id);
  for(const [k,x] of Object.entries(r)){if(keys[k]){if(Array.isArray(x))x.forEach(id=>add(keys[k]!,id));else add(keys[k]!,x);}visit(x);}
 };visit(value);return [...refs.values()];
}
