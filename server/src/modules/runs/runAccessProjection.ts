import type { ContentAccessLevel } from "../access/contentAccessTypes.js";
import { recordValue } from "./runRepositoryHelpers.js";

/** Only the new reading-owned contracts need the extra private-input read gate. */
export function isReadingMethodRun(run:{contract_snapshot_json?:unknown}):boolean{const input=(run.contract_snapshot_json as {workflow_input_json?:{reading_method?:unknown;reading_method_trial?:unknown;reading_method_generation?:unknown}}|null)?.workflow_input_json;return !!(input?.reading_method||input?.reading_method_trial||input?.reading_method_generation);}

/**
 * A monitoring comparison batch Run, focused (`project_research.stage_key`
 * `monitor_compare`) or standing (`project_research_standing`). Its prompt
 * carries the frozen baseline Note and the screened material, and its output is
 * an internal staged result: the comparison's own publication path (the focused
 * final merge, or the standing batch settlement) rechecks the frozen baseline
 * and each Source item's policy before anything reaches a reader.
 */
export function isMonitoringComparisonRun(run: { contract_snapshot_json?: unknown }): boolean {
  const workflow = recordValue(recordValue(run.contract_snapshot_json).workflow_input_json);
  if (Object.hasOwn(workflow, "project_research_standing")) return true;
  return recordValue(workflow.project_research).stage_key === "monitor_compare";
}

/**
 * A generic Run read (detail, I/O, list, trace, turn stream, attempts,
 * finalization) keeps a comparison batch Run's status, timing and usage but
 * never its body, for every viewer and at every status: only the comparison's
 * publication releases what it produced. Internal readers query `runs` directly.
 */
export function domainRunAccessLevel(run: { contract_snapshot_json?: unknown }, level: ContentAccessLevel): ContentAccessLevel {
  return isMonitoringComparisonRun(run) ? "summary" : level;
}

/**
 * The ModelProviders a Run's domain gate judges its egress by (`domainRunReadable`: a reading method, generation, trial
 * or deep read Run's `assertReadingRunEgress`): the Provider the Run is bound to and the API Provider its generation or
 * trial froze. None for a Run without a domain gate. A caller that commits on that judgement holds them first
 * (`holdProviderRoutes`).
 */
export function domainRunProviders(run: { contract_snapshot_json?: unknown; capability_id?: string | null; model_provider_id?: string | null }): string[] {
  if (!isReadingMethodRun(run)) return [];
  const input = recordValue(recordValue(run.contract_snapshot_json).workflow_input_json);
  const frozen = [recordValue(input.reading_method_generation).provider, recordValue(input.reading_method_trial).provider]
    .map(provider => recordValue(provider).id);
  return [run.model_provider_id, ...frozen].filter((id): id is string => typeof id === "string" && !!id);
}
