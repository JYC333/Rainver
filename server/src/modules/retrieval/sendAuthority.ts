import type {Queryable,SpaceUserIdentity} from '../routeUtils/common.js';
import {HttpError,withQueryableTransaction} from '../routeUtils/common.js';
import {authorizeJobEffect,lockCurrentJobClaim} from '../jobs/effectAuthority.js';
import {lockRetrievalReleaseBatch,withheldPinnedReleaseRefs,type ReleaseGroup,type RetrievalReleaseScope,releaseRefKey} from './releaseClosure.js';
import type {RetrievalRegistry} from './registry.js';
import {readSpaceRetrievalSettings} from './settings.js';
import {loadSourcePolicySnapshots,sourceEgressPoliciesForSnapshots} from './sourcePolicy.js';
import {retrievalEgressAllowed,type RetrievalSendAuthority,type RetrievalSendCandidate,type RetrievalEgressDestination} from './egress/egressPolicy.js';
import { canonical } from "../systemActions/operations/requestIdentity.js";

const sendRef=(c:RetrievalSendCandidate)=>({object_type:c.objectType,object_id:c.objectId,...c.summaryPublication});

type Contribution={registry:RetrievalRegistry;candidate:RetrievalSendCandidate};
/** Pin and authorize the exact provider contributions in the caller's admission
 * transaction. The caller holds the Space egress settings lock and owns the
 * execution gate and commit boundary. */
export async function authorizeRetrievalSendContent(
 tx:Queryable,identity:SpaceUserIdentity,payload:readonly Contribution[],destination:RetrievalEgressDestination,
 options:Pick<RetrievalReleaseScope,'additionalProjects'|'additional'>&{agentId?:string|null}={},
):Promise<void>{
 const groups:ReleaseGroup[]=payload.map(({registry,candidate:c})=>({registry,refs:[sendRef(c)]}));
 const {agentId,...scope}=options;
 await lockRetrievalReleaseBatch(tx,[{space:identity.spaceId,user:identity.userId,groups,...scope,pinSourceOwnership:true,compareClaimEdges:true}]);
 if(payload.some(({candidate})=>candidate.objectType==='project_public_summary'&&!candidate.summaryPublication))throw new HttpError(403,'Project publication version unavailable');
 if(await withheldPinnedReleaseRefs(tx,identity,groups,null,{canonical:true,agentId}))throw new HttpError(403,'Retrieval provider authority withdrawn');
 const sourceIds=new Set<string>();
 for(const {registry,candidate:c} of payload){
  const adapter=registry.adapterFor(c.objectType);
  const current=await adapter?.revalidate(tx,identity.spaceId,c.objectType,c.objectId,identity.userId);
  const object=await adapter?.loadCanonical(tx,identity.spaceId,c.objectType,c.objectId);
  if(!current||!object||current.title!==c.title||current.text!==c.text||canonical([...object.sourceConnectionIds].sort())!==canonical([...(c.sourceConnectionIds??[])].sort()))throw new HttpError(409,'Retrieval provider content changed');
  object.sourceConnectionIds.forEach(id=>sourceIds.add(id));
 }
 const settings=await readSpaceRetrievalSettings(tx,identity.spaceId);
 const snapshots=await loadSourcePolicySnapshots(tx,identity.spaceId,[...sourceIds]);
 if(!retrievalEgressAllowed({object_type:'retrieval',object_id:identity.spaceId},{externalEgressEnabled:settings.externalEgressEnabled,destination,payloadSourceConnectionIds:[...sourceIds],sourcePolicies:sourceEgressPoliciesForSnapshots(snapshots)}))throw new HttpError(403,'Retrieval provider consent withdrawn');
}

/** Request-local provenance, not an execution engine or a reusable grant.
 * Every physical call reacquires the current claim, complete Source release
 * closure, canonical payload and consent. Nothing holds a transaction over I/O.
 * Combined answers inherit every original contribution, never synthetic ids. */
export function createRetrievalSendAuthority(db:Queryable,identity:SpaceUserIdentity){
 const contributions=new Map<string,Contribution>();
 const guard=(payload:readonly Contribution[])=>(destination:RetrievalEgressDestination)=>withQueryableTransaction(db,async tx=>{
  await lockCurrentJobClaim(tx);
  await tx.query('SELECT pg_advisory_xact_lock_shared(hashtext($1))',[`runtime-egress-settings:${identity.spaceId}`]);
  await authorizeRetrievalSendContent(tx,identity,payload,destination);
  // Mark irreversible start under the same current claim and consent locks.
  // A lost response leaves the existing single-attempt unknown fence intact.
  await authorizeJobEffect(tx);
 });
 return {
  query:guard([]),
  forRegistry(registry:RetrievalRegistry):RetrievalSendAuthority{return candidates=>{
   const payload=candidates.map(candidate=>({registry,candidate:{...candidate,sourceConnectionIds:[...(candidate.sourceConnectionIds??[])]}}));
   for(const c of payload)contributions.set(releaseRefKey(sendRef(c.candidate)),c);
   return guard(payload);
  };},
  combined:()=>guard([...contributions.values()]),
 };
}
