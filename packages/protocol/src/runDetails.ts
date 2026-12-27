/** Runs one `GET /api/v1/runs/details` may name (`run_id`, repeated); a client splits a longer list. */
export const RUN_DETAILS_BATCH = 50;

/**
 * Several Runs in one answer: an item for each Run asked for, once, in the order asked. Each says what that Run's own
 * `GET /api/v1/runs/:runId` would have said: the Run, or the status and text it is refused or fails with, whatever the
 * others say. A Run that is not there and one the reader may not see get the same 404. A Run without an item was not
 * answered; that is no refusal.
 */
export interface RunDetailsPage<Run> {
  items: Array<{ run_id: string; run: Run } | { run_id: string; error: { status: number; detail: string } }>;
}

/**
 * A Run one Agent handed to another, as a page of the conversation's messages names it (`delegated_runs`): enough to
 * place it and say how it stands before its details are read. It is never one the reader may not see.
 */
export interface DelegatedRunLink {
  id: string;
  delegation_id: string;
  parent_run_id: string;
  agent_id: string | null;
  instructed_by_agent_id: string | null;
  status: string;
  created_at: string;
  ended_at: string | null;
}
