import type { ResearchCall } from "@rainver/protocol";
import { sourceItemFullContentReadClause } from "../sources/sourceItemAccess.js";
import { contentRowDecision } from "../access/contentRowAccess.js";
import { HttpError, objectValue, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";

/** Only content dependencies may degrade an otherwise authorized call to metadata. */
export class ResearchCallContentUnavailable extends HttpError {
 constructor(){super(404,"Research call not found");}
}
/** Source-only half after canonical metadata/reference validation; not a complete read gate. */
export async function assertResearchCallSourceDependencies(db:Queryable,identity:SpaceUserIdentity,call:ResearchCall,progress?:unknown):Promise<void>{
 const metadata=objectValue(progress);
 const channels=[...new Set([...(Array.isArray(call.scope.source_channel_ids)?call.scope.source_channel_ids:[]),...(Array.isArray(metadata.channel_ids)?metadata.channel_ids:[])])];
 const items=Array.isArray(metadata.source_item_ids)?metadata.source_item_ids:[];
 if(items.length){const source=await db.query<{n:number}>(`SELECT count(*)::integer AS n FROM source_items si WHERE si.space_id=$1 AND si.id=ANY($2::varchar[]) AND ${sourceItemFullContentReadClause("si","$3")}`,[identity.spaceId,items,identity.userId]);if(source.rows[0]?.n!==new Set(items).size)throw new ResearchCallContentUnavailable();}
 if(channels.length){
  const connections=await db.query<{id:string;source_connection_id:string}>(`SELECT id,source_connection_id FROM source_channels WHERE space_id=$1 AND id=ANY($2::varchar[])`,[identity.spaceId,channels]);
  if(connections.rows.length!==new Set(channels).size)throw new ResearchCallContentUnavailable();
  for(const id of new Set(connections.rows.map(r=>r.source_connection_id)))if(await contentRowDecision(db,identity,"source_connection",id,{includeOversight:false})!=="full")throw new ResearchCallContentUnavailable();
 }
}
