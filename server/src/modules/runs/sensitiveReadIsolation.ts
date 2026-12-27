import { BROWSER_PAGE_READ } from "@rainver/protocol";
import { projectBoundConsentIds } from "../plugins/coreDataToolDescriptors.js";

/** The inherited reads that make a Run `sensitive_conversation`: except core reads scoped to the chosen conversation/runtime. */
export function isolatingSensitiveReads<T extends { pluginId: string }>(reads: readonly T[]): T[] {
  const projectBound = new Set(projectBoundConsentIds());
  return reads.filter((read) => read.pluginId !== BROWSER_PAGE_READ && !projectBound.has(read.pluginId));
}
