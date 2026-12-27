import { ProblemReferenceSchema } from "@rainver/protocol";
import { HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { artifactReferenceReadSql, contentReferenceReadSql } from "../access/contentAccessSql.js";
/** What a reference's `type` is read as: a Note and an Inquiry Thread are both Space objects. */
const REFERENCE_READ = {
  note: "space_object",
  inquiry_thread: "space_object",
  task: "task",
  artifact: "artifact",
} as const;
type ReferenceRead = (typeof REFERENCE_READ)[keyof typeof REFERENCE_READ];
interface ReferenceReadOptions { includeOversight?: boolean }

/** `ref` is a reference of this read, and its target is readable in full by the reader. */
function referenceReadableAsSql(read: ReferenceRead, ref: string, user: string, space: string, project: string, options: ReferenceReadOptions): string {
  const oversight = options.includeOversight === false ? { includeOversight: false } : undefined;
  const full = (type: ReferenceRead, alias: string) => type === "artifact"
    ? artifactReferenceReadSql(user, alias, { ...oversight, requireFull: true }) : contentReferenceReadSql(type, alias, user, { ...oversight, requireFull: true });
  switch (read) {
    case "space_object": return `((${ref}->>'type') IN ('note','inquiry_thread') AND EXISTS(SELECT 1 FROM space_objects ref_object WHERE ref_object.id=${ref}->>'id' AND ref_object.space_id=${space} AND ref_object.object_type=${ref}->>'type' AND (ref_object.primary_project_id IS NULL OR ref_object.primary_project_id=${project}) AND ${full("space_object", "ref_object")}))`;
    case "task": return `(${ref}->>'type'='task' AND EXISTS(SELECT 1 FROM tasks ref_task WHERE ref_task.id=${ref}->>'id' AND ref_task.space_id=${space} AND ref_task.project_id=${project} AND ${full("task", "ref_task")}))`;
    case "artifact": return `(${ref}->>'type'='artifact' AND EXISTS(SELECT 1 FROM artifacts ref_artifact WHERE ref_artifact.id=${ref}->>'id' AND ref_artifact.space_id=${space} AND (ref_artifact.project_id=${project} OR (ref_artifact.project_id IS NULL AND EXISTS(SELECT 1 FROM task_artifacts ref_ta JOIN tasks ref_owner_task ON ref_owner_task.id=ref_ta.task_id AND ref_owner_task.space_id=ref_ta.space_id WHERE ref_ta.artifact_id=ref_artifact.id AND ref_ta.space_id=${space} AND ref_owner_task.project_id=${project} AND ref_owner_task.deleted_at IS NULL AND ${full("task","ref_owner_task")}))) AND ${full("artifact", "ref_artifact")}))`;
  }
}
/**
 * One predicate for admission and per-viewer reads; references never grant access. `includeOversight: false`: as the
 * reader alone, the Space's oversight lending nothing — what the personal Assistant's model may be given of a reference.
 */
export function referenceReadableSql(ref: string, user: string, space: string, project: string, options: ReferenceReadOptions = {}): string {
  const reads = [...new Set(Object.values(REFERENCE_READ))].map(read => referenceReadableAsSql(read, ref, user, space, project, options));
  return `(jsonb_typeof(${ref})='object' AND (
 ${reads.join("\n OR ")} ))`;
}
/**
 * Which of `refs` the reader reads in full, by position: `referenceReadableSql` for a list already in hand. A value that
 * is no reference is not readable.
 */
export async function readableReferences(
  db: Queryable, identity: SpaceUserIdentity, projectId: string, refs: readonly unknown[], reader: { includeOversight?: boolean } = {},
): Promise<Set<number>> {
  if (!refs.length) return new Set();
  const { rows } = await db.query<{ at: number }>(
    `SELECT asked.at::int AS at FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY asked(ref, at)
      WHERE COALESCE(${referenceReadableSql("asked.ref", "$2", "$3", "$4", reader)},false)`,
    [JSON.stringify(refs), identity.userId, identity.spaceId, projectId]);
  return new Set(rows.map((row) => row.at - 1));
}
export function contextReadableSql(context: string, user: string, space: string, project: string): string {
  return `NOT EXISTS(SELECT 1 FROM jsonb_array_elements(${context}) context_ref WHERE NOT COALESCE(${referenceReadableSql("context_ref->'ref'", user, space, project)},false))`;
}
/**
 * Every reference readable in full by the reader (`readableReferences`), or 404. `includeOversight: false`: as the
 * reader alone — a model release's own gate (`artifactReadLevel` without oversight, through a Research output's inputs).
 */
export async function assertProblemReferences(
  db: Queryable, identity: SpaceUserIdentity, projectId: string, refs: unknown[], options: { includeOversight?: boolean } = {},
): Promise<void> {
  if (!refs.length) return;
  if (refs.length > 40 || refs.some(ref => !ProblemReferenceSchema.safeParse(ref).success)) throw new HttpError(422, "References must be bounded typed domain references");
  if ((await readableReferences(db, identity, projectId, refs, options)).size !== refs.length) throw new HttpError(404, "Referenced content is unavailable");
}
