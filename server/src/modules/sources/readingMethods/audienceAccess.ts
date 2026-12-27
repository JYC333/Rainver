import { HttpError, type Queryable, type SpaceUserIdentity } from "../../routeUtils/common.js";
import { projectReaderIds } from "../../projects/access.js";
import { sourceItemFullContentReadClause, sourceConnectionReaderConsentClause } from "../sourceItemAccess.js";
import { contentAccessLevelSql } from "../../access/contentAccessSql.js";
import { contentResourceDefinition } from "../../access/contentAccessRegistry.js";

/** Text going into project investigation is available to its complete current audience, never oversight. */
export async function assertReadingAudience(db:Queryable, identity:SpaceUserIdentity, projectId:string|null, itemId:string|null, connectionId:string|null) {
  const readers=projectId?await projectReaderIds(db,identity.spaceId,projectId):[identity.userId];
  if(!readers.length)throw new HttpError(403,'No reading audience');
  for(const user of readers){
    if(itemId && !(await db.query(`SELECT i.id FROM source_items i WHERE i.space_id=$1 AND i.id=$2 AND i.deleted_at IS NULL AND ${sourceItemFullContentReadClause('i','$3')}`,[identity.spaceId,itemId,user])).rows.length)throw new HttpError(403,'Material is not shared with the whole reading audience');
    if(connectionId && !(await db.query(`SELECT c.id FROM source_connections c WHERE c.space_id=$1 AND c.id=$2 AND c.deleted_at IS NULL AND c.status<>'archived' AND ${sourceConnectionReaderConsentClause('c','$3','now()', {includeOversight:false})} AND ${contentAccessLevelSql({definition:contentResourceDefinition('source_connection')!,alias:'c',userExpr:'$3',includeOversight:false})}='full'`,[identity.spaceId,connectionId,user])).rows.length)throw new HttpError(403,'Source is not shared with the whole reading audience');
  }
}
