import { SEARCHABLE_TEXT_PAGE, type SearchableText, type SearchableTextPage } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { sealPlace } from "../files/index.js";
import { assertProjectReadable } from "../projects/access.js";
import { type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { STORED_TEXT_JOB_SQL } from "../sources/extractionJobScope.js";
import { goalItemReadableSql } from "../sources/goals/itemVisibility.js";
import { currentPdfOriginal, pdfTextFailure, pdfTextOfRaw } from "../sources/pdfOriginals.js";
import { PDF_WITHOUT_TEXT, pdfVersionReadable } from "../sources/pdfTextJobs.js";
import { projectMaterialRowsSql } from "../sources/readingMaterial.js";
import { invalid, sealedPlace, text, type Query } from "./readingNotes.js";

/*
 * Which PDFs in the Library the search knows by their text. Taking the text is
 * the item's own action (`extract_text`), one item at a time; this only tells
 * how far it is. Nothing here starts work.
 */

async function stateOf(db: Queryable, identity: SpaceUserIdentity, itemId: string): Promise<SearchableText["state"] | null> {
  const saved = await currentPdfOriginal(db, identity.spaceId, itemId);
  if (!saved || !await pdfVersionReadable(db, identity, itemId, saved.snapshot_id)) return null;
  if (await pdfTextOfRaw(db, identity.spaceId, itemId, saved.snapshot_id)) return "ready";
  const open = (await db.query<{ status: string }>(
    `SELECT status FROM extraction_jobs WHERE space_id = $1 AND source_item_id = $2 AND status IN ('pending', 'running') AND ${STORED_TEXT_JOB_SQL}
        AND metadata_json->>'original_snapshot_id' = $3 LIMIT 1`, [identity.spaceId, itemId, saved.snapshot_id])).rows[0];
  if (open) return open.status === "pending" ? "queued" : "running";
  const failure = await pdfTextFailure(db, identity.spaceId, itemId, saved.snapshot_id);
  return failure === null ? "none" : failure === PDF_WITHOUT_TEXT ? "no_text" : "failed";
}

/** Newest first, of one Project's material when it is named, or only those named by `ids`. An item that is no PDF or that the person may not read is left out, so a page may end short. */
export async function searchableTexts(db: Queryable, config: ServerConfig, identity: SpaceUserIdentity, query: Query): Promise<SearchableTextPage> {
  const ids = typeof query.ids === "string" ? query.ids.split(",") : null;
  if (query.ids !== undefined && (!ids || ids.length > SEARCHABLE_TEXT_PAGE || !ids.every((id) => text(id, 36)))) {
    throw invalid(`ids names 1 to ${SEARCHABLE_TEXT_PAGE} items`, "ids_invalid");
  }
  const project = query.project_id;
  if (project !== undefined && !text(project, 64)) throw invalid("project_id names a Project", "query_invalid");
  if (project) await assertProjectReadable(db, identity.spaceId, project, identity.userId);
  const list = ["searchable-texts", identity.spaceId, identity.userId, project ?? ""], after = ids ? null : await sealedPlace(config, list, query.cursor);
  const values: unknown[] = [identity.spaceId, identity.userId], slot = (value: unknown) => `$${values.push(value)}`;
  const { rows } = await db.query<{ id: string; title: string; place: string }>(
    `SELECT si.id, si.title, (COALESCE(si.first_seen_at, si.created_at) AT TIME ZONE 'UTC')::text AS place FROM source_items si
      WHERE si.space_id = $1 AND si.source_object_type IS NULL AND ${goalItemReadableSql("si", "$2", true)}
        AND EXISTS (SELECT 1 FROM file_uses u WHERE u.space_id = si.space_id AND u.source_item_id = si.id AND u.removed_at IS NULL)
        ${ids ? `AND si.id = ANY(${slot(ids)}::varchar[])` : after ? `AND (COALESCE(si.first_seen_at, si.created_at), si.id) < (${slot(after.at)}::timestamp AT TIME ZONE 'UTC', ${slot(after.id)})` : ""}
        ${project ? `AND si.id IN (SELECT source_item_id FROM (${projectMaterialRowsSql("$1", slot(project), "$2")}) material)` : ""}
      ORDER BY COALESCE(si.first_seen_at, si.created_at) DESC, si.id DESC LIMIT ${SEARCHABLE_TEXT_PAGE + 1}`,
    values);
  const shown = rows.slice(0, SEARCHABLE_TEXT_PAGE), last = shown.at(-1), items: SearchableText[] = [];
  for (const { id, title } of shown) {
    const state = await stateOf(db, identity, id);
    if (state) items.push({ source_item_id: id, title, open_path: `/library/items/${encodeURIComponent(id)}`, state });
  }
  return { items, next_cursor: rows.length > SEARCHABLE_TEXT_PAGE && last ? await sealPlace(config, list, { at: last.place, id: last.id }) : null };
}
