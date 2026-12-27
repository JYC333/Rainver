import { AUTOMATION_FIRE_JOB, SKILL_IO_JOB, SOURCE_RETRIEVAL_JOB, CONTENT_RETRIEVAL_JOB, PROJECT_SUMMARY_BRIEF_JOB, READER_WRITE_JOB, DEVELOPMENT_VERIFICATION_JOB } from "@rainver/protocol";
import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import {
  dbPool,
  optionalString,
  parsePage,
  params,
  query,
  resolveIdentity,
  sendRouteError,
} from "../routeUtils/common.js";
import { PgJobQueueRepository } from "./repository.js";
import type { JobEventRecord, JobRecord } from "./repository.js";
import { jobsOfWithheldRuns } from "./withheldJobs.js";
import { jobHandlersPersonRead } from "./personReads.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import { registerOperationAdapters } from "../systemActions/operations/routeAdapter.js";

interface JobOut {
  id: string;
  space_id: string;
  user_id: string | null;
  project_folder_id: string | null;
  agent_id: string | null;
  job_type: string;
  status: string;
  priority: number;
  payload: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  error: string | null;
  attempts: number;
  max_attempts: number;
  scheduled_at: string;
  claimed_by: string | null;
  claimed_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  heartbeat_at: string | null;
  created_at: string;
  updated_at: string;
}

interface JobEventOut {
  id: string;
  job_id: string;
  event_type: string;
  message: string;
  data: Record<string, unknown> | null;
  created_at: string;
}

const JOB_TYPES_WITH_PRIVATE_RESULTS_AND_DIAGNOSTICS: ReadonlySet<string> = new Set([
  DEVELOPMENT_VERIFICATION_JOB,
  AUTOMATION_FIRE_JOB,
  SKILL_IO_JOB,
  "activity_upload",
  "activity_summary",
  "daily_capture_report",
  "research_query_evaluation",
]);

function hasPrivateJobDiagnostics(jobType: string): boolean {
  // Digest backfill exposes its result summary to the requesting person.
  return JOB_TYPES_WITH_PRIVATE_RESULTS_AND_DIAGNOSTICS.has(jobType) || jobType === "information_digest_backfill";
}

const JOB_TYPES_WITH_DOMAIN_RESULT_READS: ReadonlySet<string> = new Set([
  SOURCE_RETRIEVAL_JOB,
  CONTENT_RETRIEVAL_JOB,
  PROJECT_SUMMARY_BRIEF_JOB,
  READER_WRITE_JOB,
]);

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  const queue = () => PgJobQueueRepository.fromConfig(context.config);

  app.get("/api/v1/jobs", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const q = query(request);
      const { limit, offset } = parsePage(q);
      const jobs = queue();
      const total = await jobs.countJobs({
        space_id: identity.spaceId,
        user_id: identity.userId,
        status: optionalString(q.status),
        job_type: optionalString(q.job_type),
      });
      const items = await jobs.listJobs({
        space_id: identity.spaceId,
        user_id: identity.userId,
        status: optionalString(q.status),
        job_type: optionalString(q.job_type),
        limit,
        offset,
      });
      const withheld = await jobsOfWithheldRuns(dbPool(context.config), items.map((job) => job.id));
      return reply.send({ items: items.map((job) => jobToOut(job, withheld.has(job.id))), total, limit, offset });
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  // Shared with the personal Assistant (`jobs.handlers`): the same function, body and refusals.
  registerPersonReadRoute(app, jobHandlersPersonRead, (request, reply) => resolveIdentity(context.config, request, reply),
    () => context.config);

  app.get("/api/v1/jobs/:jobId", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const job = await queue().getJob(params(request).jobId ?? "");
      if (!job || jobNotFoundForSpace(job, identity.spaceId, identity.userId)) {
        return reply.code(404).send({ detail: "Job not found" });
      }
      const out = jobToOut(job, (await jobsOfWithheldRuns(dbPool(context.config), [job.id])).has(job.id));
      if (job.job_type === PROJECT_SUMMARY_BRIEF_JOB && job.status === "completed") {
        const { releaseProjectSummaryBrief } = await import("../projects/summaryBriefOperation.js");
        const result = await releaseProjectSummaryBrief(dbPool(context.config), identity, job.result_json);
        if (!result) return reply.code(404).send({ detail: "Context Brief is no longer available; search again" });
        out.result = result;
        reply.header("cache-control", "private, no-store");
      }
      return reply.send(out);
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/api/v1/jobs/:jobId/events", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const job = await queue().getJob(params(request).jobId ?? "");
      if (!job || jobNotFoundForSpace(job, identity.spaceId, identity.userId)) {
        return reply.code(404).send({ detail: "Job not found" });
      }
      const events = await queue().getEvents(job.id);
      const hideDiagnostics = hasPrivateJobDiagnostics(job.job_type) || (await jobsOfWithheldRuns(dbPool(context.config), [job.id])).has(job.id);
      return reply.send(events.map(event => jobEventToOut(event, hideDiagnostics)));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  // Formal adapter over the generic Job cancellation command.
  registerOperationAdapters(app, context.config, [
    { method: "POST", url: "/api/v1/jobs/:jobId/cancel", operation: "job.cancel", params: { jobId: "job_id" } },
  ]);
}

export function jobNotFoundForSpace(
  job: Pick<JobRecord, "space_id" | "user_id">,
  spaceId: string,
  userId: string,
): boolean {
  return job.space_id !== spaceId || job.user_id !== userId;
}

export function jobToOut(job: JobRecord, ofWithheldRun = false): JobOut {
  const hideDiagnostics = ofWithheldRun || hasPrivateJobDiagnostics(job.job_type);
  const hideResult = ofWithheldRun || JOB_TYPES_WITH_PRIVATE_RESULTS_AND_DIAGNOSTICS.has(job.job_type)
    || JOB_TYPES_WITH_DOMAIN_RESULT_READS.has(job.job_type);
  return {
    id: job.id,
    space_id: job.space_id,
    user_id: job.user_id,
    project_folder_id: job.project_folder_id,
    agent_id: job.agent_id,
    job_type: job.job_type,
    status: job.status,
    priority: job.priority,
    payload: hideDiagnostics ? null : job.payload_json ?? null,
    result: hideResult ? null : job.result_json ?? null,
    error: hideDiagnostics ? null : job.error,
    attempts: job.attempts,
    max_attempts: job.max_attempts,
    scheduled_at: job.scheduled_at,
    claimed_by: job.claimed_by,
    claimed_at: job.claimed_at,
    started_at: job.started_at,
    completed_at: job.completed_at,
    heartbeat_at: job.heartbeat_at,
    created_at: job.created_at,
    updated_at: job.updated_at,
  };
}

export function jobEventToOut(event: JobEventRecord, hideDiagnostics = false): JobEventOut {
  return {
    id: event.id,
    job_id: event.job_id,
    event_type: event.event_type,
    message: hideDiagnostics ? event.event_type : event.message,
    data: hideDiagnostics ? null : event.data ?? null,
    created_at: event.created_at,
  };
}
