import { HttpError, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";

import { enterLockRank } from "./locks.js";
import { RECYCLE_BIN_SQL } from "./recycle.js";

const DRAFT_GRACE_SQL = "interval '30 days'";

/** The Note roots are already held by the Note trash purge. Historical
 * references in surviving Notes still obtain bytes only through their origin. */
export async function recyclePurgedNoteFiles(tx: Queryable, actor: { spaceId: string; userId: string | null }, noteIds: readonly string[], abandonedOnly = false) {
  const abandoned = abandonedOnly ? `AND note_referenced_at IS NULL AND created_at < now() - ${DRAFT_GRACE_SQL}` : "";
  const files = (await tx.query<{ id: string }>(
    `SELECT f.id FROM files f WHERE f.space_id=$1 AND f.id IN (
       SELECT u.file_id FROM file_uses u WHERE u.space_id=$1 AND u.use_kind='note_attachment'
         AND u.note_id=ANY($2::varchar[]) AND u.removed_at IS NULL ${abandoned})
     ORDER BY f.id FOR UPDATE`, [actor.spaceId, noteIds],
  )).rows.map(row => row.id);
  if (!files.length) return;
  await tx.query(
    `UPDATE file_uses SET removed_at=now(), removed_by_user_id=$3 WHERE space_id=$1
      AND use_kind='note_attachment' AND note_id=ANY($2::varchar[]) AND removed_at IS NULL ${abandoned}`,
    [actor.spaceId, noteIds, actor.userId],
  );
  await tx.query(
    `UPDATE files f SET trashed_at=now(), trashed_by_user_id=$3, purge_after=now()+${RECYCLE_BIN_SQL}, updated_at=now()
      WHERE f.space_id=$1 AND f.id=ANY($2::varchar[]) AND f.trashed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM file_uses u WHERE u.file_id=f.id AND u.removed_at IS NULL)`,
    [actor.spaceId, files, actor.userId],
  );
}

export class NoteAttachmentUnavailable extends HttpError {
  constructor() {
    const detail = "A note attachment is unavailable. Remove it or upload it again.";
    super(422, detail, { code: "note_attachment_unavailable", detail });
  }
}

/** Called in the revision transaction, with the owning Note root locked. */
export async function keepNoteAttachmentUses(tx: Queryable, spaceId: string, noteId: string, userId: string | null, uses: string[]) {
  if (!uses.length) return;
  // Retained references are already admitted. In particular, a newly
  // imported attachment is inserted and marked by its own transaction.
  const retained = await tx.query(`SELECT id FROM file_uses WHERE space_id=$1 AND note_id=$2
    AND id=ANY($3::varchar[]) AND use_kind='note_attachment' AND note_referenced_at IS NOT NULL`, [spaceId, noteId, uses]);
  if (retained.rows.length === uses.length) return;
  enterLockRank(tx, "file");
  const { rows } = await tx.query<{
    use_id: string; file_id: string; uploader: string | null; referenced: boolean; removed: boolean;
    removed_by: string | null; trashed: boolean; trashed_by: string | null; available: boolean;
  }>(
    `SELECT u.id AS use_id, f.id AS file_id, u.added_by_user_id AS uploader, u.note_referenced_at IS NOT NULL AS referenced,
            u.removed_at IS NOT NULL AS removed, u.removed_by_user_id AS removed_by,
            f.trashed_at IS NOT NULL AS trashed, f.trashed_by_user_id AS trashed_by,
            f.purged_at IS NULL AND EXISTS (
              SELECT 1 FROM file_versions v WHERE v.file_id=f.id AND v.ordinal=u.first_ordinal
                AND v.purged_at IS NULL AND v.blob_id IS NOT NULL
            ) AS available
       FROM file_uses u JOIN files f ON f.id=u.file_id AND f.space_id=u.space_id
      WHERE u.space_id=$1 AND u.note_id=$2 AND u.id=ANY($3::varchar[]) AND u.use_kind='note_attachment'
      ORDER BY f.id FOR UPDATE OF f`, [spaceId, noteId, uses],
  );
  if (rows.length !== uses.length) throw new NoteAttachmentUnavailable();
  const restore: string[] = [];
  const reference: string[] = [];
  for (const row of rows) {
    // A saved version already cites it. Losing the file later must not block
    // edits elsewhere in the Note or restoring an earlier version.
    if (row.referenced) continue;
    if (!row.available) throw new NoteAttachmentUnavailable();
    if (row.removed || row.trashed) {
      // The abandonment job retires both records without a user, before any
      // revision has cited the upload. Explicit trash must stay in the bin.
      if (!row.removed || !row.trashed || row.removed_by || row.trashed_by ||
          !userId || row.uploader !== userId) throw new NoteAttachmentUnavailable();
      restore.push(row.file_id);
    }
    if (!userId || row.uploader !== userId) throw new NoteAttachmentUnavailable();
    reference.push(row.use_id);
  }
  if (restore.length) await tx.query(
    `UPDATE files SET trashed_at=NULL, trashed_by_user_id=NULL, purge_after=NULL, updated_at=now()
      WHERE space_id=$1 AND id=ANY($2::varchar[])`, [spaceId, restore],
  );
  if (reference.length) await tx.query(
    `UPDATE file_uses SET removed_at=NULL, removed_by_user_id=NULL, note_referenced_at=now()
      WHERE space_id=$1 AND note_id=$2 AND id=ANY($3::varchar[])`, [spaceId, noteId, reference],
  );
}

export async function recycleAbandonedNoteFiles(db: Queryable) {
  await withQueryableTransaction(db, async tx => {
    const { rows } = await tx.query<{ id: string; space_id: string }>(
      `SELECT o.id, o.space_id FROM space_objects o
        WHERE EXISTS (SELECT 1 FROM file_uses u WHERE u.space_id=o.space_id AND u.note_id=o.id
          AND u.use_kind='note_attachment' AND u.removed_at IS NULL AND u.note_referenced_at IS NULL
          AND u.created_at < now() - ${DRAFT_GRACE_SQL})
        ORDER BY o.id LIMIT 100 FOR UPDATE OF o SKIP LOCKED`,
    );
    for (const note of rows) {
      await recyclePurgedNoteFiles(tx, { spaceId: note.space_id, userId: null }, [note.id], true);
    }
  });
}
