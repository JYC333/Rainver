import { createHash } from "node:crypto";
import { HttpError, objectValue, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { BoundedProviderTaskError, lockSendableProviderTaskRun } from "../runs/boundedProviderTaskRun.js";
import type { JobEnvelopeForHandler } from "../jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { readSpaceRetrievalSettings } from "../retrieval/settings.js";
import { SpaceExternalEgressDenied, type ProviderSendTarget, type RetrievalEgressDestination } from "../retrieval/egress/egressPolicy.js";
import { lockGrantedProviderInfo } from "../providers/commands/store.js";
import { lockedProviderSendDestination } from "../providers/invocation/sendTargetAuthority.js";
import { canWriteProject } from "../projects/access.js";
import { METHOD_RELEASE } from "./method/betterNotesMethod.js";
import { RULES_CHANGED } from "./recovery.js";
import { AGENT_MODEL_REFUSED, frozenJob, isWorkDocsAgentRun, type FrozenJobAuthority } from "./agentRunContract.js";
import { batchEnded } from "./backfillPlan.js";
import { ENTRY_COLUMNS, type WorkDocEntryRow } from "./entries.js";
import { executionIdentity, sameIdentity, type ExecutionIdentity } from "./executionIdentity.js";
import { loadWorkDocSettings, type WorkDocSettingsRow } from "./settings.js";
import { audienceForReaders, capturedTurnReaders, isDispatchedTaskRun, projectConversation, runReaders } from "./audience.js";
import { Admissions, turnMoment, type EntryVerdict, type HeldSource, type TurnAdmission } from "./admission.js";

/**
 * The authority every background job of this module runs under, and the one
 * lock order all of its paths take: the Project row (`FOR SHARE`, or the
 * Operation Core's `FOR UPDATE`), then the Project's setting row, then the job
 * row, then the Run and the worker's Job claim. Admission, each attempt, each
 * physical send, finalize, settlement and turning the setting off all follow
 * it, so none of them waits on another in the opposite order.
 */

export const CONSOLIDATION_CAPABILITY = "project_work_docs_consolidate";
export const BACKFILL_CAPABILITY = "project_work_docs_backfill";
/** The capabilities whose Runs belong to this module; their Runs never capture (no recursion). */
export const WORK_DOCS_CAPABILITIES: ReadonlySet<string> = new Set([CONSOLIDATION_CAPABILITY, BACKFILL_CAPABILITY]);
/** The longest one provider call of a work-document job may take. */
export const WORK_DOCS_DEADLINE_SECONDS = 180;
/** The longest an Agent organising work documents may take, its runtime's start included. */
export const WORK_DOCS_AGENT_DEADLINE_SECONDS = 600;

export interface WorkDocJobRow {
  id: string; space_id: string; project_id: string; kind: "consolidate" | "backfill"; status: string; run_id: string | null;
  requested_by_user_id: string; trigger: string; entry_count: number; range_from: string | null; range_to: string | null;
  truncated_at: string | null; error_code: string | null; created_at: string; finished_at: string | null; result_json: unknown;
  backfill_id: string | null; route_hash: string | null; credential_hash: string | null;
}
export const JOB_COLUMNS = `id, space_id, project_id, kind, status, run_id, requested_by_user_id, trigger, entry_count,
  to_char(range_from AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS range_from,
  to_char(range_to AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS range_to,
  to_char(truncated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS truncated_at, error_code,
  to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
  to_char(finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS finished_at, result_json,
  backfill_id, route_hash, credential_hash`;

export const WORK_DOCS_RECONCILE_JOB_TYPE = "project_work_docs_reconcile";

/** Has the reconciler observe a job's ended Run (again): it settles, applies an Agent's result and follows up, once per Run. */
export async function enqueueWorkDocsReconcile(db: Queryable, spaceId: string, userId: string, runId: string, at?: Date): Promise<void> {
  await new PgJobQueueRepository(db).enqueue({ job_type: WORK_DOCS_RECONCILE_JOB_TYPE, space_id: spaceId, user_id: userId, payload: { run_id: runId }, ...at && { scheduled_at: at } });
}

/**
 * The same look, this long after a job was queued and again while its Run
 * lasts: a server that stopped before the Run's own nudge was handled leaves
 * no job, backlog or backfill standing still.
 */
export const RECONCILE_WATCH_MS = 30 * 60_000;
export const watchWorkDocsRun = (db: Queryable, spaceId: string, userId: string, runId: string) => enqueueWorkDocsReconcile(db, spaceId, userId, runId, new Date(Date.now() + RECONCILE_WATCH_MS));

/** What an API job freezes besides its content: the one provider it may use and the rules it was asked under. */
export interface FrozenProviderAuthority extends FrozenJobAuthority {
  provider_id: string;
  /** Always explicit: a job is never queued without a model, and nothing downstream picks one. */
  model: string;
}

export function frozenAuthority(value: unknown): FrozenProviderAuthority | null {
  const frozen = objectValue(value);
  return frozenJob(frozen) && frozen.executor === undefined && typeof frozen.provider_id === "string" && frozen.provider_id
    && typeof frozen.model === "string" && frozen.model.trim() !== ""
    ? frozen as unknown as FrozenProviderAuthority : null;
}

export interface WorkDocsRunFacts { space_id: string; id: string; project_id: string; instructed_by_user_id: string }

/**
 * Holds the Project and its requester's write authority (`FOR SHARE`) and
 * reports whether the Project is live and active and the person still writes it.
 */
export async function lockWorkDocsAuthority(db: Queryable, spaceId: string, projectId: string, userId: string): Promise<"ok" | "project_inactive" | "not_writer"> {
  const project = (await db.query<{ status: string }>(
    `SELECT status FROM projects WHERE id=$1 AND space_id=$2 AND deleted_at IS NULL FOR SHARE`, [projectId, spaceId],
  )).rows[0];
  if (!project || project.status !== "active") return "project_inactive";
  return await canWriteProject(db, spaceId, projectId, userId, { lockAuthority: true }) ? "ok" : "not_writer";
}

export async function activeJob(db: Queryable, spaceId: string, projectId: string, options: { lock?: boolean } = {}): Promise<WorkDocJobRow | null> {
  return (await db.query<WorkDocJobRow>(
    `SELECT ${JOB_COLUMNS} FROM project_work_doc_jobs WHERE space_id=$1 AND project_id=$2 AND status IN ('queued','running')${options.lock ? " FOR UPDATE" : ""}`,
    [spaceId, projectId],
  )).rows[0] ?? null;
}

/** How often an answer may leave an entry out before the server files its own words itself. */
export const MAX_ENTRY_ATTEMPTS = 2;

/** When an entry is offered to an automatic organisation again after `attempts` failures: ever later, at most once a day. */
export const retryAfterSql = (attempts: string): string =>
  `now() + (CASE WHEN ${attempts} <= 1 THEN interval '10 minutes' WHEN ${attempts} = 2 THEN interval '1 hour' WHEN ${attempts} = 3 THEN interval '6 hours' ELSE interval '24 hours' END)`;

/**
 * Gives a job's claimed entries back to wait for the next organisation. A
 * failure is the system's, never a person's to settle: a counted attempt only
 * makes the automatic retry later (`retryAfterSql`), so a lasting outage is not
 * billed over and over. A person's own request retries at once.
 */
export async function releaseJobClaim(db: Queryable, spaceId: string, jobId: string, options: { countAttempt: boolean }): Promise<number> {
  const result = await db.query(
    `UPDATE project_work_doc_entries
        SET job_id=NULL, updated_at=now(), status=CASE WHEN suggestion_json->>'kind'='unplaced' THEN 'unplaced' ELSE 'pending' END,
            review_reason=CASE WHEN suggestion_json->>'kind'='unplaced' THEN 'low_confidence' END,
            attempt_count = attempt_count + CASE WHEN $3 THEN 1 ELSE 0 END,
            retry_after = CASE WHEN $3 THEN ${retryAfterSql("attempt_count + 1")} ELSE retry_after END
      WHERE space_id=$1 AND job_id=$2 AND status='claimed'`,
    [spaceId, jobId, options.countAttempt],
  );
  return result.rowCount ?? 0;
}

/**
 * Ends a job; `result` is merged into what the job already recorded (a deferred
 * trigger survives). A backfill's batch that ends without a result tells its
 * backfill, which keeps its place.
 */
export async function finishJob(db: Queryable, spaceId: string, jobId: string, status: "succeeded" | "failed" | "cancelled", extra: { errorCode?: string | null; result?: unknown; truncatedAt?: string | null } = {}): Promise<void> {
  const ended = (await db.query<{ backfill_id: string | null }>(
    `UPDATE project_work_doc_jobs SET status=$3, error_code=$4, result_json=COALESCE(result_json,'{}'::jsonb) || COALESCE($5::jsonb,'{}'::jsonb),
            truncated_at=COALESCE($6::timestamptz, truncated_at), finished_at=now()
      WHERE space_id=$1 AND id=$2 AND status IN ('queued','running') RETURNING backfill_id`,
    [spaceId, jobId, status, extra.errorCode ?? null, extra.result === undefined ? null : JSON.stringify(extra.result), extra.truncatedAt ?? null],
  )).rows[0];
  if (ended?.backfill_id && status !== "succeeded") await batchEnded(db, spaceId, ended.backfill_id, jobId, extra.errorCode ?? null);
}

/**
 * Someone asked for an organisation while one was running: the request is kept
 * on the running job, and its reconciler starts it once that job ends — billed
 * and gated as the asker's own turn (`run`) or request (`person`), never as the
 * finished job's requester.
 */
export type DeferredTrigger = ({ kind: "run"; run_id: string; user_id: string } | { kind: "person"; user_id: string })
  /** The account, model and runtime chosen when it was asked for: it is never carried out on another by itself. */
  & { identity: ExecutionIdentity | null };

export async function recordDeferredTrigger(db: Queryable, spaceId: string, jobId: string, trigger: DeferredTrigger): Promise<void> {
  await db.query(
    `UPDATE project_work_doc_jobs SET result_json = COALESCE(result_json,'{}'::jsonb) || jsonb_build_object('deferred_trigger', $3::jsonb)
      WHERE space_id=$1 AND id=$2 AND status IN ('queued','running')`,
    [spaceId, jobId, JSON.stringify(trigger)],
  );
}

export function deferredTrigger(result: unknown): DeferredTrigger | null {
  const value = objectValue(objectValue(result).deferred_trigger);
  if (typeof value.user_id !== "string" || !value.user_id) return null;
  const asked = objectValue(value.identity);
  const identity = typeof asked.route === "string" && typeof asked.credential === "string" ? { route: asked.route, credential: asked.credential } : null;
  if (value.kind === "run" && typeof value.run_id === "string" && value.run_id) return { kind: "run", run_id: value.run_id, user_id: value.user_id, identity };
  return value.kind === "person" ? { kind: "person", user_id: value.user_id, identity } : null;
}

const TERMINAL_RUN_STATUSES = new Set(["succeeded", "failed", "degraded", "cancelled", "orphaned"]);

/**
 * Settles a job whose Run ended without the finalizer settling it: a failed
 * provider call, a cancelled or orphaned Run. Claims go back (a failure counts
 * one attempt against each entry); the job records why. Idempotent. The caller
 * holds the Project's setting row.
 *
 * An Agent's Run succeeds before its result is applied, so a succeeded one is
 * `result_ready`: only `reconcileWorkDocsRun` applies it. One that never
 * reached its runtime (its Host went offline, it was refused before launch), or
 * whose runtime refused the chosen model before the request was sent, asked no
 * model, so it counts no attempt.
 */
export async function settleWorkDocsJob(db: Queryable, spaceId: string, jobId: string): Promise<"active" | "settled" | "already_settled" | "result_ready"> {
  const job = (await db.query<{ status: string; run_id: string | null; kind: string }>(
    `SELECT status, run_id, kind FROM project_work_doc_jobs WHERE space_id=$1 AND id=$2 FOR UPDATE`, [spaceId, jobId],
  )).rows[0];
  if (!job || !["queued", "running"].includes(job.status)) return "already_settled";
  const run = job.run_id ? (await db.query<{ status: string; contract_snapshot_json: unknown; error_code: string | null; launched: boolean }>(
    `SELECT status, contract_snapshot_json, error_json->>'error_code' AS error_code,
            EXISTS (SELECT 1 FROM run_attempts a WHERE a.space_id=runs.space_id AND a.run_id=runs.id AND a.launch_id IS NOT NULL) AS launched
       FROM runs WHERE space_id=$1 AND id=$2`, [spaceId, job.run_id],
  )).rows[0] : undefined;
  if (run && !TERMINAL_RUN_STATUSES.has(run.status)) return "active";
  const status = run?.status ?? "orphaned";
  const byAgent = run !== undefined && isWorkDocsAgentRun(run);
  if (byAgent && status === "succeeded") return "result_ready";
  const cancelled = status === "cancelled";
  // Said only where it was refused, before anything was sent; it says nothing about the entries.
  const refusedRules = run?.error_code === RULES_CHANGED;
  await releaseJobClaim(db, spaceId, jobId, { countAttempt: !cancelled && !refusedRules && job.kind === "consolidate" && (!byAgent || (run.launched && run.error_code !== AGENT_MODEL_REFUSED)) });
  await finishJob(db, spaceId, jobId, cancelled ? "cancelled" : "failed", {
    errorCode: refusedRules ? RULES_CHANGED : status === "succeeded" ? "run_settled_without_result" : byAgent && !cancelled && run.error_code ? run.error_code.slice(0, 64) : `run_${status}`,
  });
  return "settled";
}

/** The job was queued under the rules of an earlier release. A Run refused for it before anything was ever sent records `RULES_CHANGED`. */
export class WorkDocsRulesChanged extends HttpError {
  constructor() { super(409, "The work-document rules changed since this job was queued"); }
}

/** `authorizeWorkDocsJob` as a provider attempt's gate. A job has one attempt and one send, so what this refuses was never sent. */
export async function authorizeWorkDocsAttempt(db: Queryable, run: WorkDocsRunFacts, frozen: FrozenProviderAuthority, route: { provider_id: string; model: string | null }): Promise<void> {
  try { await authorizeWorkDocsJob(db, run, frozen, route); }
  catch (error) {
    throw error instanceof WorkDocsRulesChanged ? new BoundedProviderTaskError(RULES_CHANGED, error.message) : error;
  }
}

/**
 * The part of each attempt's and each send's authority every job shares, in
 * the module's lock order: the Project active and still written by the
 * requester, the setting on and still on the frozen structure, the rules the
 * prompt was built from still the running ones, the job still this Run's
 * active job, and — when the attempt or send names its route — the frozen
 * provider and model.
 */
export async function authorizeWorkDocsJob(db: Queryable, run: WorkDocsRunFacts, frozen: FrozenJobAuthority & Partial<FrozenProviderAuthority>, route?: { provider_id: string; model: string | null }, options: { settingsLock?: "share" | "update" } = {}): Promise<WorkDocSettingsRow> {
  const authority = await lockWorkDocsAuthority(db, run.space_id, run.project_id, run.instructed_by_user_id);
  if (authority === "project_inactive") throw new HttpError(409, "The Project is archived or gone");
  if (authority === "not_writer") throw new HttpError(403, "The requester no longer writes this Project");
  // A writer that goes on to change the row takes it FOR UPDATE at once: never a share lock later upgraded.
  const settings = await loadWorkDocSettings(db, run.space_id, run.project_id, { lock: options.settingsLock ?? "share" });
  if (!settings?.enabled) throw new HttpError(403, "Work documents are turned off for this Project");
  if (settings.structure_version !== frozen.structure_version) throw new HttpError(409, "The Project's work-document structure changed");
  if (frozen.method_release !== METHOD_RELEASE) throw new WorkDocsRulesChanged();
  const job = (await db.query<{ status: string; route_hash: string | null; credential_hash: string | null }>(
    `SELECT status, route_hash, credential_hash FROM project_work_doc_jobs WHERE space_id=$1 AND id=$2 AND run_id=$3 FOR UPDATE`, [run.space_id, frozen.job_id, run.id],
  )).rows[0];
  if (!job || !["queued", "running"].includes(job.status)) throw new HttpError(409, "Work document job is no longer active");
  // Before each attempt and send to a provider: still the endpoint, owner and keys the job was admitted on (an Agent's own are checked at its dispatch).
  if (route && frozen.provider_id && job.route_hash && !sameIdentity({ route: job.route_hash, credential: job.credential_hash ?? "" }, await executionIdentity(db, { ...settings, executor: "api", consolidation_provider_id: frozen.provider_id, consolidation_model: frozen.model ?? null }))) {
    throw new HttpError(409, "The provider's endpoint or credential changed since this job was queued");
  }
  // The route the attempt or send actually resolved must be the frozen one: the provider and exactly its model.
  if (route && route.provider_id !== frozen.provider_id) throw new HttpError(403, "Work document jobs use only the provider they were queued for");
  if (route && route.model !== frozen.model) throw new HttpError(403, "Work document jobs use only the model they were queued for");
  await db.query(`UPDATE project_work_doc_jobs SET status='running' WHERE space_id=$1 AND id=$2 AND status='queued'`, [run.space_id, frozen.job_id]);
  return settings;
}

/**
 * The physical-send fence shared by both background jobs, right before each
 * send: the job's authority and content checks (`check`), the frozen provider
 * still granted on the route the call resolved, the Space's external egress,
 * the Run still running and this worker's Job claim.
 */
export function workDocsEgressPolicy(db: Queryable, run: WorkDocsRunFacts, frozen: FrozenProviderAuthority, job: JobEnvelopeForHandler, externalEgressEnabled: boolean, check: (tx: Queryable) => Promise<void>) {
  return {
    externalEgressEnabled,
    authorizeSend: (_destination: RetrievalEgressDestination, target: ProviderSendTarget) => withQueryableTransaction(db, async tx => {
      await tx.query("SELECT pg_advisory_xact_lock_shared(hashtext($1))", [`runtime-egress-settings:${run.space_id}`]);
      await authorizeWorkDocsJob(tx, run, frozen, target);
      await check(tx);
      const provider = await lockGrantedProviderInfo(tx, run.space_id, target.provider_id);
      if (!provider) throw new HttpError(403, "Work document provider is no longer granted to this Space");
      const destination = await lockedProviderSendDestination(tx, run.space_id, provider, target);
      if (!destination) throw new HttpError(409, "Work document provider route changed after the call resolved it");
      if (destination === "external_provider" && !(await readSpaceRetrievalSettings(tx, run.space_id)).externalEgressEnabled) throw new SpaceExternalEgressDenied();
      await lockSendableProviderTaskRun(tx, run.space_id, run.id, job);
    }),
  };
}

/** A stable fingerprint of what an entry says, frozen with a job's claim. */
export function entryFingerprint(entry: { kind: string; summary: string; detail: string | null; topic: string | null; audience: string }): string {
  return createHash("sha256").update(JSON.stringify([entry.kind, entry.summary, entry.detail, entry.topic, entry.audience])).digest("hex");
}

type SourcedEntry = Pick<WorkDocEntryRow, "id" | "source_kind" | "source_session_id" | "source_run_id" | "source_occurred_at" | "summary" | "detail" | "topic">;

/** What an entry says, whole, as its own sources are weighed against it. */
export const entryWords = (entry: Pick<WorkDocEntryRow, "summary" | "detail" | "topic">): string => [entry.summary, entry.detail, entry.topic].filter(Boolean).join("\n");

/**
 * When what an entry was taken from was said, at full precision, for entries no turn recorded: its own message, which
 * the entry's stored time may name only to the millisecond.
 */
async function messageMoments(db: Queryable, spaceId: string, entries: readonly SourcedEntry[]): Promise<Map<string, string>> {
  const ids = entries.filter(entry => entry.source_kind !== "conversation" || !entry.source_run_id).map(entry => entry.id);
  if (!ids.length) return new Map();
  return new Map((await db.query<{ id: string; at: string }>(
    `SELECT e.id, to_char(GREATEST(e.source_occurred_at, m.created_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
       FROM project_work_doc_entries e LEFT JOIN messages m ON m.id=e.source_message_id AND m.space_id=e.space_id AND m.session_id=e.source_session_id
      WHERE e.space_id=$1 AND e.id=ANY($2::varchar[])`, [spaceId, ids])).rows.map(row => [row.id, row.at]));
}

/**
 * Whether each entry may be the Project's as things are now, asked of its
 * source and never of the audience stored on it: its conversation is there and
 * of this Project; it — or, for a captured turn holding more than its own Room
 * turn, the Run that captured it (`capturedTurnReaders`) — is read by every
 * Project reader; and what the turn held of anybody's own allows it
 * (`admission.ts`), as the conversation was at that turn. An owner-confirmed
 * share stands on its own confirmed words.
 */
export async function entryVerdicts(db: Queryable, spaceId: string, projectId: string, entries: readonly SourcedEntry[], admissions = new Admissions(db, spaceId, projectId)): Promise<Map<string, EntryVerdict>> {
  const verdicts = new Map<string, EntryVerdict>();
  const turns = new Map<string, Promise<TurnAdmission | null>>(), moments = await messageMoments(db, spaceId, entries);
  for (const entry of entries) {
    if (entry.source_kind === "shared") { verdicts.set(entry.id, { admitted: true, restriction: null, sources: [] }); continue; }
    const runId = entry.source_kind === "conversation" ? entry.source_run_id : null;
    const at = moments.get(entry.id) ?? entry.source_occurred_at, key = JSON.stringify([entry.source_session_id, runId, runId ? null : at]);
    if (!turns.has(key)) turns.set(key, sourceTurn(db, spaceId, projectId, { ...entry, source_occurred_at: at }, runId, admissions));
    const turn = await turns.get(key)!;
    verdicts.set(entry.id, turn ? await turn.verdict(entryWords(entry)) : { admitted: false, restriction: "conversation_audience", sources: [] });
  }
  return verdicts;
}

/**
 * The confidential marks each entry rests on, by what it says and the turn it was said in alone. Who reads that
 * conversation, or whether it is still there, is no part of it: a mark reaches what was recorded wherever it was said.
 */
export async function entryMarks(db: Queryable, spaceId: string, entries: readonly SourcedEntry[], admissions: Admissions): Promise<Map<string, HeldSource[]>> {
  const found = new Map<string, HeldSource[]>(), moments = new Map<string, Promise<string | null>>(), said = await messageMoments(db, spaceId, entries);
  for (const entry of entries) {
    const runId = entry.source_kind === "conversation" ? entry.source_run_id : null;
    if (runId && !moments.has(runId)) moments.set(runId, turnMoment(db, spaceId, runId));
    const until = (runId ? await moments.get(runId)! : null) ?? said.get(entry.id) ?? entry.source_occurred_at;
    const marks = await (await admissions.of({ sessionId: entry.source_session_id, runId, until })).marksIn(entryWords(entry));
    if (marks.length) found.set(entry.id, marks);
  }
  return found;
}

/** What a record was shared from: the private one, and what the owner could have taken from its conversation by then. */
export interface SharedCopy { words: string; /** When it was shared, at full precision. */ shared_at: string; origin: SourcedEntry }

/**
 * The confidential marks what a person shared rests on. They confirmed the words as the conversation stood when they
 * shared them, so everything said in it up to then may be in them, not only the turn the private record came from. That
 * record's own words were there before any later turn: they do not rest on what was only said after it.
 */
export async function copyMarks(db: Queryable, spaceId: string, copy: SharedCopy, admissions: Admissions): Promise<HeldSource[]> {
  const { origin } = copy, runId = origin.source_kind === "conversation" ? origin.source_run_id : null, at = { sessionId: origin.source_session_id, runId };
  const until = (runId ? await turnMoment(db, spaceId, runId) : (await messageMoments(db, spaceId, [origin])).get(origin.id)) ?? origin.source_occurred_at;
  const shared = await admissions.of({ ...at, until: copy.shared_at }), found = await shared.marksIn(copy.words);
  if (!found.length) return [];
  const before = new Set((await admissions.of({ ...at, until })).blocked.flatMap(item => item.source.mark_id ?? []));
  const beyond = new Set((await shared.marksIn(copy.words, [entryWords(origin)])).map(source => source.mark_id));
  return found.filter(source => before.has(source.mark_id!) || beyond.has(source.mark_id));
}

/** The Project entries whose source does not admit the Project (any more). */
export async function entriesWithRevokedSource(db: Queryable, spaceId: string, projectId: string, entries: readonly SourcedEntry[]): Promise<Set<string>> {
  return new Set([...await entryVerdicts(db, spaceId, projectId, entries)].flatMap(([id, verdict]) => verdict.admitted ? [] : [id]));
}

interface SourceRunRow { id: string; space_id: string; visibility: string; owner_user_id: string | null; session_id: string | null; contract_snapshot_json: unknown }

/** The turn an entry came from, while every Project reader reads it; null when it is gone, moved or read by fewer. */
async function sourceTurn(db: Queryable, spaceId: string, projectId: string, entry: SourcedEntry, runId: string | null, admissions: Admissions): Promise<TurnAdmission | null> {
  const sessionId = entry.source_session_id;
  if (entry.source_kind === "conversation" && !runId) return null;
  const run = runId ? (await db.query<SourceRunRow>(
    `SELECT id, space_id, visibility, owner_user_id, session_id, contract_snapshot_json
       FROM runs WHERE space_id=$1 AND id=$2 AND project_id=$3 AND session_id IS NOT DISTINCT FROM $4`, [spaceId, runId, projectId, sessionId],
  )).rows[0] : null;
  if (runId && !run) return null;
  let readers: string[];
  if (sessionId) {
    const conversation = await projectConversation(db, spaceId, projectId, sessionId);
    if (!conversation) return null;
    readers = run ? (await capturedTurnReaders(db, conversation, run)).readers : conversation.readers;
  } else {
    if (!run || !isDispatchedTaskRun(run)) return null;
    readers = await runReaders(db, run);
  }
  if (await audienceForReaders(db, spaceId, projectId, readers) !== "project") return null;
  return admissions.of({ sessionId, runId, until: runId ? await turnMoment(db, spaceId, runId) : entry.source_occurred_at });
}

/**
 * Narrows entries whose source was revoked back to their owner (or drops them without one); never organised.
 * An entry waiting for review loses its review item with it: the suggestion was written for the Project.
 */
export async function narrowRevokedEntries(db: Queryable, spaceId: string, ids: readonly string[], verdicts?: ReadonlyMap<string, EntryVerdict>): Promise<void> {
  if (!ids.length) return;
  if (!verdicts) {
    const rows = (await db.query<WorkDocEntryRow>(`SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e WHERE e.space_id=$1 AND e.id=ANY($2::varchar[])`, [spaceId, [...ids]])).rows;
    if (rows.length) verdicts = await entryVerdicts(db, spaceId, rows[0]!.project_id, rows);
  }
  for (const id of ids) {
    const verdict = verdicts?.get(id);
    await db.query(`UPDATE project_work_doc_entries SET restriction=$3, held_sources_json=$4::jsonb WHERE space_id=$1 AND id=$2 AND owner_user_id IS NOT NULL AND status IN ('pending','claimed','needs_review','unplaced')`,
      [spaceId, id, verdict?.restriction ?? "conversation_audience", JSON.stringify(verdict?.sources ?? [])]);
  }
  await db.query(
    `UPDATE project_work_doc_entries SET audience = CASE WHEN owner_user_id IS NULL THEN audience ELSE 'private' END,
            status = CASE WHEN owner_user_id IS NULL THEN 'discarded' ELSE 'pending' END, job_id=NULL,
            review_reason=NULL, suggestion_json=NULL, updated_at=now()
      WHERE space_id=$1 AND id=ANY($2::varchar[]) AND status IN ('pending','claimed','needs_review','unplaced')`,
    [spaceId, [...ids]],
  );
}

/** What a review item records about the entries its model text was written from. */
export interface SuggestionLineage { entry_ids?: unknown; fingerprints?: unknown }

/**
 * Whether a suggestion's model text may still be shown or written: it names the
 * entries it was written from, and each of them is still a Project entry saying
 * what it said then, whose source still admits the Project. A suggestion that
 * cannot say where it came from is not trusted.
 */
export async function suggestionIntact(db: Queryable, spaceId: string, projectId: string, suggestion: SuggestionLineage): Promise<boolean> {
  const ids = Array.isArray(suggestion.entry_ids) ? suggestion.entry_ids.filter((id): id is string => typeof id === "string") : [];
  const prints = suggestion.fingerprints && typeof suggestion.fingerprints === "object" ? suggestion.fingerprints as Record<string, unknown> : {};
  if (!ids.length) return false;
  const rows = (await db.query<WorkDocEntryRow>(
    `SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e WHERE e.space_id=$1 AND e.project_id=$2 AND e.id=ANY($3::varchar[])`, [spaceId, projectId, ids],
  )).rows;
  const byId = new Map(rows.map(row => [row.id, row]));
  if (ids.some(id => { const row = byId.get(id); return !row || row.audience !== "project" || prints[id] !== entryFingerprint(row); })) return false;
  return (await entriesWithRevokedSource(db, spaceId, projectId, rows)).size === 0;
}

/** Takes a suggestion's model text away from every entry it was written for; their review items stay, without it. */
export async function withdrawSuggestion(db: Queryable, spaceId: string, projectId: string, entry: { id: string; suggestion_json: SuggestionLineage | null }): Promise<void> {
  const ids = Array.isArray(entry.suggestion_json?.entry_ids) ? (entry.suggestion_json!.entry_ids as unknown[]).filter((id): id is string => typeof id === "string") : [];
  await db.query(
    `UPDATE project_work_doc_entries SET suggestion_json=NULL, updated_at=now() WHERE space_id=$1 AND project_id=$2 AND id=ANY($3::varchar[]) AND status IN ('needs_review','unplaced')`,
    [spaceId, projectId, [...new Set([entry.id, ...ids])]],
  );
}
