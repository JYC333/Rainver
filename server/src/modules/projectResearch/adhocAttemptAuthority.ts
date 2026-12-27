import type { ServerConfig } from "../../config.js";
import type { Queryable } from "../routeUtils/common.js";
import { objectValue, withQueryableTransaction, HttpError } from "../routeUtils/common.js";
import { lockProjectAudience } from "../projects/access.js";
import { discoverNotebookChat, authorizeNotebookChat } from "./notebookChatAdmission.js";
import { assertWritableSpaceObject } from "../knowledge/knowledgeWriteAccess.js";
import { assertFrozenSourcesReadable, assertResearchProviderSourceEgress, assertResearchNoteSourceAudience, frozenResearchSourcePins } from "./providerSourceAccess.js";

/** Recheck only frozen, actually copied context before a provider attempt and before publication. */
export async function authorizeResearchAdhocAttempt(db:Queryable,config:ServerConfig,runId:string):Promise<void>{
 await withQueryableTransaction(db,async tx=>{
  const run=(await tx.query<{space_id:string;project_id:string|null;instructed_by_user_id:string|null;owner_user_id:string|null;contract_snapshot_json:unknown}>('SELECT space_id,project_id,instructed_by_user_id,owner_user_id,contract_snapshot_json FROM runs WHERE id=$1',[runId])).rows[0];
  const who=run?.instructed_by_user_id??run?.owner_user_id;if(!run?.project_id||!who)throw new HttpError(404,'Research ProviderTask not found');
  const identity={spaceId:run.space_id,userId:who},contract=objectValue(run.contract_snapshot_json),frozen=objectValue(objectValue(contract.workflow_input_json).research_adhoc),hints=objectValue(contract.route_hints_json),note=typeof frozen.note_id==='string'?frozen.note_id:null,provider=typeof hints.provider_id==='string'?hints.provider_id:null;
  if(!note||!provider)throw new HttpError(409,'Research ProviderTask context is incomplete');
  if(!(await tx.query("SELECT 1 FROM users person JOIN space_memberships member ON member.user_id=person.id WHERE person.id=$1 AND person.status='active' AND member.space_id=$2 AND member.status='active'",[who,run.space_id])).rows.length)throw new HttpError(404,'Research requester is no longer active');
  const sources=Array.isArray(frozen.source_item_ids)?frozen.source_item_ids.filter((id):id is string=>typeof id==='string'):[];
  // The selected items' connections and the target Note's lineage connections as the prompt
  // was frozen answer beside their live binding; a Run that froze either incompletely is refused.
  const pins=frozenResearchSourcePins(frozen,sources,{noteConnections:true});
  if(!pins)throw new HttpError(409,'Research material Sources were not frozen; ask again');
  const before=await discoverNotebookChat(tx,identity,run.project_id,sources,[note]);
  await authorizeNotebookChat(tx,identity,run.project_id,sources,before,undefined,[note],pins.pins);
  await assertFrozenSourcesReadable(tx,identity,pins.pins,'Research source material is no longer readable');
  await lockProjectAudience(tx,identity.spaceId,run.project_id);
  await assertWritableSpaceObject(tx,identity,note,'Note not found');
  await assertResearchProviderSourceEgress(tx,config,identity,{providerId:provider,modelName:typeof hints.model==='string'?hints.model:null},sources,[note],pins.pins);
  await assertResearchNoteSourceAudience(tx,identity,note,sources,[],pins.pins);
 });
}
