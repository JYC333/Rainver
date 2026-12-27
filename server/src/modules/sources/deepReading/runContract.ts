import type { RunRecord } from "../../runs/runRepositoryTypes.js";
import type { OriginalVersion } from "../retainedOriginals.js";
import type { ReadingFollowingRef } from "../readingMethods/followingContext.js";

export interface DeepReadInput {project_id:string;following?:ReadingFollowingRef|null;rerun?:boolean;rerun_of?:string;retry_of?:string}
export interface DeepReadContract {project_id:string;original:OriginalVersion|null;authority:string;input_key:string;generation:number;following:ReadingFollowingRef|null}
export function deepReadOf(run:Pick<RunRecord,'contract_snapshot_json'>):DeepReadContract|null{return (run.contract_snapshot_json as {workflow_input_json?:{deep_read?:DeepReadContract}})?.workflow_input_json?.deep_read??null;}
