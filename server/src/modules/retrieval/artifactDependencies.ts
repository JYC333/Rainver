import type { RetrievalObjectType } from '@rainver/protocol';
import { optionalObject } from '../routeUtils/values.js';
import { projectSummaryPublication, releaseRefKey, type ReleaseRef } from './releaseRefs.js';
import { contextReportReferences, REPORT_DEPENDENCY_CLOSURE_VERSION, schemaSuggestionFindingsClosed } from './reportClosureContract.js';

/** Retrieval outputs whose stored body is derived from other Space objects:
 * a Brief or Explain report, and the Ask Space session aggregate built over
 * per-domain Briefs. */
export const RETRIEVAL_DERIVED_ARTIFACT_TYPES=['retrieval_brief','retrieval_explain_report','ask_space_session','cross_space_source_summary','cross_space_fused_conclusion'] as const;
/** Persisted Knowledge/Memory report Artifacts and the report operation whose
 * current authority and reference closure (`withheldContextReport`) their
 * stored body must pass on every read — the same gate as that operation's
 * poll result. The review-cycle and observation reports are Context Ops
 * scans; an eval report written by the product diagnostics run is a
 * diagnostics report. */
export const CONTEXT_REPORT_ARTIFACT_OPERATIONS:Readonly<Record<string,string>>={
 retrieval_maintenance_report:'knowledge.maintenance.scan',
 memory_maintenance_report:'memory.maintenance.scan',
 retrieval_eval_report:'knowledge.eval.report',
 retrieval_calibration_decision:'knowledge.eval.calibration.record',
 claim_contradiction_report:'knowledge.claim.contradictions.scan',
 claim_candidate_packet:'knowledge.claim.candidate_packet.create',
 relation_discovery_report:'knowledge.relation.discovery.scan',
 object_schema_suggestion_report:'knowledge.object_schema.suggestions.scan',
 context_review_cycle_report:'knowledge.maintenance.scan',
 context_observation_report:'knowledge.maintenance.scan',
};
const MAINTENANCE_REPORT_TYPES=new Set(['retrieval_maintenance_report','memory_maintenance_report']);
/** Whether a stored Artifact's body and metadata are gated by a current
 * release closure (retrieval-derived or report). */
export const releaseGatedArtifactType=(type:string)=>(RETRIEVAL_DERIVED_ARTIFACT_TYPES as readonly string[]).includes(type)||Object.hasOwn(CONTEXT_REPORT_ARTIFACT_OPERATIONS,type);
/** A withheld report's stored title carries derived counts ("N findings");
 * it is replaced by its type label. Brief/Explain/session titles are the
 * owner's own query and stay. */
export const withheldArtifactTitle=(type:string,title:string)=>Object.hasOwn(CONTEXT_REPORT_ARTIFACT_OPERATIONS,type)?type.split('_').map((w,n)=>n?w:w[0]!.toUpperCase()+w.slice(1)).join(' '):title;
/** A maintenance report's findings each name the objects they derive from;
 * a finding without well-formed object refs (an older or damaged record)
 * cannot be checked and fails closed. */
function maintenanceFindingsWellFormed(metadata:Record<string,unknown>):boolean{
 if(!Array.isArray(metadata.findings))return false;
 return metadata.findings.every(f=>{const r=optionalObject(f);return Boolean(r&&Array.isArray(r.objects)&&r.objects.every(o=>{const v=optionalObject(o);return Boolean(v&&typeof v.object_type==='string'&&v.object_type&&typeof v.object_id==='string'&&v.object_id);}));});
}
const stampedClosure=(metadata:Record<string,unknown>)=>optionalObject(metadata.dependency_closure)?.version===REPORT_DEPENDENCY_CLOSURE_VERSION;
export const isDiagnosticsReport=(type:string,metadata:Record<string,unknown>)=>type==='retrieval_eval_report'&&metadata.source==='product_diagnostic';
/** Whether a stored aggregate report's body honours its dependency-closure
 * contract (see `REPORT_DEPENDENCY_CLOSURE_VERSION`). */
function aggregateReportClosed(type:string,metadata:Record<string,unknown>):boolean{
 const sources=()=>stampedClosure(metadata)&&Array.isArray(metadata.source_artifact_ids)&&metadata.source_artifact_ids.every(id=>typeof id==='string'&&id);
 if(isDiagnosticsReport(type,metadata)||type==='context_observation_report')return sources();
 if(type==='object_schema_suggestion_report')return stampedClosure(metadata)&&schemaSuggestionFindingsClosed(metadata.findings);
 return true;
}
/** Whether the stored shape has a complete dependency list for release or lineage resolution. */
export function contextReportArtifactMetadata(type:string,value:unknown):Record<string,unknown>|null{
 const metadata=optionalObject(value);
 if(!metadata)return null;
 if(MAINTENANCE_REPORT_TYPES.has(type)&&!maintenanceFindingsWellFormed(metadata))return null;
 if(!aggregateReportClosed(type,metadata))return null;
 return metadata;
}
/** The objects a stored context report's body names, as its release closure
 * rechecks them (`contextReportReferences` over its metadata, its own id
 * excluded), for every reader that judges an Artifact by its Source lineage
 * (`objectSourceLineage`). Null when the stored report cannot be checked (not
 * a context report, its findings or dependency closure malformed), exactly
 * where `contextReportArtifactWithheld` fails closed. */
export function contextReportLineageRefs(artifact:{id:string;artifact_type:string;metadata_json:unknown}):Array<{resource_type:string;id:string}>|null{
 if(!Object.hasOwn(CONTEXT_REPORT_ARTIFACT_OPERATIONS,artifact.artifact_type))return null;
 const metadata=contextReportArtifactMetadata(artifact.artifact_type,artifact.metadata_json);
 if(!metadata)return null;
 return contextReportReferences(metadata).filter(r=>r.type!=='artifact'||r.id!==artifact.id).map(r=>({resource_type:r.type,id:r.id}));
}
/** Every ref a Brief/Explain body or metadata derives from: items, citations,
 * stale/thin and LLM gap refs, and an Explain target. */
export function retrievalContributingRefs(metadata:Record<string,unknown>):{refs:ReleaseRef[];malformed:boolean}{
 const refs:ReleaseRef[]=[];let malformed=false;
 const publications=new Map<string,ReleaseRef>();
 const take=(value:unknown,item=false)=>{
  if(!value||typeof value!=='object'){malformed=true;return;}
  const v=value as Record<string,unknown>;
  if(typeof v.object_type!=='string'||typeof v.object_id!=='string'){malformed=true;return;}
  const ref:ReleaseRef={object_type:v.object_type as RetrievalObjectType,object_id:v.object_id};
  if(ref.object_type!=='project_public_summary'){refs.push(ref);return;}
  const existing=publications.get(ref.object_id);
  if(item||v.publication_id!==undefined||v.source_draft_version!==undefined){
   const binding=projectSummaryPublication(v);
   if(!binding){malformed=true;return;}
   Object.assign(ref,binding);
   if(item&&!existing){publications.set(ref.object_id,ref);refs.push(ref);return;}
   if(!existing||releaseRefKey(ref)!==releaseRefKey(existing)){malformed=true;return;}
  }
  if(existing)refs.push(existing);else malformed=true;
 };
 // A listed entry that is not a ref (a bare id, a number, null) cannot be checked: the list is malformed.
 const list=(value:unknown,item=false)=>{if(value===undefined||value===null)return;if(!Array.isArray(value)){malformed=true;return;}for(const v of value){if(v&&typeof v==='object'&&!Array.isArray(v))take(v,item);else malformed=true;}};
 list(metadata.item_refs,true);list(metadata.citations);
 const gaps=metadata.gap_analysis;
 // stale/thin are ref lists; LLM gap findings (strings or free-form records)
 // contribute only the refs they carry, never by being unparseable.
 if(gaps&&typeof gaps==='object'){
  const g=gaps as Record<string,unknown>;list(g.stale);list(g.thin);
  for(const [key,value] of Object.entries(g))if(key!=='stale'&&key!=='thin'&&Array.isArray(value))for(const v of value)if(v&&typeof v==='object'&&typeof (v as Record<string,unknown>).object_type==='string'&&typeof (v as Record<string,unknown>).object_id==='string')take(v);
 }
 if(metadata.target&&typeof metadata.target==='object')take(metadata.target);
 return {refs,malformed};
}
