import { CONTEXT_REPORT_OPERATION_SCHEMAS } from "@rainver/protocol";
import { withQueryableTransaction, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { contentDecisionFromDb } from "../access/contentAccessQuery.js";
import type { ContentReadOptions } from "../access/artifactContentDecision.js";
import type { ContextReportRef } from "./reportClosureContract.js";
import { pinReportReleaseBatch } from "./reportReleaseBatch.js";
import { checkContextReportRelease } from "./contextReportRead.js";
import { onReportReleasePath } from "./reportReleasePath.js";
export { authorizeContextReport } from "./contextReportRead.js";

export const isContextReport=(operation:string)=>Object.hasOwn(CONTEXT_REPORT_OPERATION_SCHEMAS,operation);
/** How many references of one report value are not releasable to this
 * person NOW, in the caller's transaction: pin the shared ordered closure of
 * every referenced Knowledge/Memory object (with its Source lineage) and every
 * other referenced resource, recheck the report authority, require `full` on
 * every reference, then run the same release decision as a live search result
 * — adapter read and the Source policy gate (`sourcePolicyAllowsRead`:
 * consent, archive, owner) over each Knowledge/Memory reference's canonical
 * Source lineage, with no projection dependency (`withheldPinnedReleaseRefs`
 * `canonical`). A published Project public summary ref (a schema suggestion
 * counting it) joins the same closure through the Project registry: the
 * Project audience is pinned with the Source closure, and the release needs
 * the live publication, an active Project and the publication's Source
 * references passing the viewer's Source policy. It has no content resource
 * of its own and records no content read. A lost report authority throws (404). On a full release with
 * `auditReason`, records the reads (B11: only for a viewer other than the
 * owner). `exclude` drops one self-reference (a stored report's own id). */
export async function withheldContextReport(tx:Queryable,i:SpaceUserIdentity,op:string,input:unknown,value:unknown,auditReason:string|null,exclude?:ContextReportRef,options:ContentReadOptions={}):Promise<number>{
 return onReportReleasePath(exclude?.id,1,()=>checkContextReportRelease(pinReportReleaseBatch,contentDecisionFromDb,tx,i,op,input,value,auditReason,exclude,options));
}

/** A report result is released whole or not at all, in one transaction
 * (`withheldContextReport`). Any refusal withholds every finding, title and
 * count. Serves every Knowledge and Memory report operation (maintenance,
 * eval, contradictions, relations, schema suggestions, Memory
 * maintenance/Job, consolidation); a persisted report Artifact passes the
 * same closure on every read (`retrieval/artifactRelease.ts`). */
export async function releaseContextReport(db:Queryable,i:SpaceUserIdentity,op:string,input:unknown,value:unknown){
 return withQueryableTransaction(db,async tx=>{
  const withheld=await withheldContextReport(tx,i,op,input,value,'Context report result read');
  return withheld?{result:null,withheld}:{result:value,withheld:0};
 });
}
