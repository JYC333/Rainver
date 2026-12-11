import { ReaderAnnotationRangeUpdateSchema } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { HttpError, withQueryableTransaction, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { PgAnnotationRepository, PgReaderRepository, readerFilesOutsideTransaction, replacementBodyVersion, type ReaderFilePreparation } from "./repository.js";
import { lockReaderWriteTarget } from "./writeAuthority.js";

/** Document → annotation lock order, like reading-position writes. No label,
 * visibility, thread or evidence mutation is part of a range replacement.
 * `files` is the sealed body preparation made outside any transaction (the
 * Reader write Job); the version check never reads a file itself. */
export async function replaceAnnotationRange(db: Queryable, config: ServerConfig, identity: SpaceUserIdentity, id: string, body: unknown, prepared?: ReaderFilePreparation) {
  const parsed = ReaderAnnotationRangeUpdateSchema.safeParse(body);
  if (!parsed.success) throw new HttpError(422, parsed.error.issues[0]?.message ?? "Invalid annotation range");
  const input = parsed.data;
  const files = prepared ?? await (async () => {
    const known = (await db.query<{ document_type: string; document_id: string }>("SELECT document_type,document_id FROM reader_annotations WHERE space_id=$1 AND id=$2", [identity.spaceId, id])).rows[0];
    if (!known) throw new HttpError(404, "Annotation not found");
    return readerFilesOutsideTransaction(db, config, identity, known.document_type, known.document_id);
  })();
  return withQueryableTransaction(db, async tx => {
    const target = (await tx.query<{ document_type: string; document_id: string }>(
      "SELECT document_type,document_id FROM reader_annotations WHERE space_id=$1 AND id=$2 AND created_by_user_id=$3",
      [identity.spaceId, id, identity.userId],
    )).rows[0];
    if (!target) throw new HttpError(404, "Annotation not found");
    await lockReaderWriteTarget(tx,identity,{annotation_id:id});
    const document = await new PgReaderRepository(tx, config,files).getDocument(identity, target.document_type, target.document_id, { recordOpen: false });
    if (!document) throw new HttpError(404, "Document not found");
    if (document.content_hash !== input.content_hash || document.structure_hash !== input.structure_hash) throw new HttpError(409, "The document changed. Reload before adjusting this quote.");
    const ref = input.anchor_json.document_ref;
    if (ref.document_type !== target.document_type || ref.document_id !== target.document_id) throw new HttpError(422, "Replacement belongs to a different document");
    const readable = (await new PgAnnotationRepository(tx).listAnnotations(identity, target.document_type, target.document_id)).find(item => item.id === id);
    if (!readable?.quote_text) throw new HttpError(404, "Annotation not found");
    // CAS on the exact prior anchor/quote. Concurrent edits to labels or comment
    // threads remain untouched. A concurrent archive cannot be resurrected.
    // A Source item annotation's body version proof is rewritten with its quote: proven only when the new quote is
    // the text, at its new range, of the body just read and checked against both hashes (`quoteAtRange`; its extracted
    // Artifact, the snapshot the Reader fell back to, or the item's excerpt). Any other replacement is kept and records
    // no proof, so the personal Assistant's model never receives that quote (`reader.documents.annotations`).
    const bodyVersion = replacementBodyVersion(document, input.anchor_json.text_range, input.quote_text);
    const result = await tx.query(`UPDATE reader_annotations SET quote_text=$4,anchor_json=$5::jsonb,anchor_state='unverified',updated_at=now(),
        body_version_json=$8::jsonb
      WHERE space_id=$1 AND id=$2 AND created_by_user_id=$3 AND status='active'
        AND quote_text=$6 AND anchor_json=$7::jsonb RETURNING id`,
      [identity.spaceId, id, identity.userId, input.quote_text, JSON.stringify(input.anchor_json), input.expected_quote_text, JSON.stringify(input.expected_anchor_json),
        bodyVersion && JSON.stringify(bodyVersion)]);
    if (!result.rowCount) throw new HttpError(409, "The annotation changed. Reload before adjusting its range.");
    // Never claim range verification from hashes alone. The Reader relocates it
    // against the actual text/tree, just like an initially unverified annotation.
    const updated = (await new PgAnnotationRepository(tx).listAnnotations(identity, target.document_type, target.document_id)).find(item => item.id === id);
    if (!updated?.quote_text) throw new HttpError(404, "Annotation not found");
    return updated;
  });
}
