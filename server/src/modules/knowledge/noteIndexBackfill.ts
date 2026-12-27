import { markdownToPm } from "./noteDocument.js";
import { seedNoteTypes } from "../../db/noteTypeSeeds.js";
import { bestEffortStep, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { indexNoteBody } from "./noteBodyIndex.js";

/** Separate bounded transactions take the canonical root first. A process
 * exit leaves the unfinished version at zero, ready for any worker to resume. */
export async function backfillNoteMetadata(db: Queryable) {
  const pendingSpaces = await db.query<{ id: string }>(`SELECT s.id FROM spaces s
    WHERE NOT EXISTS (SELECT 1 FROM note_types ty WHERE ty.space_id=s.id AND ty.builtin='concept')
    ORDER BY s.id LIMIT 40`);
  for (const space of pendingSpaces.rows) await seedNoteTypes(db, space.id);
  for (let batch = 0; batch < 5; batch++) {
    const processed = await withQueryableTransaction(db, async tx => {
      const pending = await tx.query<{ space_id: string; id: string }>(`SELECT o.space_id,o.id
        FROM notes n JOIN space_objects o ON o.id=n.object_id AND o.space_id=n.space_id
        WHERE n.indexed_version<=0 ORDER BY n.indexed_version DESC,n.space_id,n.object_id LIMIT 20 FOR UPDATE OF o SKIP LOCKED`);
      for (const row of pending.rows) {
        let failed = false;
        await bestEffortStep(tx, "note_body_backfill", async () => {
          const head = (await tx.query<{ version: number; content_json: Record<string, unknown> | null; plain_text: string | null }>(
            "SELECT version,content_json,plain_text FROM notes WHERE space_id=$1 AND object_id=$2 AND indexed_version<=0", [row.space_id, row.id])).rows[0];
          if (head) await indexNoteBody(tx, row.space_id, row.id, head.version,
            head.content_json?.type === "doc" ? head.content_json : markdownToPm(head.plain_text ?? ""));
        }, () => {
          failed = true;
          console.warn("Note index backfill failed", { spaceId: row.space_id, noteId: row.id });
        });
        // Positive values record successful versions. Failed candidates fall behind
        // fresh notes and behind candidates with fewer attempts; a save can repair them.
        if (failed) await tx.query(`UPDATE notes SET indexed_version=GREATEST(indexed_version-1,-2147483647)
          WHERE space_id=$1 AND object_id=$2 AND indexed_version<=0`, [row.space_id, row.id]);
      }
      return pending.rows.length;
    });
    if (processed < 20) break;
  }
}
