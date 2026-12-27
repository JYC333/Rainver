import { libraryLinkReaderPath, type LibraryLinkContentStatus } from "@rainver/protocol";
import type { Queryable } from "../../routeUtils/common.js";
import { ITEM_FETCH_JOB_SQL } from "../extractionJobScope.js";
import { personalMaterialClause } from "../readingMaterial.js";

/** The stored facts of one saved link: placement and body state, never body or page text. */
export interface LibraryLinkRow {
  id: string;
  space_id: string;
  visibility: string;
  title: string | null;
  source_uri: string | null;
  canonical_uri: string | null;
  content_state: string;
  created_at: unknown;
}

export const LINK_COLUMNS = "si.id, si.space_id, si.visibility, si.title, si.source_uri, si.canonical_uri, si.content_state, si.created_at";

/**
 * An item of the person's own personal Reading list: exactly the personal Reading query's clause
 * (`personalMaterialClause`, without Space-admin oversight). It includes items of Sources the person subscribes to.
 */
export const personalLinkClause = (alias: string, user: string) => `(${alias}.deleted_at IS NULL AND ${personalMaterialClause(alias, user)})`;

/**
 * A link the person saved by hand themselves (`createManualUrl`: no Source connection, no Project, owned and created by
 * them, `external_url`, `created_by: manual_url`) that they still read as themselves alone. The only items the library
 * link tools name: an item that came from a Source subscription, a Project or another person is never reported here.
 */
export const manualLinkClause = (alias: string, user: string) => `(${personalLinkClause(alias, user)}
  AND ${alias}.connection_id IS NULL AND ${alias}.project_id IS NULL AND ${alias}.owner_user_id=${user}
  AND ${alias}.created_by_user_id=${user} AND ${alias}.item_type='external_url'
  AND ${alias}.metadata_json->>'created_by'='manual_url')`;

/**
 * Body fetches a saved link starts: the manual-URL job at creation, `extract_text` on a (re)queue — ordinary jobs only
 * (`ITEM_FETCH_JOB_SQL`, the same scope `itemAction` checks before queueing): a material-processing, recipe or
 * handler job (a deep read) or taking a saved PDF's text is not this link's fetch.
 */
const FETCH_JOBS = "('manual_url','extract_text')";
const SAFE_CODE = /^[a-z0-9_]{1,64}$/;

export async function linkContent(db: Queryable, row: Pick<LibraryLinkRow, "id" | "space_id" | "content_state">): Promise<{ status: LibraryLinkContentStatus; reason: string | null }> {
  const job = (await db.query<{ status: string; error_code: string | null }>(
    `SELECT status, error_code FROM extraction_jobs
      WHERE space_id=$1 AND source_item_id=$2 AND job_type IN ${FETCH_JOBS} AND ${ITEM_FETCH_JOB_SQL}
      ORDER BY created_at DESC, id DESC LIMIT 1`, [row.space_id, row.id],
  )).rows[0];
  if (job && (job.status === "pending" || job.status === "running")) return { status: "fetching", reason: null };
  switch (row.content_state) {
    case "content_queued": case "snapshot_queued": return { status: "fetching", reason: null };
    case "content_saved": case "snapshot_saved": return { status: "saved", reason: null };
    case "extraction_failed": {
      // A code from the fetcher (an HTTP status or a fixed failure code), never its message or the page.
      const code = job?.status === "failed" && job.error_code ? (/^\d{3}$/.test(job.error_code) ? `http_${job.error_code}` : job.error_code) : null;
      return { status: "failed", reason: code && SAFE_CODE.test(code) ? code : "fetch_failed" };
    }
    case "content_unavailable": return { status: "failed", reason: "content_unavailable" };
    case "excerpt_saved": return { status: "link_only", reason: "excerpt_only" };
    default: return { status: "link_only", reason: null };
  }
}

/** The Reader route: the personal Reading list, or (for a private Project link) that Project's materials. */
export function linkReaderPath(row: Pick<LibraryLinkRow, "id" | "space_id">, projectId: string | null): string {
  return libraryLinkReaderPath(row.space_id, row.id, projectId);
}

/** The item when it is a link the person saved by hand and still reads (`manualLinkClause`), else null. */
export async function loadManualLink(db: Queryable, spaceId: string, userId: string, itemId: string): Promise<LibraryLinkRow | null> {
  return (await db.query<LibraryLinkRow>(
    `SELECT ${LINK_COLUMNS} FROM source_items si WHERE si.space_id=$1 AND si.id=$3 AND ${manualLinkClause("si", "$2")}`, [spaceId, userId, itemId],
  )).rows[0] ?? null;
}
