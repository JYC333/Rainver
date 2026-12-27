import type { ServerConfig } from "../../config.js";
import type { Queryable } from "../routeUtils/common.js";

export interface SourceScanCompletedInput {
  spaceId: string;
  sourceChannelId: string | null;
  scanJobId: string;
  scannedAt: string;
  scanWindowStart: string | null;
  scanWindowEnd: string | null;
  newItemCount: number;
}

type ScanCompletionObserver = (db: Queryable, input: SourceScanCompletedInput) => Promise<void>;

const bindings = new WeakMap<ServerConfig, ScanCompletionObserver>();

export function bindScanCompletionObserver(config: ServerConfig, observe: ScanCompletionObserver): void {
  if (!bindings.has(config)) bindings.set(config, observe);
}

export async function observeScanCompletion(config: ServerConfig, db: Queryable, input: SourceScanCompletedInput): Promise<void> {
  const observe = bindings.get(config);
  if (!observe) throw new Error("Source scan completion is not composed for this server configuration");
  await observe(db, input);
}
