import { releasableModelOutputRuns } from "../agents/modelOutputRelease.js";
import type { Queryable } from "../routeUtils/common.js";
import type { ObjectSourceLineage } from "./objectLineageRead.js";

/** Which lineages can reuse a producing Run's output. This also protects indexing and retrieval revalidation. */
export async function modelOutputLineagesReadable(
  db: Queryable, spaceId: string, lineages: readonly (ObjectSourceLineage | null)[],
): Promise<boolean[]> {
  const outputs = await releasableModelOutputRuns(db, spaceId, lineages.flatMap(value => value?.modelOutputRuns ?? []));
  return lineages.map(value => !!value && (value.modelOutputRuns ?? []).every(id => outputs.has(id)));
}
