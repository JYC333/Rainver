import { assertResearchCallReadable } from './reportAccess.js';
import { assertThreadReadable } from "../inquiry/threadAccess.js";
import { HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
export { assertResearchCallReadable, assertResearchCallContentDependencies } from './reportAccess.js';
export { assertResearchCallSourceDependencies, ResearchCallContentUnavailable } from './researchCallSourceAccess.js';

export async function researchPositionHash(db:Queryable,spaceId:string,threadId:string):Promise<string>{
 const result=await db.query<{hash:string}>(`SELECT md5(COALESCE(to_jsonb(q),to_jsonb(h),'{}'::jsonb)::text) AS hash FROM inquiry_threads t LEFT JOIN inquiry_question_states q ON q.thread_id=t.object_id AND q.space_id=t.space_id LEFT JOIN inquiry_hypothesis_states h ON h.thread_id=t.object_id AND h.space_id=t.space_id WHERE t.object_id=$1 AND t.space_id=$2`,[threadId,spaceId]);
 if(!result.rows[0])throw new HttpError(404,"Inquiry Thread not found");return result.rows[0].hash;
}

export async function assertResearchOperationChange(db:Queryable,identity:SpaceUserIdentity,projectId:string,operationId:string):Promise<void>{
 const row=await db.query<{research_call_json:unknown;progress_json:unknown}>(`SELECT research_call_json,progress_json FROM project_operations WHERE id=$1 AND space_id=$2 AND project_id=$3 AND kind='research'`,[operationId,identity.spaceId,projectId]);
 if(!row.rows[0])throw new HttpError(404,"Research operation not found");
 const call=await assertResearchCallReadable(db,identity,projectId,row.rows[0].research_call_json,row.rows[0].progress_json);
 if(call)await assertThreadReadable(db,identity,projectId,call.thread_id,'change');
}
