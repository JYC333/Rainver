/**
 * The inputs of one research call whose own Source lineage its output answers with (`input_refs`): each input Note or
 * Inquiry Thread (a Space object, by its provenance lineage) and Artifact (by its whole lineage — a Research output's
 * own inputs included, so an Artifact → Note chain reaches that Note's Sources), and each input Task, whose Sources are
 * its provenance's. The one parser of what a research call carries from its inputs: the dedicated Research result egress
 * (`assertResearchResultRunEgress`) and every reader of an Artifact's Source lineage (`objectSourceLineage`, the
 * personal Assistant's release among them) judge the same refs. `null` when `input_refs` is present but malformed: the
 * call's output cannot be attributed.
 */
export function researchInputLineageRefs(call: unknown): { lineage: Array<{ resource_type: string; id: string }>; tasks: string[] } | null {
  const record = call && typeof call === "object" && !Array.isArray(call) ? call as Record<string, unknown> : {};
  const refs = record.input_refs;
  if (refs === undefined || refs === null) return { lineage: [], tasks: [] };
  if (!Array.isArray(refs)) return null;
  const lineage: Array<{ resource_type: string; id: string }> = [], tasks: string[] = [];
  for (const raw of refs) {
    const ref = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
    if (!ref || typeof ref.type !== "string" || typeof ref.id !== "string" || !ref.id) return null;
    if (ref.type === "note" || ref.type === "inquiry_thread") lineage.push({ resource_type: "space_object", id: ref.id });
    else if (ref.type === "artifact") lineage.push({ resource_type: "artifact", id: ref.id });
    else if (ref.type === "task") tasks.push(ref.id);
    else return null;
  }
  return { lineage, tasks };
}
