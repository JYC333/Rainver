import { CONTEXT_REPORT_ARTIFACT_OPERATIONS, contextReportArtifactMetadata, isDiagnosticsReport, RETRIEVAL_DERIVED_ARTIFACT_TYPES, retrievalContributingRefs } from './artifactDependencies.js';
import {getReportReleasePlan} from "./reportReleasePlan.js";
import type {pinReportReleaseBatch} from "./reportReleaseBatch.js";
import { checkContextReportRelease } from "./contextReportRead.js";
import type { ContentAccessDecision } from "../access/contentAccessTypes.js";
import type {RetrievalObjectType} from '@rainver/protocol';
import {HttpError,withQueryableTransaction,type Queryable,type SpaceUserIdentity} from '../routeUtils/common.js';
import {isSpaceOwnerOrAdminIn} from '../routeUtils/access.js';
import {lockCurrentJobClaim} from '../jobs/effectAuthority.js';
import type {JobEnvelopeForHandler} from '../jobs/handlerRegistry.js';
import type {RetrievalRegistry} from './registry.js';
import {projectSummaryPublication,releaseRefKey,withheldReleaseRefs,type ReleaseGroup,type ReleaseRef,type RetrievalReleaseOptions} from './releaseClosure.js';
import { optionalObject } from "../routeUtils/values.js";
import type { ContentReadOptions } from "../access/artifactContentDecision.js";

import { onReportReleasePath } from './reportReleasePath.js';

type Ref=ReleaseRef;
type ReleaseArtifact={id?:string;artifact_type:string;metadata_json:unknown};
async function contextReportArtifactWithheld(authority: ArtifactReleaseAuthority, db:Queryable,identity:SpaceUserIdentity,artifact:ReleaseArtifact,auditReason:string|null,options:ContentReadOptions):Promise<boolean>{
 const metadata=contextReportArtifactMetadata(artifact.artifact_type,artifact.metadata_json);
 if(!metadata)return true;
 const op=isDiagnosticsReport(artifact.artifact_type,metadata)?'knowledge.eval.diagnostics.report':CONTEXT_REPORT_ARTIFACT_OPERATIONS[artifact.artifact_type]!;
 try{
  return await withQueryableTransaction(db,async tx=>await checkContextReportRelease(authority.pinReportReleaseBatch,authority.decideContent,tx,identity,op,{review_scope:metadata.review_scope==='space_ops'?'space_ops':undefined},metadata,auditReason,artifact.id?{type:'artifact',id:artifact.id}:undefined,options)>0);
 }catch(error){if(error instanceof HttpError&&[403,404,409].includes(error.statusCode))return true;throw error;}
}
export class RetrievalArtifactWithheld extends Error{constructor(){super('A contributing source is no longer releasable to this person');this.name='RetrievalArtifactWithheld';}}

/** Refs owned by one registry, checked by the shared release closure
 * (`releaseClosure.ts`) in the caller's transaction. Returns the number of
 * refs that are not releasable now. */
export async function withheldRetrievalRefs(tx:Queryable,identity:SpaceUserIdentity,registry:RetrievalRegistry,refs:readonly Ref[],auditReason:string|null,options:RetrievalReleaseOptions={}):Promise<number>{
 return withheldReleaseRefs(tx,identity,[{registry,refs}],auditReason,options);
}

interface Registries {
 knowledge: RetrievalRegistry;
 memory: RetrievalRegistry;
 source: RetrievalRegistry;
 project: RetrievalRegistry;
 inquiry: RetrievalRegistry;
}

export interface ArtifactReleaseAuthority {
 registries: Registries;
 pinReportReleaseBatch: typeof pinReportReleaseBatch;
 decideContent(db: Queryable, identity: SpaceUserIdentity, type: string, id: string, options: ContentReadOptions): Promise<ContentAccessDecision>;
 authorizeStoredPointer(db: Queryable, userId: string, artifactId: string, auditReads: boolean, options: ContentReadOptions): Promise<void>;
}

/** The single-registry closure of a Brief or Explain report. */
function briefGroups(registries: Registries, artifactType:string,metadata:Record<string,unknown>):ReleaseGroup[]|null{
 const {refs,malformed}=retrievalContributingRefs(metadata);
 if(malformed)return null;
 if(!refs.length)return [];
 const all=Object.values(registries);
 const owners=new Set(refs.map(ref=>all.find(registry=>registry.objectTypes().includes(ref.object_type))));
 if(owners.has(undefined)||owners.size>1)return null;
 if(artifactType==='retrieval_explain_report'&&owners.size&&!owners.has(registries.knowledge))return null;
 const registry=[...owners][0];
 return registry?[{registry,refs}]:[];
}

/** An Ask Space session derives its combined answer, gap summary and
 * provenance from every answering domain, including one whose own Brief
 * failed to save. Its closure is the recorded per-domain `contributions`;
 * every nested Brief and every provenance entry must lie inside it. Anything
 * unresolvable (no contributions, unknown domain, a ref outside its domain, a
 * missing or foreign nested Brief) fails closed. */
async function sessionGroups(tx:Queryable,identity:SpaceUserIdentity,r:Registries,metadata:Record<string,unknown>):Promise<ReleaseGroup[]|null>{
 const domains:Record<string,RetrievalRegistry>={knowledge:r.knowledge,memory:r.memory,source:r.source,project:r.project,inquiry:r.inquiry};
 if(!Array.isArray(metadata.contributions))return null;
 const byDomain=new Map<string,Map<string,Ref>>();
 for(const entry of metadata.contributions){
  const e=optionalObject(entry),registry=e&&typeof e.domain==='string'?domains[e.domain]:undefined;
  if(!e||!registry||!Array.isArray(e.refs))return null;
  const refs=byDomain.get(e.domain as string)??new Map<string,Ref>();
  for(const value of e.refs){
   const v=optionalObject(value);
   if(!v||typeof v.object_type!=='string'||typeof v.object_id!=='string'||!registry.objectTypes().includes(v.object_type as RetrievalObjectType))return null;
   const ref:Ref={object_type:v.object_type as RetrievalObjectType,object_id:v.object_id};
   if(ref.object_type==='project_public_summary'){
    const binding=projectSummaryPublication(v);
    if(!binding)return null;
    Object.assign(ref,binding);
   }
   const key=ref.object_type+':'+ref.object_id;
   const existing=refs.get(key);
   if(existing&&releaseRefKey(existing)!==releaseRefKey(ref))return null;
   refs.set(key,ref);
  }
  byDomain.set(e.domain as string,refs);
 }
 const recorded=(domain:unknown,ref:{object_type:unknown;object_id:unknown})=>typeof domain==='string'?byDomain.get(domain)?.get(String(ref.object_type)+':'+String(ref.object_id)):undefined;
 for(const value of Array.isArray(metadata.provenance)?metadata.provenance:metadata.provenance===undefined?[]:[null]){const v=optionalObject(value);if(!v||!recorded(v.domain,v as {object_type:unknown;object_id:unknown}))return null;}
 const nested=metadata.brief_artifact_refs===undefined?[]:metadata.brief_artifact_refs;
 if(!Array.isArray(nested))return null;
 for(const value of nested){
  const v=optionalObject(value);if(!v||typeof v.artifact_id!=='string')return null;
  const brief=(await tx.query<{metadata_json:unknown}>("SELECT metadata_json FROM artifacts WHERE space_id=$1 AND id=$2 AND artifact_type='retrieval_brief' AND owner_user_id=$3",[identity.spaceId,v.artifact_id,identity.userId])).rows[0];
  const m=optionalObject(brief?.metadata_json);if(!m)return null;
  const {refs,malformed}=retrievalContributingRefs(m);
  if(malformed||refs.some(ref=>{
   const contribution=recorded(v.domain,ref);
   return !contribution||releaseRefKey(contribution)!==releaseRefKey(ref);
  }))return null;
 }
 const groups=new Map<RetrievalRegistry,Ref[]>();
 for(const [domain,refs] of byDomain){
  const registry=domains[domain]!;
  const group=groups.get(registry);
  if(group){
   for(const ref of refs.values())group.push(ref);
  }else groups.set(registry,[...refs.values()]);
 }
 return [...groups].map(([registry,refs])=>({registry,refs}));
}

/** Whether a retrieval-derived Artifact (Brief, Explain report or Ask Space
 * session) must be withheld whole from this person NOW. Every contributing
 * ref passes the same canonical release closure as the live request result —
 * root decision `full`, adapter read, Source policy — under one ordered lock
 * set; any withheld, unknown, mixed-domain (Brief/Explain) or unparseable
 * dependency withholds the whole derived body and metadata. An Explain report
 * also needs the current Space maintenance role. A persisted report
 * (`CONTEXT_REPORT_ARTIFACT_OPERATIONS`) passes its operation's poll closure
 * instead (`withheldContextReport`): current report authority, every
 * referenced object `full` with its Source policy; any withheld reference,
 * lost authority or malformed maintenance finding withholds it whole. Other
 * Artifact types are unaffected. A changed lineage while waiting fails
 * closed. */
export async function retrievalArtifactWithheldWith(authority: ArtifactReleaseAuthority, db:Queryable,identity:SpaceUserIdentity,artifact:ReleaseArtifact,auditReason:string|null,options:ContentReadOptions={}):Promise<boolean>{
 if(getReportReleasePlan(db))await authority.pinReportReleaseBatch(db,identity,[artifact]);
 if(artifact.artifact_type==='cross_space_source_summary'||artifact.artifact_type==='cross_space_fused_conclusion'){
  if(!artifact.id)return true;
  try{
   return await withQueryableTransaction(db,async tx=>{
    await authority.authorizeStoredPointer(tx,identity.userId,artifact.id!,auditReason!==null,options);
    return false;
   });
  }catch(error){if(error instanceof HttpError&&[403,404,409].includes(error.statusCode))return true;throw error;}
 }

 if(Object.hasOwn(CONTEXT_REPORT_ARTIFACT_OPERATIONS,artifact.artifact_type)){
  return onReportReleasePath(artifact.id, true, () =>
   contextReportArtifactWithheld(authority,db,identity,artifact,auditReason,options));
 }
 if(!(RETRIEVAL_DERIVED_ARTIFACT_TYPES as readonly string[]).includes(artifact.artifact_type))return false;
 const metadata=optionalObject(artifact.metadata_json);
 if(!metadata)return true;
 const explain=artifact.artifact_type==='retrieval_explain_report';
 try{
  return await withQueryableTransaction(db,async tx=>{
   const groups=artifact.artifact_type==='ask_space_session'
    ?await sessionGroups(tx,identity,authority.registries,metadata)
    :briefGroups(authority.registries,artifact.artifact_type,metadata);
   if(!groups)return true;
   if(groups.length&&await withheldReleaseRefs(tx,identity,groups,auditReason,options)>0)return true;
   // Role after the release closure: membership follows audience locks.
   return explain&&!await isSpaceOwnerOrAdminIn(tx,identity.spaceId,identity.userId);
  });
 }catch(error){if(error instanceof HttpError&&(error.statusCode===409||error.statusCode===403))return true;throw error;}
}

/** After provider I/O, persist a retrieval-derived Artifact in one short
 * transaction: lock the current Job claim (when running as a Job), re-run the
 * complete current release closure for its contributing refs (and Explain's
 * maintenance role), then write. Lost claim or withdrawn authority writes
 * nothing; unknown outcomes are not retried here. */
export async function settleRetrievalArtifactWith<T>(authority: ArtifactReleaseAuthority, db:Queryable,identity:SpaceUserIdentity,artifact:{artifact_type:string;metadata_json:unknown},write:(tx:Queryable)=>Promise<T>,job?:JobEnvelopeForHandler):Promise<T>{
 return withQueryableTransaction(db,async tx=>{
  await lockCurrentJobClaim(tx,job);
  if(await retrievalArtifactWithheldWith(authority,tx,identity,artifact,null))throw new RetrievalArtifactWithheld();
  return write(tx);
 });
}
