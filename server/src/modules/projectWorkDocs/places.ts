import type { Queryable } from "../routeUtils/common.js";
import { REQUIRED_SLOTS, slotKind } from "./method/betterNotesMethod.js";
import type { WorkDocRow } from "./documents.js";

/**
 * One document at a time has a place of the structure: `00` and the other
 * required numbers of a set, and `X0` of each group. While one of them is kept
 * to a person, everybody else is given one of their own; once that has the
 * place it keeps it, also when the earlier one is opened again. The earlier
 * one is `superseded`: every word, its number, id, links, history and readers
 * stay as they were and it is found by its id, but nothing is organised into
 * it, handed on from it or listed by it as the present state, and a number or
 * a name means the one that has the place. Which one that is, is stored with
 * the documents and never worked out from what is visible to whom.
 *
 * Only a document that is or was kept to somebody gives way. Two that never
 * were are two documents with one number, which nobody here chooses between.
 */

/** Whether a document speaks for its place. A lead goes on for the person it is kept to beside the one everybody has: what is only theirs has no other. */
export const inPlace = (doc: Pick<WorkDocRow, "superseded" | "slot_code">, held: boolean): boolean => !doc.superseded || (held && slotKind(doc.slot_code) === "group_lead");

/** The document that has this place among these. */
export const atPlace = <D extends Pick<WorkDocRow, "superseded" | "slot_code" | "status">>(docs: readonly D[], slot: string): D | undefined =>
  docs.find(doc => doc.slot_code === slot && doc.status === "active" && !doc.superseded);

const REQUIRED = REQUIRED_SLOTS.map(slot => `'${slot}'`).join(",");
const PLACE = `d.status='active' AND (d.slot_code IN (${REQUIRED}) OR d.slot_code=d.group_number::text || '0')`;
/** Another document of the same place that has not given way. */
const PEER = `o.space_id=d.space_id AND o.project_id=d.project_id AND o.collection_id IS NOT DISTINCT FROM d.collection_id AND o.slot_code=d.slot_code AND o.status='active' AND o.superseded_at IS NULL AND o.note_id<>d.note_id`;
const HELD = (of: string) => `EXISTS (SELECT 1 FROM project_work_doc_sources s WHERE s.space_id=${of}.space_id AND s.note_id=${of}.note_id AND s.released_at IS NULL)`;
const EVER_HELD = (of: string) => `EXISTS (SELECT 1 FROM project_work_doc_sources s WHERE s.space_id=${of}.space_id AND s.note_id=${of}.note_id)`;

/** Gives each place of the Project to the one document everybody has there. The caller holds the Project's setting row. */
export async function settlePlaces(db: Queryable, spaceId: string, projectId: string): Promise<void> {
  await db.query(
    `UPDATE project_work_doc_documents d SET superseded_at=clock_timestamp(), updated_at=now() FROM space_objects own
      WHERE d.space_id=$1 AND d.project_id=$2 AND own.id=d.note_id AND own.space_id=d.space_id AND d.superseded_at IS NULL AND ${PLACE} AND ${EVER_HELD("d")}
        AND EXISTS (SELECT 1 FROM project_work_doc_documents o JOIN notes n ON n.object_id=o.note_id AND n.space_id=o.space_id AND n.status='active'
               JOIN space_objects so ON so.id=o.note_id AND so.space_id=o.space_id AND so.deleted_at IS NULL AND so.primary_project_id=o.project_id
              WHERE ${PEER} AND NOT ${HELD("o")} AND (NOT ${EVER_HELD("o")} OR ${HELD("d")} OR (own.created_at, own.id) < (so.created_at, so.id)))`,
    [spaceId, projectId]);
}

/** Gives the place back to the last document that gave way, once the one that has it is really gone: neither in the trash nor kept to somebody. */
export async function reinstate(db: Queryable, input: { spaceId: string; projectId: string; collectionId: string | null; slot: string; reader: string | null }): Promise<boolean> {
  return ((await db.query(
    `UPDATE project_work_doc_documents SET superseded_at=NULL, updated_at=now() WHERE space_id=$1 AND note_id=(
       SELECT d.note_id FROM project_work_doc_documents d JOIN notes n ON n.object_id=d.note_id AND n.space_id=d.space_id AND n.status='active'
         JOIN space_objects so ON so.id=d.note_id AND so.space_id=d.space_id AND so.deleted_at IS NULL AND so.primary_project_id=d.project_id
        WHERE d.space_id=$1 AND d.project_id=$2 AND d.collection_id IS NOT DISTINCT FROM $3 AND d.slot_code=$4 AND d.status='active' AND d.superseded_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM project_work_doc_sources s WHERE s.space_id=d.space_id AND s.note_id=d.note_id AND s.released_at IS NULL AND s.owner_user_id IS DISTINCT FROM $5::varchar)
          AND NOT EXISTS (SELECT 1 FROM project_work_doc_documents o JOIN space_objects there ON there.id=o.note_id AND there.space_id=o.space_id AND there.primary_project_id=o.project_id WHERE ${PEER})
        ORDER BY d.superseded_at DESC, so.created_at DESC, d.note_id LIMIT 1)`,
    [input.spaceId, input.projectId, input.collectionId, input.slot, input.reader])).rowCount ?? 0) > 0;
}
