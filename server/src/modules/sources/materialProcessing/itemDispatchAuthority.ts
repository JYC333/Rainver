import { materialItemContext, requireProcessingItem, materialAuthority } from "./itemAuthority.js";
import { lockReadingMutations } from "../readingMutationAccess.js";
import { deepReadOf, assertDeepReadingAccess } from "../deepReading/contract.js";
import { readingRunContext } from "../readingMethods/followingContext.js";
import { readingMethodOf, assertFrozenReadingMethod } from "../../prompts/index.js";
import { assertReadingAudience, assertReadingRunEgress } from "../readingMethods/context.js";
import { isDeepStrictEqual } from "node:util";
import type { RuntimeSessionConfigSelection } from "@rainver/protocol";
import type { SourceMaterialSubmission } from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import type { RunRecord } from "../../runs/repository.js";
import { HttpError, type Queryable } from "../../routeUtils/common.js";
import { PgConversationBackendRepository } from "../../sessions/conversationBackendRepository.js";
import { resolveSessionConfig } from "../../sessions/sessionConfig.js";
import { nativeProfileFingerprint } from "../goals/nativeRoute.js";
import { assertSourcePromptEgressAllowed } from "../sourcePromptEgress.js";
import { agentReadingPolicy } from "./policy.js";

export interface MaterialOperation {id:string;space_id:string;status:string;metadata_json:{run_id:string;user_id:string;authority_sha256:string;profile_sha256:string;expected_hash:string|null;deadline_exceeded?:boolean;session_config?:RuntimeSessionConfigSelection[];material_submission?:SourceMaterialSubmission;submission_attempts?:number};error_code:string|null;error_message:string|null;}

/** Submission, investigation and terminal result release share the same Reading
 * lineage lock as start. Historical report dependencies are discovered first. */
export async function lockMaterialReadingMutation(db:Queryable,run:RunRecord){
 const deep=deepReadOf(run),context=materialItemContext(run);if(!deep||!context)return;
 const read=async(lock=false)=>(await db.query<{metadata_json:{investigation?:{refs?:Array<{item_id:string;artifact_id:string}>}}}>(`SELECT metadata_json FROM extraction_jobs WHERE space_id=$1 AND id=$2 AND metadata_json->>'run_id'=$3${lock?' FOR UPDATE':''}`,[run.space_id,context.id,run.id])).rows[0]?.metadata_json.investigation?.refs??[];
 const before=await read();
 await lockReadingMutations(db,{spaceId:run.space_id,userId:run.instructed_by_user_id!},[context.item_id,...before.map(r=>r.item_id)],[deep.project_id],before.map(r=>({object_type:'artifact',object_id:r.artifact_id})),[],[context.item_id]);
 if(!isDeepStrictEqual(before,await read(true)))throw new HttpError(409,'Reading investigation dependencies changed');
}

export async function assertItemProcessingDispatch(db:Queryable,config:ServerConfig,run:RunRecord){
 const context=materialItemContext(run);if(!context)return;
 const operation=(await db.query<MaterialOperation>("SELECT * FROM extraction_jobs WHERE id=$1 AND space_id=$2 AND source_item_id=$3 AND status IN ('pending','running') AND metadata_json->>'run_id'=$4",[context.id,run.space_id,context.item_id,run.id])).rows[0];
 if(!operation||!run.agent_id||operation.metadata_json.user_id!==run.instructed_by_user_id)throw new HttpError(403,'source_material_context_refused');
 const identity={spaceId:run.space_id,userId:run.instructed_by_user_id!};const {item,source}=await requireProcessingItem(db,identity,context.item_id,!deepReadOf(run));
 const profile=(await db.query("SELECT 1 FROM agents a JOIN agent_runtime_profiles p ON p.agent_id=a.id AND p.space_id=a.space_id WHERE a.id=$1 AND a.space_id=$2 AND a.owner_user_id=$3 AND a.status='active' AND p.id=$4 AND p.enabled=true",[run.agent_id,run.space_id,identity.userId,run.requested_runtime_profile_id])).rows[0];
 if(!profile||(!deepReadOf(run)&&run.project_id!==item.project_id)||operation.metadata_json.profile_sha256!==await nativeProfileFingerprint(db,run.requested_runtime_profile_id!)||operation.metadata_json.authority_sha256!==materialAuthority(deepReadOf(run)?{...item,content_hash:null}:item,source))throw new HttpError(403,'source_material_authority_changed');
 const option=(await new PgConversationBackendRepository(db).listOptions(run.space_id,identity.userId,run.agent_id)).find(p=>p.runtime_profile_id===run.requested_runtime_profile_id);if(!option||option.usable===false)throw new HttpError(409,'source_goal_execution_setup_required');
 const reconciled=await resolveSessionConfig(operation.metadata_json.session_config??[],async()=>[],option.session_config_options??[]);if(!isDeepStrictEqual(reconciled.selections,operation.metadata_json.session_config??[]))throw new HttpError(403,'source_material_execution_changed');
 if(!isDeepStrictEqual((run.model_override_json as {acp_session_config?:unknown}|null)?.acp_session_config??[],operation.metadata_json.session_config??[]))throw new HttpError(403,'source_material_execution_changed');
 if(source){if(!agentReadingPolicy(source).content)throw new HttpError(403,'source_material_storage_consent_required');await assertSourcePromptEgressAllowed(db,source,run.agent_id,run.requested_runtime_profile_id!);}
 if(deepReadOf(run)){await assertDeepReadingAccess(db,run);return {operation,item,source};}
 const method=readingMethodOf(run);if(method){const project=await readingRunContext(db,identity,run,method.project_id,item.visibility==='private'&&item.owner_user_id===identity.userId);await assertReadingAudience(db,identity,null,item.id,source?.id??null);await assertFrozenReadingMethod(db,method,project);await assertReadingRunEgress(db,run,source?.id??null);}
 return {operation,item,source};
}
