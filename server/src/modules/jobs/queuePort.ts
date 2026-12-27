import type { JobRecord, JobReclaimResult, JobStatus } from "./repository.js";

export interface JobQueuePort {
  claimNext(
    workerId: string,
    jobTypes: readonly string[] | null,
  ): Promise<JobRecord | null>;
  claimNextAgentRun(workerId: string): Promise<JobRecord | null>;
  startJob(jobId: string, workerId: string | null): Promise<boolean>;
  completeJob(
    jobId: string,
    resultJson: unknown,
    workerId: string | null,
  ): Promise<boolean>;
  /** Verify an already committed, exact-claim atomic domain settlement. */
  confirmCompletedJob?(jobId:string,resultJson:unknown,workerId:string,attempt:number):Promise<boolean>;
  failJob(
    jobId: string,
    error: string,
    workerId: string | null,
    now?: Date,
    retryAt?: Date,
  ): Promise<JobStatus | null>;
  deferJob?(
    jobId: string,
    error: string,
    workerId: string | null,
    scheduledAt: Date,
  ): Promise<boolean>;
  /** Whether what this job says is told to nobody (`jobOfWithheldRunSql`). */
  isOfWithheldRun(jobId: string): Promise<boolean>;
  cancelJob(jobId: string, workerId: string | null): Promise<boolean>;
  touchHeartbeat(jobId: string, workerId: string | null): Promise<boolean>;
  appendJobEvent(input: {
    job_id: string;
    event_type: string;
    message: string;
    data?: unknown;
  }): Promise<unknown>;
  reclaimStuckJobs(stuckAfterSeconds?: number): Promise<JobReclaimResult>;
}
