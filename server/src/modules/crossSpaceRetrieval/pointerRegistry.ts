import type { RetrievalObjectType } from "@rainver/protocol";
import type { RetrievalDomainAdapter } from "../retrieval/index.js";
import { RetrievalRegistry } from "../retrieval/registry.js";

export const PERSONAL_AGGREGATED_RESOURCE_TYPES = [
  "knowledge_item",
  "note",
  "source",
  "claim",
  "memory_entry",
  "project_public_summary",
  "source_item",
  "extracted_evidence",
  "inquiry_thread",
] as const satisfies readonly RetrievalObjectType[];

export function createPointerRegistry(adapters: readonly RetrievalDomainAdapter[]) {
  const registry = new RetrievalRegistry();
  for (const adapter of adapters) registry.register(adapter);
  const registeredTypes = registry.objectTypes().sort();
  const exceptionTypes = [...PERSONAL_AGGREGATED_RESOURCE_TYPES].sort();
  if (JSON.stringify(registeredTypes) !== JSON.stringify(exceptionTypes)) {
    throw new Error("personal aggregated retrieval registry must match its explicit exception list");
  }
  return registry;
}
