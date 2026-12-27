import { contentWithheldSql } from "../access/contentAccessSql.js";
import { QUESTION_FORGET_JOB } from "../runs/readerQuestionContract.js";
import type { Queryable } from "../routeUtils/common.js";

/**
 * The jobs that belong to a Run no ordinary read shows (`contentWithheldSql`): of every type that names one, and the job
 * that forgets it also when its Run is gone. Their payload names the Run and their errors may repeat what it was sent, so
 * payload, result, error and events are shown to nobody and are told in no notice. In whichever Space the Run is: nothing
 * holds the Space of a job to that of a Run its payload names, and forgetting finds the jobs of a Run by its id alone too.
 */
export function jobOfWithheldRunSql(job: string): string {
  return `(${job}.job_type = '${QUESTION_FORGET_JOB}' OR EXISTS (SELECT 1 FROM runs withheld_run
    WHERE withheld_run.id = ${job}.payload_json->>'run_id' AND ${contentWithheldSql("run", "withheld_run")}))`;
}

/** Those of these jobs. */
export async function jobsOfWithheldRuns(db: Queryable, ids: readonly string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const { rows } = await db.query<{ id: string }>(`SELECT job.id FROM jobs job WHERE job.id = ANY($1::varchar[]) AND ${jobOfWithheldRunSql("job")}`, [ids]);
  return new Set(rows.map((row) => row.id));
}
