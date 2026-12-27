import { lockProjections } from "../retrieval/projectionRows.js";
import type { Queryable } from "../routeUtils/common.js";

/** Called in the transaction that changes the audience. Removing the object
 * also removes its chunks and embeddings through the retrieval foreign key. */
export async function removeAgentNoteDerivatives(
  db: Queryable, spaceId: string, target: { noteId: string } | { typeId: string },
) {
  const selector = "noteId" in target ? "object_id" : "note_type_id";
  const notes = `SELECT object_id FROM notes WHERE space_id=$1 AND ${selector}=$2`;
  const params = [spaceId, "noteId" in target ? target.noteId : target.typeId];
  const affected = (await db.query<{ object_id: string }>(notes, params)).rows;
  if (!affected.length) return;
  // Wait for an index refresh that took its snapshot while the Note was still
  // public. A refresh that starts afterwards reads the private type.
  await lockProjections(db, spaceId, affected.map(row => ({ objectType: "note", objectId: row.object_id })));
  await db.query(`WITH ordered_edges AS MATERIALIZED (
    SELECT e.id FROM retrieval_edges e WHERE e.space_id=$1 AND (
      e.from_object_type='note' AND e.from_object_id IN (${notes}) OR
      e.to_object_type='note' AND e.to_object_id IN (${notes}))
    ORDER BY e.id FOR UPDATE
  )
  DELETE FROM retrieval_edges e USING ordered_edges selected WHERE e.id=selected.id AND e.space_id=$1`, params);
  await db.query(`DELETE FROM retrieval_objects WHERE space_id=$1
    AND object_type='note' AND object_id IN (${notes})`, params);
  await db.query(`UPDATE knowledge_promotion_candidates
    SET status='dismissed', proposed_title='Private Note', proposed_content='',
      review_packet_id=NULL, decided_at=now(), updated_at=now()
    WHERE space_id=$1 AND source_kind='note' AND source_id IN (${notes})
      AND status IN ('pending','deferred')`, params);
}
