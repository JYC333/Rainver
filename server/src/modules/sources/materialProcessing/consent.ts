import {createHash} from 'node:crypto';
import {HttpError,withQueryableTransaction,type Queryable,type SpaceUserIdentity} from '../../routeUtils/common.js';
import {insertProposalRow} from '../../proposals/reviewPackets.js';
import {requireProcessingItem} from './itemAuthority.js';
import {SourceObjectRefusal} from '../sourceObjectErrors.js';
import {agentReadingPolicy} from './policy.js';
import type {SourceConnectionRow} from '../sourceRepositoryRows.js';
export function materialSourcePolicyHash(source:SourceConnectionRow){return createHash('sha256').update(JSON.stringify([source.id,source.owner_user_id,source.capture_policy,source.policy_json,source.consent_json,source.status])).digest('hex');}
export async function requireMaterialStorageSource(db:Queryable,identity:SpaceUserIdentity,itemId:string,expectedSourceId:string){
 const {item,source}=await requireProcessingItem(db,identity,itemId);
 if(item.connection_id!==expectedSourceId)throw new SourceObjectRefusal(409,'The material’s Source changed. Prepare it again to review the current Source.',{code:'source_material_source_changed'});
 if(!source||source.owner_user_id!==identity.userId)throw new HttpError(403,'Only the Source owner can allow saved text');
 return source;
}

/** One Source-wide owner decision, through the canonical proposal applier. */
export async function proposeMaterialStorage(db:Queryable,identity:SpaceUserIdentity,itemId:string,expectedSourceId:string){
 return withQueryableTransaction(db, async tx => {
  // Share the item and Source locks with retrieval readers that take them in either order.
  const binding=(await tx.query<{connection_id:string|null}>('SELECT connection_id FROM source_items WHERE id=$1 AND space_id=$2 FOR SHARE',[itemId,identity.spaceId])).rows[0];
  if(binding?.connection_id===expectedSourceId){
   await tx.query('SELECT id FROM source_connections WHERE id=$1 AND space_id=$2 FOR SHARE',[expectedSourceId,identity.spaceId]);
  }
  const source=await requireMaterialStorageSource(tx,identity,itemId,expectedSourceId);
  if(agentReadingPolicy(source).content)return {source_id:source.id,allowed:true as const};
  // Only proposal requests need exclusive serialization with each other.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
   `source-material-storage:${identity.spaceId}:${source.id}`,
  ]);
  const expected=materialSourcePolicyHash(source);
  const pending=(await tx.query("SELECT id FROM proposals WHERE space_id=$1 AND proposal_type='source_material_retention' AND status='pending' AND created_by_user_id=$2 AND payload_json->>'source_connection_id'=$3 AND payload_json->>'expected_policy_sha256'=$4",[identity.spaceId,identity.userId,source.id,expected])).rows[0];
  if(pending)return {source_id:source.id,proposal_id:pending.id,source_name:source.name};
  const proposal=await insertProposalRow(tx,{spaceId:identity.spaceId,proposalType:'source_material_retention',title:`Allow reading content for ${source.name}`,summary:'Allow extracted text and Agent-prepared reading for this Source. No original-page archive, sharing, model-egress or credential permission is added.',payload:{proposal_type:'source_material_retention',source_connection_id:source.id,expected_policy_sha256:expected},rationale:'The Source owner explicitly requested readable saved material.',createdByUserId:identity.userId,ownerUserId:identity.userId,visibility:'private',projectId:source.project_id,riskLevel:'medium'});
  return {source_id:source.id,proposal_id:proposal.id,source_name:source.name};
 });
}
