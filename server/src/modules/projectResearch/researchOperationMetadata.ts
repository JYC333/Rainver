import { ResearchOperationMetadataSchema } from "@rainver/protocol";
import { dateIso } from "../routeUtils/common.js";
import { researchCallReadableSql } from "../access/contentAccessSql.js";
import {researchSnapshotWorkflowReadableSql} from './snapshotAccess.js';
/**
 * Source-independent permission for call identity/status, never its body. `hasCall`: the caller's own condition already
 * says that `alias` records a research call, so the rule for operations without one is left out of the statement.
 */
export function researchMetadataReadableSql(alias:string,user:string,includeOversight?:boolean,{hasCall=false}:{hasCall?:boolean}={}):string{
 const throughCall=researchCallReadableSql(alias,user,includeOversight);
 return hasCall?throughCall:`((${alias}.research_call_json IS NULL AND ${researchSnapshotWorkflowReadableSql(alias,user,includeOversight)}) OR ${throughCall})`;
}
/** Deliberate allowlist: no spread of operation, call, payload or diagnostics. */
export function researchOperationMetadata(row:Record<string,unknown>){
 return ResearchOperationMetadataSchema.parse({id:String(row.id),space_id:row.space_id,project_id:row.project_id,kind:"research",title:"Research invocation",intent_text:null,status:row.status,version:row.version,created_at:dateIso(row.created_at),updated_at:dateIso(row.updated_at),created_by_user_id:null,initiating_run_id:null,plan_artifact_id:null,progress_json:{content_withheld:true},content_withheld:true,steps:[],links:[],stop_ref:{operation_id:String(row.id)}});
}
export const RESEARCH_METADATA_COLUMNS="id,space_id,project_id,status,version,created_at,updated_at";
