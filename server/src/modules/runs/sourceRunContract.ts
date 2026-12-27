import type { RunRecord } from "./runRepositoryTypes.js";

export function materialItemContext(run: Pick<RunRecord, "contract_snapshot_json">) {
  return (run.contract_snapshot_json as { workflow_input_json?: { material_processing?: { id: string; item_id: string } } } | null)
    ?.workflow_input_json?.material_processing;
}

export function nativeCollectionContext(run: Pick<RunRecord, "contract_snapshot_json">) {
  const context = (run.contract_snapshot_json as { workflow_input_json?: {
    source_goal?: { purpose?: string; goal_id: string; collection_id: string; version_id: string; source_connection_id: string };
  } } | null)?.workflow_input_json?.source_goal;
  return context?.purpose === "collect" ? context : undefined;
}
