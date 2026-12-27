import { EvolutionAssetRefusal } from "../../evolution/assetRefusal.js";
import { READING_METHOD_FIXTURE, PROMPT_REVISION_FIXTURE } from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import type { Queryable, SpaceUserIdentity } from "../../routeUtils/common.js";
import { agentReadingPolicy } from "../../sources/materialProcessing/policy.js";
import { sha256Json } from "../hash.js";
import { artifactHash, assertSampleAuthority, unavailable, type Context, type Pages, type Proof } from "./sampleAuthority.js";

/** No raw user paste becomes a new ungoverned export path. Real samples derive from the actual retained Source version. */
export async function prepareSampleAuthority(db:Queryable,config:ServerConfig,identity:SpaceUserIdentity,ctx:Context,pages:Pages):Promise<Proof>{
 if((sha256Json(pages)===sha256Json(READING_METHOD_FIXTURE.pages)||sha256Json(pages)===sha256Json(PROMPT_REVISION_FIXTURE.pages)))return {kind:'synthetic'};
 if(ctx.source&&!agentReadingPolicy(ctx.source).content)throw unavailable();
 let shown=await new (await import('../../reader/index.js')).PgReaderRepository(db,config).shownSourceItemVersion(identity,ctx.item.id);
 if(!shown)throw unavailable();
 await db.query(`SELECT id FROM artifacts WHERE id=$1 AND space_id=$2 FOR SHARE`,[shown.artifactId,identity.spaceId]);
 const verified=await new (await import('../../reader/index.js')).PgReaderRepository(db,config).shownSourceItemVersion(identity,ctx.item.id);if(!verified||verified.artifactId!==shown.artifactId)throw new EvolutionAssetRefusal(409,'Reader version changed while preparing the sample');shown=verified;
 const canonical=(value:string)=>{try{return new URL(value).href}catch{return null}};
 const urls=new Set([ctx.item.source_uri,...(Array.isArray(shown.content.metadata.reading_sources)?shown.content.metadata.reading_sources.filter((s):s is string=>typeof s==='string'):[])].filter((s):s is string=>typeof s==='string').map(canonical));
 if(pages.some(p=>!urls.has(canonical(p.url))||!shown.content.text.includes(p.text)))throw unavailable();
 const proof:Proof={kind:'retained_source',artifact_id:shown.artifactId,artifact_hash:(await artifactHash(db,identity.spaceId,shown.artifactId))!};
 await assertSampleAuthority(db,identity,ctx,{pages,authority_proof:proof});return proof;
}
