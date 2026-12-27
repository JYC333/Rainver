export type JobHandlerResult = Record<string, unknown> | null | undefined;
export const JOB_HANDLER_HEARTBEAT_INTERVAL_MS = 30_000;

export interface JobEnvelopeForHandler {
  job_id: string;
  space_id: string;
  user_id: string | null;
  job_type: string;
  attempts: number;
  max_attempts: number;
  worker_id: string;
  payload: Record<string, unknown>;
}

/**
 * `signal` tells a handler that its work is no longer wanted: the worker is
 * stopping, or the claim went to someone else (`JobClaimLostError`). A handler
 * that waits long stops and throws the reason; others may ignore it.
 */
export type JobHandler = (job: JobEnvelopeForHandler, signal: AbortSignal) => Promise<JobHandlerResult>;

/** A registered handler; a caller without a worker behind it has no signal to give. */
export type RegisteredJobHandler = (job: JobEnvelopeForHandler, signal?: AbortSignal) => Promise<JobHandlerResult>;

export class JobDeferredError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message);
    this.name = "JobDeferredError";
  }
}

/** The reason of a job's signal once another worker owns the job. Its handler writes nothing more. */
export class JobClaimLostError extends Error {
  constructor() {
    super("claim_lost");
    this.name = "JobClaimLostError";
  }
}

/** The reason of a job's signal when its worker stops: the attempt is returned and the job runs again after the start. */
export const workerStopping = () => new JobDeferredError("worker_stopping", 1_000);

/** A failed attempt that should wait before the next budgeted attempt. */
export class JobRetryError extends Error {
  constructor(message: string, readonly retryAfterMs: number, options?: ErrorOptions) {
    super(message, options);
    this.name = "JobRetryError";
  }
}

export class DuplicateJobHandlerError extends Error {
  constructor(readonly jobType: string) {
    super(`a handler is already registered for job type ${JSON.stringify(jobType)}`);
    this.name = "DuplicateJobHandlerError";
  }
}

export class UnknownJobTypeError extends Error {
  constructor(readonly jobType: string) {
    super(`no handler registered for job type ${JSON.stringify(jobType)}`);
    this.name = "UnknownJobTypeError";
  }
}

const withSignal = (handler: JobHandler): RegisteredJobHandler => (job, signal = new AbortController().signal) => handler(job, signal);

export class JobHandlerRegistry {
  private readonly handlers = new Map<string, RegisteredJobHandler | undefined>();

  constructor(private readonly mode: "worker" | "catalog" = "worker") {}

  /** Install process-wide contributions only when building an executable registry. */
  registerWorkerSetup(setup: () => void): void {
    if (this.mode === "worker") setup();
  }

  register(jobType: string, handler: JobHandler): void {
    if (!jobType || typeof jobType !== "string") {
      throw new Error("job_type must be a non-empty string");
    }
    if (typeof handler !== "function") {
      throw new TypeError(`handler for job type ${JSON.stringify(jobType)} must be callable`);
    }
    if (this.handlers.has(jobType)) {
      throw new DuplicateJobHandlerError(jobType);
    }
    this.handlers.set(jobType, this.mode === "worker" ? withSignal(handler) : undefined);
  }

  get(jobType: string): RegisteredJobHandler | undefined {
    return this.handlers.get(jobType);
  }

  /**
   * Replace a registered handler with one built from it. The seam exists so a
   * cross-cutting admission rule (an instance update draining unattended work)
   * lives in one declarative place instead of being repeated inside each
   * domain's handler.
   */
  wrap(jobType: string, wrapper: (handler: JobHandler) => JobHandler): void {
    const handler = this.handlers.get(jobType);
    if (!handler) throw new UnknownJobTypeError(jobType);
    this.handlers.set(jobType, withSignal(wrapper(handler)));
  }

  registeredJobTypes(): string[] {
    return [...this.handlers.keys()].sort();
  }

  async dispatch(job: JobEnvelopeForHandler, signal?: AbortSignal): Promise<JobHandlerResult> {
    const handler = this.handlers.get(job.job_type);
    if (!handler) throw new UnknownJobTypeError(job.job_type);
    return handler(job, signal);
  }
}
