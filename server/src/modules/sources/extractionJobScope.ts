export const ORDINARY_EXTRACTION_JOB_SQL = `
  COALESCE(metadata_json->>'material_processing', 'false') <> 'true'
  AND COALESCE(metadata_json->>'implementation', '') <> 'recipe'
  AND NOT EXISTS (
    SELECT 1 FROM source_handler_runs shr WHERE shr.extraction_job_id = extraction_jobs.id
  )
`;
