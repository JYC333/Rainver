import type { Queryable } from "../routeUtils/common.js";
import { postProcessingArtifactWriters } from "../runs/postProcessingWriters.js";
import { runOutputModelInputs } from "../runs/runModelClosure.js";
import type { RunModelInputs } from "../runs/runModelProjection.js";
import { ownGated, ownGatedSummary, type DeliveredSourceGate, type PersonReadInput, type ReadPointer } from "../systemActions/personReadEntry.js";
import { researchArtifactInputPins } from "../projectResearch/researchModelPins.js";
import { attributedBatchMetadata, soleBatchWriter } from "../sources/postProcessingModelMetadata.js";

/**
 * Where the model channel keeps, on a browser row carrying an Artifact a Source post-processing Run wrote (its digest
 * or a per-item summary), the closure of that Run (`runOutputModelInputs`): `{ pointers, gates }`, or null when it
 * cannot be shown. Only the model path writes it; the model's copy never delivers it, and the browser body never has it.
 */
export const ARTIFACT_MODEL_INPUTS = "model_inputs";
/**
 * Where the model channel keeps, on a browser row carrying a Research output, what that output rests on
 * (`researchArtifactInputPins`), or null when it cannot be named. A symbol: never serialized into the model's copy.
 */
const RESEARCH_PINS: unique symbol = Symbol("model_research_pins");

const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

function modelInputs(row: Record<string, unknown>): RunModelInputs | null {
  const inputs = record(row[ARTIFACT_MODEL_INPUTS]);
  return inputs && Array.isArray(inputs.pointers) && Array.isArray(inputs.gates) ? inputs as unknown as RunModelInputs : null;
}

/** The rows of a read's body: a page's `items`, a list, or the one object. */
function bodyRows(body: unknown): Array<Record<string, unknown>> {
  const page = record(body);
  const rows = Array.isArray(body) ? body : page && Array.isArray(page.items) ? page.items : [body];
  return rows.map(record).filter((row): row is Record<string, unknown> => !!row);
}

/**
 * The model channel of a read whose rows carry an Artifact (`artifacts.get`/`list`, `runs.artifacts`, `tasks.artifacts`).
 * An Artifact a Source post-processing Run wrote is that Run's output: its text, title and metadata restate what the
 * Run's instruction was rendered from — the batch's items and evidence, the extracted text it read, the retrieval
 * context — which the Artifact's own lineage does not all carry (the extracted text's Artifact, the reader's own read
 * of each). So the row carries the writing Run read in full with its whole closure, the same one its text, its
 * evidence and a Proposal citing it carry (`runOutputModelInputs`); the release refuses an Artifact whose lineage
 * carries such a Run without it (`personalSourceRelease`), so a row whose closure cannot be shown stays on the card.
 * Any other Artifact is unchanged. `artifactOf` reads the Artifact's id from a browser row.
 */
export function artifactModel(artifactOf: (row: Record<string, unknown>) => unknown, base: (row: unknown, input: PersonReadInput) => Array<ReadPointer | null>) {
  return {
    /**
     * The model path's step before the rows are judged: each post-processing Artifact's writing Run with its closure,
     * and what each Research output rests on (`researchArtifactInputPins`).
     */
    modelBody: async (db: Queryable, identity: { spaceId: string; userId: string }, body: unknown): Promise<unknown> => {
      const rows = bodyRows(body).map(row => ({ row, id: artifactOf(row) }))
        .filter((entry): entry is { row: Record<string, unknown>; id: string } => typeof entry.id === "string" && !!entry.id);
      const research = await researchArtifactInputPins(db, identity, rows.map(entry => entry.id));
      for (const { row, id } of rows) if (research.has(id)) (row as Record<PropertyKey, unknown>)[RESEARCH_PINS] = research.get(id);
      const writers = await postProcessingArtifactWriters(db, identity.spaceId, rows.map(entry => entry.id));
      const closures = new Map<string, RunModelInputs | null>();
      // One after another: the read may run on one transaction's connection.
      for (const { row, id } of rows) {
        const writer = writers.get(id);
        if (!writer) continue;
        if (!closures.has(writer)) closures.set(writer, await runOutputModelInputs(db, identity, [writer]));
        row[ARTIFACT_MODEL_INPUTS] = closures.get(writer) ?? null;
      }
      return body;
    },
    /**
     * A Research output is given only through its own detail gate as the person alone (`ownGated`: `artifactReadLevel`
     * without oversight — its ACL and level, and the unsupervised Research gate over its call's Thread, requesting Run
     * and inputs), in full when the row carries its body and at summary level otherwise, pinned to its generation —
     * which names that of everything its gate reads (`researchInputGenerations`) — with what it rests on named beside
     * it (`researchArtifactInputPins`). Any other Artifact keeps its pointer.
     */
    pointers: (row: unknown, input: PersonReadInput): Array<ReadPointer | null> => {
      const value = record(row);
      const research = value && RESEARCH_PINS in value ? (value as Record<PropertyKey, unknown>)[RESEARCH_PINS] as ReadPointer[] | null : undefined;
      if (research === null) return [null];
      const id = value ? artifactOf(value) : null;
      const nested = value && record(value.artifact);
      const body = typeof value?.content === "string" || typeof nested?.content === "string";
      const own = base(row, input).map(pointer => research && pointer?.resource_type === "artifact" && pointer.id === id
        ? (body ? ownGated : ownGatedSummary)({ resource_type: pointer.resource_type, id: pointer.id }) : pointer);
      return [...own, ...research ?? [], ...(value && modelInputs(value)?.pointers) || []];
    },
    sourceGates: (row: unknown): DeliveredSourceGate[] => {
      const value = record(row);
      return value ? modelInputs(value)?.gates ?? [] : [];
    },
    /**
     * The model's copy: the browser row without the closure, and the Artifact's batch record naming only what its
     * writing Run was actually given and the release attributed (`attributedBatchMetadata`).
     */
    modelRow: (row: unknown): unknown => {
      const value = record(row);
      if (!value || !(ARTIFACT_MODEL_INPUTS in value)) return row;
      const { [ARTIFACT_MODEL_INPUTS]: _inputs, ...rest } = value;
      const inputs = modelInputs(value);
      const nested = record(rest.artifact);
      // The closure is its writing Run's alone (`runOutputModelInputs([writer])`): that Run's frozen prompt batch.
      const writer = soleBatchWriter(inputs);
      if (nested) return { ...rest, artifact: { ...nested, metadata_json: attributedBatchMetadata(nested.metadata_json, inputs, writer) } };
      return "metadata_json" in rest ? { ...rest, metadata_json: attributedBatchMetadata(rest.metadata_json, inputs, writer) } : rest;
    },
  };
}
