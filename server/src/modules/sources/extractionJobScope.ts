export const ORDINARY_EXTRACTION_JOB_SQL = `
  COALESCE(metadata_json->>'material_processing', 'false') <> 'true'
  AND COALESCE(metadata_json->>'implementation', '') <> 'recipe'
  AND NOT EXISTS (
    SELECT 1 FROM source_handler_runs shr WHERE shr.extraction_job_id = extraction_jobs.id
  )
`;

/**
 * An item's own body fetch (`extract_text`/`snapshot` queued for the item, or its manual-URL job): an ordinary job
 * that is not a Project deep read. What decides whether a fetch is already pending and what a saved link reports.
 */
export const ITEM_FETCH_JOB_SQL = `(${ORDINARY_EXTRACTION_JOB_SQL}
  AND NOT COALESCE(metadata_json ? 'deep_project', false))`;
