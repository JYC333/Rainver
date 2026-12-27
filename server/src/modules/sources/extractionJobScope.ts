export const ORDINARY_EXTRACTION_JOB_SQL = `
  COALESCE(metadata_json->>'material_processing', 'false') <> 'true'
  AND COALESCE(metadata_json->>'implementation', '') <> 'recipe'
  AND NOT EXISTS (
    SELECT 1 FROM source_handler_runs shr WHERE shr.extraction_job_id = extraction_jobs.id
  )
`;

/**
 * A job that takes the text of one saved PDF version (`original_snapshot_id`) from its stored file (`pdfText.ts`). It
 * never reaches the network, so it is no fetch: nothing that fetches joins it, waits for it or turns it into one.
 */
export const STORED_TEXT_JOB_SQL = `(${ORDINARY_EXTRACTION_JOB_SQL}
  AND job_type = 'extract_text' AND COALESCE(metadata_json->'stored_original' = 'true'::jsonb, false))`;

export const isStoredTextJob = (metadata: unknown): boolean =>
  (metadata as { stored_original?: unknown } | null | undefined)?.stored_original === true;

/**
 * An item's own body fetch (`extract_text`/`snapshot` queued for the item, or its manual-URL job): an ordinary job
 * that is neither a Project deep read nor local work on a saved PDF. What decides whether a fetch is already pending
 * and what a saved link reports.
 */
export const ITEM_FETCH_JOB_SQL = `(${ORDINARY_EXTRACTION_JOB_SQL}
  AND NOT COALESCE(metadata_json ? 'deep_project', false)
  AND NOT COALESCE(metadata_json->'stored_original' = 'true'::jsonb, false))`;

/** The people a job's text was asked for: the text is taken only while one of them may read the very version it is of. */
export const textRequesters = (metadata: unknown): string[] => {
  const ids = (metadata as { text_requesters?: unknown } | null | undefined)?.text_requesters;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id !== "") : [];
};

/** `extraction_jobs.metadata_json` with one more person (`user`, a varchar parameter) its text is asked for. */
export const withTextRequesterSql = (user: string): string => `(COALESCE(extraction_jobs.metadata_json,'{}'::jsonb)
  ||jsonb_build_object('text_requesters',COALESCE(extraction_jobs.metadata_json->'text_requesters','[]'::jsonb)
    ||CASE WHEN COALESCE(extraction_jobs.metadata_json->'text_requesters','[]'::jsonb) ? ${user}::text THEN '[]'::jsonb ELSE jsonb_build_array(${user}::text) END))`;

/**
 * Whether a fetch job was asked for a PDF's text: by a person, or by authorized Agent work that needs the body. Saving
 * a link, collecting, archiving and opening never ask; without it a PDF job saves the original alone. HTML and text
 * responses are unaffected.
 */
export const textRequested = (metadata: unknown): boolean =>
  (metadata as { text_requested?: unknown } | null | undefined)?.text_requested === true;

/**
 * `metadata_json` of a fetch already pending or running once a text request joins it. The fetch it was queued for still
 * happens (a pending job not yet asked for text keeps it as `refetch`), and a request that must see the address again
 * (`refetch`) is never lost: a running job, which may have fetched before the request, does so once more before it
 * settles. `user` is the parameter naming who asks.
 */
export const joinedTextRequestSql = (refetch: string, user: string): string => `(${withTextRequesterSql(user)}||'{"text_requested":true}'::jsonb
  ||CASE WHEN extraction_jobs.status='running' THEN CASE WHEN ${refetch} THEN '{"refetch_again":true}'::jsonb ELSE '{}'::jsonb END
         WHEN ${refetch} OR (extraction_jobs.metadata_json->'text_requested') IS DISTINCT FROM 'true'::jsonb THEN '{"refetch":true}'::jsonb ELSE '{}'::jsonb END)`;

/** `metadata_json` of a text request's own fetch that must see the address (again) before it settles. */
export const refetchedSql = `(COALESCE(extraction_jobs.metadata_json,'{}'::jsonb)
  ||CASE WHEN extraction_jobs.status='running' THEN '{"refetch_again":true}'::jsonb ELSE '{"refetch":true}'::jsonb END)`;

/** The item's own fetches one text request can join: each brings its original, and the text with it once asked. */
export const JOINABLE_FETCH_TYPES_SQL = "('manual_url','extract_text','snapshot')";
