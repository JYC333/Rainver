import type { RuntimeSessionConfigSelection } from "@rainver/protocol";
import type { RunRecord } from "../../runs/runRepositoryTypes.js";
import type { RevisionProvider } from "./revisionProvider.js";

export const PAIR_EVALUATOR='reading_method_pair.v1';
export interface PairRow extends Record<string,unknown> {id:string;status:string;candidate_version_id:string;baseline_version_id:string;metrics_json:{judgment?:string;reason?:string};eval_suite_ref_json:PairRef;}
export interface PairRef {target_key?:string;provider?:RevisionProvider;kind:typeof PAIR_EVALUATOR;item_id:string;project_id:string|null;authority:string;context_hash:string;case_id:string;case_hash:string;case_name:string;baseline_run_id:string;candidate_run_id:string;baseline_hash:string;candidate_hash:string;request_key:string;profile_hash:string;execution_name?:string;session_config?:RuntimeSessionConfigSelection[];}
export function trialContext(run:Pick<RunRecord,'contract_snapshot_json'>){return (run.contract_snapshot_json as {workflow_input_json?:{reading_method_trial?:{evaluation_id:string;side:'baseline'|'candidate';prompt_hash?:string}}})?.workflow_input_json?.reading_method_trial;}
