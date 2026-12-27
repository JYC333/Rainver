export { materialItemContext } from "../../runs/sourceRunContract.js";
import {createHash} from 'node:crypto';
import {SourceObjectRefusal} from '../sourceObjectErrors.js';
import {HttpError,type Queryable,type SpaceUserIdentity} from '../../routeUtils/common.js';
import {sourceItemFullContentReadClause} from '../sourceItemAccess.js';
import {sourceItemContentReadableInFull} from '../../access/contentRowAccess.js';
import {canWriteProject} from '../../projects/access.js';
import {assertSourceConnectionReadable} from '../sourceConnectionAccess.js';
import {assertSafeGoalMessage} from '../goals/messageSafety.js';
import type {SourceConnectionRow,SourceItemRow} from '../sourceRepositoryRows.js';


export async function requireProcessingItem(db:Queryable,identity:SpaceUserIdentity,itemId:string,write=true){
 if(!await sourceItemContentReadableInFull(db,identity,itemId,false))throw new HttpError(404,'Material not found');
 const item=(await db.query<SourceItemRow>(`SELECT * FROM source_items WHERE id=$1 AND space_id=$2 AND deleted_at IS NULL AND ${sourceItemFullContentReadClause('source_items','$3')}`,[itemId,identity.spaceId,identity.userId])).rows[0];
 if(!item||write&&(item.project_id?!await canWriteProject(db,identity.spaceId,item.project_id,identity.userId):item.owner_user_id!==identity.userId))throw new HttpError(403,'Material writer required');
 if(!item.source_uri||!/^https?:\/\//.test(item.source_uri))throw new SourceObjectRefusal(422,'Material has no readable HTTP(S) link');
 const url=new URL(item.source_uri);if(url.username||url.password||/[\r\n]/.test(item.source_uri))throw new SourceObjectRefusal(422,'Material link cannot include credentials');assertSafeGoalMessage(JSON.stringify({url:item.source_uri,title:item.title}));
 let source:SourceConnectionRow|null=null;
 if(item.connection_id){await assertSourceConnectionReadable(db,identity,item.connection_id);source=(await db.query<SourceConnectionRow>("SELECT * FROM source_connections WHERE id=$1 AND space_id=$2 AND deleted_at IS NULL AND status<>'archived'",[item.connection_id,identity.spaceId])).rows[0]??null;if(!source)throw new HttpError(403,'Source unavailable');}
 return {item,source};
}
export function materialAuthority(item:SourceItemRow,source:SourceConnectionRow|null){return createHash('sha256').update(JSON.stringify([item.id,item.source_uri,item.content_hash,item.connection_id,item.project_id,item.owner_user_id,item.visibility,item.access_level,source?.id,source?.owner_user_id,source?.project_id,source?.visibility,source?.access_level,source?.capture_policy,source?.policy_json,source?.consent_json,source?.status])).digest('hex');}
