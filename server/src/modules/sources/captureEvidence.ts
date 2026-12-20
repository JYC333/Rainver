import type { Queryable } from "../routeUtils/common.js";

/**
 * Whether a Source connection holds nobody's data but its owner's and fetches without a credential: no credential,
 * and a consent subject list that is an array naming nobody but the owner (a missing or malformed list proves nothing).
 * A connection's credential is fixed at creation, so a credential-free connection never fetched with one.
 */
export const OWNER_ONLY_UNCREDENTIALED_SQL = (sc: string) => `(${sc}.credential_id IS NULL
  AND jsonb_typeof(${sc}.consent_json->'subject_user_ids')='array'
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(${sc}.consent_json->'subject_user_ids') subject(user_id) WHERE subject.user_id<>${sc}.owner_user_id))`;

/** What a fetch's Source was at the moment of capture, stored on the snapshot it produced (`source_capture`). */
export interface SourceCaptureEvidence {
  connection_id: string;
  owner_user_id: string;
  access_revision: number;
  /** Live, not archived, credential-free and owner-only consent when the content was fetched. */
  public: boolean;
  checked_at: string;
}

/**
 * Records the Source's state that governed one item fetch, so a later reader can prove what the snapshot came through
 * at capture time instead of assuming today's consent held then. No connection → no evidence (nothing to prove).
 */
export async function sourceCaptureEvidence(db: Queryable, spaceId: string, connectionId: string | null): Promise<SourceCaptureEvidence | null> {
  if (!connectionId) return null;
  const row = (await db.query<{ id: string; owner_user_id: string; access_revision: number; public: boolean }>(
    `SELECT sc.id, sc.owner_user_id, sc.access_revision,
            (sc.deleted_at IS NULL AND sc.status<>'archived' AND ${OWNER_ONLY_UNCREDENTIALED_SQL("sc")}) AS public
       FROM source_connections sc WHERE sc.space_id=$1 AND sc.id=$2`, [spaceId, connectionId])).rows[0];
  return row ? { connection_id: row.id, owner_user_id: row.owner_user_id, access_revision: row.access_revision, public: row.public === true, checked_at: new Date().toISOString() } : null;
}

/**
 * SQL proving an `extracted` snapshot `s` came from its own item's successful extraction through connection `sc` while
 * that connection was public: the snapshot's connection is `sc`, its `source_capture` evidence names `sc` and its
 * current owner and says public, its job is a succeeded `extract_text`/`snapshot` job of the same item, and its body
 * Artifact was written by that job. Anything missing (older captures, another Source's fetch reusing the address,
 * a hand-made body) proves nothing.
 */
export const CAPTURED_THROUGH_PUBLIC_SOURCE_SQL = (s: string, a: string, sc: string) => `(${s}.connection_id=${sc}.id
  AND ${s}.metadata_json->'source_capture'->>'connection_id'=${sc}.id
  AND ${s}.metadata_json->'source_capture'->>'owner_user_id'=${sc}.owner_user_id
  AND ${s}.metadata_json->'source_capture'->'public'='true'::jsonb
  AND NULLIF(${s}.metadata_json->>'fetched_url','') IS NOT NULL
  AND ${a}.metadata_json->>'job_id'=${s}.metadata_json->>'job_id'
  AND EXISTS (SELECT 1 FROM extraction_jobs capture_job WHERE capture_job.space_id=${s}.space_id
        AND capture_job.id=${s}.metadata_json->>'job_id' AND capture_job.source_item_id=${s}.source_item_id
        AND capture_job.status='succeeded' AND capture_job.job_type IN ('extract_text','snapshot')))`;
