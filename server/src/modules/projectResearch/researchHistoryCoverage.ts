import { objectValue, optionalString } from "../routeUtils/common.js";

export interface ResearchHistoryRange {
  from: string;
  to: string;
  operation_id: string;
  status: "pending" | "completed" | "partial";
}

export function readResearchHistoryCoverage(state: unknown): ResearchHistoryRange[] {
  const ranges = objectValue(state).coverage_ranges;
  if (!Array.isArray(ranges)) return [];

  return ranges.flatMap((item) => {
    const row = objectValue(item);
    const from = optionalString(row.from);
    const to = optionalString(row.to);
    const operationId = optionalString(row.operation_id);
    const status = optionalString(row.status);
    if (!from || !to || !operationId || (status !== "pending" && status !== "completed" && status !== "partial")) return [];
    return [{ from, to, operation_id: operationId, status }];
  });
}
