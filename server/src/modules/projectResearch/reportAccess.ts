import { assertResearchArtifactReadableWith } from "./researchArtifactRead.js";
import { assertProblemReferences } from "../inquiry/problemReferences.js";
import { assertThreadReadable } from "../inquiry/threadAccess.js";
import { assertProjectReadable } from "../projects/access.js";
import { runInheritedReadSql } from "../access/contentAccessSql.js";
import {ResearchCallSchema,type ResearchCall} from '@rainver/protocol';
import {researchReportSourcesHeld} from './researchReportSources.js';
import {assertResearchCallSourceDependencies,ResearchCallContentUnavailable} from './researchCallSourceAccess.js';
import {HttpError,type Queryable,type SpaceUserIdentity} from '../routeUtils/common.js';

export type { ResearchArtifactOrigin } from "./researchArtifactRead.js";
export const assertResearchArtifactReadable = assertResearchArtifactReadableWith.bind(null, researchReportSourcesHeld);

export async function assertResearchCallReadable(db:Queryable,identity:SpaceUserIdentity,projectId:string,raw:unknown,progress?:unknown,mode?:"stop"):Promise<ResearchCall|null>{
 if(raw==null)return null;
 const parsed=ResearchCallSchema.safeParse(raw);
 if(!parsed.success)throw new HttpError(409,"Research call binding requires reconciliation");
 await assertProjectReadable(db,identity.spaceId,projectId,identity.userId);
 await assertThreadReadable(db,identity,projectId,parsed.data.thread_id,"read_content");
 const run=await db.query<{allowed:boolean}>(`SELECT ${runInheritedReadSql("$1::varchar","$2::varchar","$3::varchar")} AS allowed`,[parsed.data.requested_by_run_id,identity.spaceId,identity.userId]);
 if(!run.rows[0]?.allowed)throw new HttpError(404,"Research call not found");
 if(mode==="stop")return parsed.data; // Stopping executes no Source content and must survive its withdrawal.
 await assertResearchCallContentDependencies(db,identity,projectId,parsed.data,progress);
 const artifacts=parsed.data.input_refs.filter(ref=>ref.type==='artifact').map(ref=>ref.id);
 if(artifacts.length){try{await assertResearchArtifactReadable(db,identity,artifacts);}catch(error){if(error instanceof HttpError&&error.statusCode===404)throw new ResearchCallContentUnavailable();throw error;}}

 return parsed.data;
}

/** Content-only half: callers must first validate call identity and Project/Thread/Run metadata.
 * The artifact walker uses the canonical SQL metadata gate in its origin query,
 * then these same checks with references batched under their owning Project. */
export async function assertResearchCallContentDependencies(db:Queryable,identity:SpaceUserIdentity,projectId:string,call:ResearchCall,progress?:unknown):Promise<void>{
 try{await assertProblemReferences(db,identity,projectId,call.input_refs);}
 catch(error){if(error instanceof HttpError && error.statusCode===404)throw new ResearchCallContentUnavailable();throw error;}
 await assertResearchCallSourceDependencies(db,identity,call,progress);
}

/** Shared report/Reader content gate; old unbound reports keep their existing domain gates. */
export async function assertResearchReportCallReadable(db:Queryable,identity:SpaceUserIdentity,project:string,operation:string):Promise<void>{
 const op=(await db.query<{research_call_json:unknown;progress_json:unknown}>(`SELECT research_call_json,progress_json FROM project_operations WHERE id=$1 AND space_id=$2 AND project_id=$3`,[operation,identity.spaceId,project])).rows[0];
 if(!op)throw new HttpError(404,'Research report not found or not accessible');
 await assertResearchCallReadable(db,identity,project,op.research_call_json,op.progress_json);
}
