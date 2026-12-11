import type { RunModelInputs } from "../runs/runModelProjection.js";

const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** The batch fields of a Source post-processing output's metadata and the pointer type each names. */
const BATCH_FIELDS = [["input_item_ids", "source_item"], ["input_evidence_ids", "extracted_evidence"]] as const;

/**
 * The batch record a Source post-processing output's metadata carries (`input_item_ids`, `input_evidence_ids`), as
 * the model's copy gives it: only the ids its writing Run (`writer`) was given directly — the prompt batch that writer
 * froze in the Run's contract (`inputs.batches`, `source_post_processing_inputs_json`) — and the release attributed
 * beside the row (`inputs.pointers`). The rest of the closure (an upstream Run's own inputs, which reach this row only
 * as a dependency and are audited as one) is not the batch. A writer before the prompt batch was recorded there wrote
 * the whole batch the candidate prefilter took from, including items and evidence never sent to the model, possibly
 * private to another reader; those ids stay on the card. Without a closure, or a writer whose prompt batch is not
 * frozen, both lists are empty. Metadata without them is returned as it is; the browser keeps the record unchanged.
 */
export function attributedBatchMetadata(metadata: unknown, inputs: RunModelInputs | null, writer: string | null): unknown {
  const value = record(metadata);
  if (!value || !BATCH_FIELDS.some(([field]) => field in value)) return metadata;
  const out: Record<string, unknown> = { ...value };
  const batch = writer ? inputs?.batches?.[writer] : undefined;
  for (const [field, type] of BATCH_FIELDS) {
    if (!(field in value)) continue;
    const attributed = new Set((inputs?.pointers ?? []).filter(pointer => pointer.resource_type === type).map(pointer => pointer.id));
    const frozen = new Set((batch ? type === "source_item" ? batch.items : batch.evidence : []).filter(id => attributed.has(id)));
    out[field] = Array.isArray(value[field]) ? (value[field] as unknown[]).filter(id => typeof id === "string" && frozen.has(id)) : [];
  }
  return out;
}

/** The one post-processing Run whose prompt batch a closure of a single writing Run froze (`runOutputModelInputs([writer])`). */
export function soleBatchWriter(inputs: RunModelInputs | null): string | null {
  const writers = Object.keys(inputs?.batches ?? {});
  return writers.length === 1 ? writers[0]! : null;
}
