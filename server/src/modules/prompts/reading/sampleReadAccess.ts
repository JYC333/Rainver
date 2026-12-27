import {READING_METHOD_FIXTURE,PROMPT_REVISION_FIXTURE} from '@rainver/protocol';
import {HttpError,type Queryable,type SpaceUserIdentity} from '../../routeUtils/common.js';
import type { contentDecisionFromDb } from '../../access/contentAccessQuery.js';
import {projectReaderIds} from '../../projects/access.js';
import {agentReadingPolicy} from '../../sources/materialProcessing/policy.js';
import type { readingItemContext } from "../../sources/readingMethods/context.js";
import {sha256Json} from '../hash.js';
export type Context=Awaited<ReturnType<typeof readingItemContext>>;
export type Pages=Array<{url:string;text:string}>;
export interface Proof {kind:'synthetic'|'retained_source';artifact_id?:string;artifact_hash?:string}
export const unavailable=()=>new HttpError(403,'Use the controlled synthetic fixture, or exact excerpts and supporting URLs from this Source-permitted retained Reader document. Arbitrary pasted Source content cannot bypass retention or egress.');
export async function artifactHash(db:Queryable,spaceId:string,id:string){const row=(await db.query(`SELECT content,metadata_json,storage_path FROM artifacts WHERE id=$1 AND space_id=$2`,[id,spaceId])).rows[0];return row?sha256Json(row):null;}
export async function assertSampleAuthorityWith(decide: typeof contentDecisionFromDb, db:Queryable,identity:SpaceUserIdentity,ctx:Context,input:unknown,requireFresh=true){
 const value=input as {pages:Pages;authority_proof?:Proof};const proof=value.authority_proof;
 if(proof?.kind==='synthetic'&&(sha256Json(value.pages)===sha256Json(READING_METHOD_FIXTURE.pages)||sha256Json(value.pages)===sha256Json(PROMPT_REVISION_FIXTURE.pages)))return;
 if(proof?.kind!=='retained_source'||!proof.artifact_id||!proof.artifact_hash||(requireFresh&&await artifactHash(db,identity.spaceId,proof.artifact_id)!==proof.artifact_hash))throw unavailable();
 if(ctx.source&&!agentReadingPolicy(ctx.source).content)throw unavailable();
 for(const userId of ctx.projectId?await projectReaderIds(db,identity.spaceId,ctx.projectId):[identity.userId])if(await decide(db,{spaceId:identity.spaceId,userId},'artifact',proof.artifact_id,{includeOversight:false})!=='full')throw unavailable();
}

export async function sampleContentChanged(db:Queryable,spaceId:string,input:unknown){const p=(input as {authority_proof?:Proof})?.authority_proof;return p?.kind==='retained_source'&&await artifactHash(db,spaceId,p.artifact_id!)!==p.artifact_hash;}
