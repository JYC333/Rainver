import type { z } from "zod";
import type { OperationActor, RegisteredSystemActionDefinition, WorkDocExecutor, WorkDocGroup, WorkDocResolveTargetSchema } from "@rainver/protocol";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import type { OperationRegistration } from "../systemActions/operations/types.js";
import { OperationBusinessError, OperationError, hidden } from "../systemActions/operations/errors.js";
import { assertProjectReadableLocked, canReadProject, assertProjectWriter, assertProjectWriterForMutation, lockActiveProjectForMutation, ProjectArchivedMutationError } from "../projects/access.js";
import { PgKnowledgeRepository } from "../knowledge/repository.js";
import { withNoteWrites } from "../knowledge/noteWriter.js";
import { workDocBlocks } from "./taskReferences.js";
import { pm } from "./method/betterNotesMethod.js";
import { deprecateDocument } from "./restructure.js";
import { loadSets, mainSet } from "./sets.js";
import { checkWorkDocsAgent } from "./executor.js";
import { explicitModel, loadWorkDocSettings, providerGrantedToSpace, settingsAgentModel, settingsExecutor, settingsGroups } from "./settings.js";
import { appendToSection, listWorkDocuments, replaceBlocks } from "./documents.js";
import { settleSummary } from "./leads.js";
import { ensureStructure, releaseNames, syncNavigation } from "./navigation.js";
import { WorkDocsPlacer } from "./placement.js";
import { lockSharedSuggestion } from "./reviews.js";
import { ENTRY_COLUMNS, insertEntries, lockEntry, publicSource, type WorkDocEntryRow } from "./entries.js";
import { activeJob, admitConsolidation, finishJob, releaseJobClaim } from "./consolidation.js";
import { entryVerdicts, narrowRevokedEntries, suggestionIntact, withdrawSuggestion } from "./jobAuthority.js";
import { admitBackfill, continueBackfill, type BackfillScope } from "./backfill.js";
import { delayBackfill, frozenIdentity, isOpenBackfill, openBackfills, patchBackfill, readBackfill, stopBackfill } from "./backfillPlan.js";
import { executionIdentity, sameIdentity, type ExecutionIdentity } from "./executionIdentity.js";
import { clearRecovery, scheduleRecovery, waitingEntries } from "./recovery.js";
import { mayShareFrom } from "./audience.js";
import { ownToGive, turnAdmission, type HeldSource } from "./admission.js";
import { liftConfidentialMark } from "./confidential.js";
import { lockProjectMailConsents } from "../sources/gmail/gmailProjectResults.js";
import { requestUpkeep } from "./upkeepRequests.js";
import { holdDocuments, mergeSources, releaseDocuments } from "./documentSources.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { PgRunRepository } from "../runs/repository.js";
import { withRunTerminalOwner } from "../systemActions/operations/proposalTransitions.js";

const DOMAIN = "projectWorkDocs";

type ProjectInput = { project_id: string };

const conflict = (message: string) => new HttpError(409, message);
const invalid = (message: string) => new HttpError(422, message);

function classify(error: unknown): OperationBusinessError | undefined {
  if (error instanceof HttpError && (error.statusCode === 409 || error.statusCode === 422)) {
    return new OperationBusinessError(error.statusCode === 409 ? "operation_conflict" : "operation_invalid_input", error.statusCode, DOMAIN);
  }
  return undefined;
}

function person(actor: OperationActor): string {
  const userId = actor.on_behalf_of_user_id;
  if (!userId) throw hidden();
  return userId;
}

async function authorizeWriter(db: Queryable, input: ProjectInput, actor: OperationActor): Promise<void> {
  await assertProjectWriter(db, actor.space_id, input.project_id, person(actor), { allowArchived: true });
  try { await lockActiveProjectForMutation(db, actor.space_id, input.project_id); }
  catch (error) { if (error instanceof ProjectArchivedMutationError) throw new OperationError("operation_conflict", 409, false, "projects"); throw error; }
  await assertProjectWriterForMutation(db, actor.space_id, input.project_id, person(actor));
}

async function authorizeWriterResult(db: Queryable, output: unknown, actor: OperationActor): Promise<void> {
  const out = output as { space_id: string; project_id: string };
  if (out.space_id !== actor.space_id) throw hidden();
  await assertProjectWriterForMutation(db, actor.space_id, out.project_id, person(actor));
}

function projectTarget(input: ProjectInput) {
  return { authority: `project:${input.project_id}`, targets: { project_id: input.project_id }, resourceType: "project", resourceId: input.project_id };
}

/** The common shape of a Project-writer command of this module. */
function writerCommand<I extends ProjectInput>(definition: RegisteredSystemActionDefinition, execute: (db: Queryable, input: I, actor: OperationActor, userId: string) => Promise<unknown>, extra: Partial<OperationRegistration> = {}): OperationRegistration {
  return {
    definition,
    async resolve(_db, raw) { return projectTarget(raw as I); },
    async authorize(db, raw, actor) { await authorizeWriter(db, raw as I, actor); },
    authorizeResult: authorizeWriterResult,
    async execute(db, raw, actor) { return execute(db, raw as I, actor, person(actor)); },
    classifyError: classify,
    ...extra,
  };
}

/** What a person decides about their own content: reading the Project is enough. That it is theirs is the command's own check. */
function ownContentCommand<I extends ProjectInput>(definition: RegisteredSystemActionDefinition, execute: (db: Queryable, input: I, actor: OperationActor, userId: string) => Promise<unknown>): OperationRegistration {
  return writerCommand<I>(definition, execute, {
    async authorize(db, raw, actor) { await assertProjectReadableLocked(db, actor.space_id, (raw as I).project_id, person(actor)); },
    async authorizeResult(db, output, actor) {
      const out = output as { space_id: string; project_id: string };
      if (out.space_id !== actor.space_id || !await canReadProject(db, actor.space_id, out.project_id, person(actor))) throw hidden();
    },
  });
}

function mustDefine(definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>, id: string): RegisteredSystemActionDefinition {
  const definition = definitions.get(id);
  if (!definition) throw new Error(`Missing System Action definition ${id}`);
  return definition;
}

type SettingsInput = ProjectInput & { expected_revision: number; enabled?: boolean; executor?: WorkDocExecutor; consolidation_provider_id?: string | null; consolidation_model?: string | null; close_group?: number };

/**
 * Changes the Project's work-document settings at the revision the person saw.
 * Turning it off cancels the active organisation and gives its entries back, so
 * nothing more is written automatically until it is on again. Turning it on, or
 * changing what organises, starts anew from here (`automationChanged`).
 */
async function updateSettings(db: Queryable, input: SettingsInput, actor: OperationActor, userId: string) {
  const settings = await loadWorkDocSettings(db, actor.space_id, input.project_id, { lock: true });
  if (!settings) throw hidden();
  if (settings.revision !== input.expected_revision) throw conflict("Work document settings changed; reload and try again");
  let released = 0;
  if (input.enabled === false && settings.enabled) {
    // Project → setting → job → Run, as every path of the module takes them. The Run is stopped
    // here, in this transaction: its finalizer then finds it ended and writes nothing.
    const job = await activeJob(db, actor.space_id, input.project_id, { lock: true });
    if (job) {
      released = await releaseJobClaim(db, actor.space_id, job.id, { countAttempt: false });
      await finishJob(db, actor.space_id, job.id, "cancelled", { errorCode: "work_docs_disabled" });
      if (job.run_id) await cancelJobRun(db, actor.space_id, job.run_id, userId, DISABLED);
    }
  }
  if (input.consolidation_provider_id && !await providerGrantedToSpace(db, actor.space_id, input.consolidation_provider_id)) throw invalid("The provider is not available in this Space");
  // A model is named or left to the provider's declared default (null); an empty or blank name is neither.
  if (typeof input.consolidation_model === "string" && !explicitModel(input.consolidation_model)) throw invalid("Name a model, or leave it to the provider's default");
  // The chosen Agent must be this person's to use here. One that is only not ready now (its Host is offline) may still
  // be chosen: a job then waits for it, stated, and never goes elsewhere. A job already running keeps what it froze.
  const executor = input.executor ?? settingsExecutor(settings);
  // The model belongs to the Agent and runtime named with it: naming one without a model leaves it to that Agent's default.
  let agentModel = input.executor ? null : settingsAgentModel(settings);
  if (input.executor?.kind === "agent") {
    const value = input.executor.model ?? null;
    const check = await checkWorkDocsAgent(db, { spaceId: actor.space_id, projectId: input.project_id, userId, agentId: input.executor.agent_id, profileId: input.executor.runtime_profile_id, model: value ? { value } : null, lock: true });
    if (check.problem === "agent_model_unavailable") throw invalid("This Agent runtime does not offer the chosen model (agent_model_unavailable)");
    if (check.problem && check.problem !== "agent_offline") throw invalid(`This Agent runtime cannot organise work documents (${check.problem})`);
    if (value) agentModel = { value, binding: check.binding! };
  }
  let groups: WorkDocGroup[] = settingsGroups(settings);
  if (input.close_group !== undefined) {
    const group = groups.find(item => item.number === input.close_group);
    if (!group || group.status !== "open") throw conflict("Only an open group can be closed");
    groups = groups.map(item => item.number === input.close_group ? { ...item, status: "closed" } : item);
    await withNoteWrites(db, scope => syncNavigation(scope, { ...mainSet(settings), groups }, { runId: null }));
  }
  const before = settings.enabled ? await executionIdentity(db, settings) : null;
  const provider = input.consolidation_provider_id === undefined ? settings.consolidation_provider_id : input.consolidation_provider_id;
  const model = input.consolidation_model === undefined ? (input.consolidation_provider_id === undefined ? settings.consolidation_model : null) : input.consolidation_model;
  const updated = (await db.query<{ revision: number; enabled: boolean }>(
    `UPDATE project_work_doc_settings SET enabled=$3, consolidation_provider_id=$4, consolidation_model=$5, groups_json=$6::jsonb,
            executor=$8, executor_agent_id=$9, executor_profile_id=$10, executor_model=$11, executor_model_binding=$12, revision=revision+1, updated_by_user_id=$7, updated_at=now()
      WHERE space_id=$1 AND project_id=$2 RETURNING revision, enabled`,
    [actor.space_id, input.project_id, input.enabled ?? settings.enabled, provider, provider ? explicitModel(model) : null, JSON.stringify(groups), userId,
      executor.kind, executor.kind === "agent" ? executor.agent_id : null, executor.kind === "agent" ? executor.runtime_profile_id : null, agentModel?.value ?? null, agentModel?.binding ?? null],
  )).rows[0]!;
  await automationChanged(db, actor.space_id, input.project_id, userId, { wasEnabled: settings.enabled, before });
  return { id: input.project_id, project_id: input.project_id, space_id: actor.space_id, revision: updated.revision, enabled: updated.enabled, released_entries: released };
}

/**
 * What a person's change of the setting does to work that goes on by itself.
 * - Off: no plan is left and unfinished backfills wait.
 * - On again, or on another account, model or runtime: every retry planned
 *   before is dropped, failures before it no longer count, and what waits is
 *   organised once as this person's own request, on the new choice only.
 *   A backfill goes on after being turned on again; one asked for on another
 *   executor stops until its requester resumes it. A batch already running
 *   keeps what it froze.
 */
async function automationChanged(db: Queryable, spaceId: string, projectId: string, userId: string, was: { wasEnabled: boolean; before: ExecutionIdentity | null }): Promise<void> {
  const settings = (await loadWorkDocSettings(db, spaceId, projectId))!;
  if (!settings.enabled) {
    await clearRecovery(db, spaceId, projectId);
    for (const row of await openBackfills(db, spaceId, projectId)) await patchBackfill(db, row, { status: "waiting", reason: "disabled", next_attempt_at: null });
    return;
  }
  const identity = await executionIdentity(db, settings);
  if (was.wasEnabled && (sameIdentity(was.before, identity) || (!was.before && !identity))) return;
  await db.query(`UPDATE project_work_doc_settings SET automation_since=now() WHERE space_id=$1 AND project_id=$2`, [spaceId, projectId]);
  await db.query(`UPDATE project_work_doc_entries SET retry_after=NULL WHERE space_id=$1 AND project_id=$2 AND status='pending' AND retry_after IS NOT NULL`, [spaceId, projectId]);
  for (const row of await openBackfills(db, spaceId, projectId)) {
    if (!sameIdentity(frozenIdentity(row), identity)) await stopBackfill(db, row, "execution_changed");
    else if (row.status === "waiting") await delayBackfill(db, row, null, 0, { failures: 0, checks: 0 });
  }
  // A running job may yet leave something: the plan then follows it (`deferred`).
  if (identity && ((await waitingEntries(db, settings)).any || await activeJob(db, spaceId, projectId))) await scheduleRecovery(db, spaceId, projectId, { reason: "settings_changed", user_id: userId, parent_run_id: null, identity, at: new Date() });
  else await clearRecovery(db, spaceId, projectId);
}

const DISABLED = { code: "work_docs_disabled", text: "Work documents were turned off for this Project" };
const BACKFILL_CANCELLED = { code: "run_cancelled", text: "The backfill was stopped by the person who asked for it" };
const TERMINAL_RUN = new Set(["succeeded", "failed", "degraded", "cancelled", "orphaned"]);

/**
 * Ends a work-document Run. A bounded ProviderTask has no process to stop: it
 * ends now, under the Run's terminal owner. An Agent's Run is told to stop,
 * and the jobs worker confirms its Host process ended; its job is over either
 * way, so whatever it still returns is not applied.
 */
async function cancelJobRun(db: Queryable, spaceId: string, runId: string, userId: string, why: { code: string; text: string }): Promise<void> {
  const kind = (await db.query<{ execution_kind: string }>(`SELECT execution_kind FROM runs WHERE id=$1 AND space_id=$2`, [runId, spaceId])).rows[0];
  if (kind?.execution_kind === "agent") {
    const marked = await new PgRunRepository(db).markRunCancelling({ run_id: runId, space_id: spaceId, requested_at: new Date().toISOString(), requested_by_user_id: userId,
      reason: why.text });
    if (marked) await new PgJobQueueRepository(db).ensureRunCancellationJob(spaceId, runId);
    return;
  }
  await withRunTerminalOwner(db, async () => [{ space_id: spaceId, id: runId }], async owner => {
    const run = (await owner.query<{ status: string }>(`SELECT status FROM runs WHERE id=$1 AND space_id=$2 FOR UPDATE`, [runId, spaceId])).rows[0];
    if (!run || TERMINAL_RUN.has(run.status)) return;
    await new PgRunRepository(owner).markRunTerminal({ run_id: runId, space_id: spaceId, status: "cancelled", completed_at: new Date().toISOString(),
      error_json: { error_code: why.code, error_text: why.text } });
  });
}

async function requireEnabled(db: Queryable, spaceId: string, projectId: string) {
  await lockProjectMailConsents(db, spaceId, projectId);
  const settings = await loadWorkDocSettings(db, spaceId, projectId, { lock: true });
  if (!settings) throw hidden();
  if (!settings.enabled) throw conflict("Work documents are turned off for this Project");
  return settings;
}

async function requestStructure(db: Queryable, input: ProjectInput, actor: OperationActor) {
  const settings = await requireEnabled(db, actor.space_id, input.project_id);
  const result = await withNoteWrites(db, scope => ensureStructure(scope, settings));
  return { id: input.project_id, project_id: input.project_id, space_id: actor.space_id, created: result.created, restored: result.restored, folder_id: result.folderId };
}

async function consolidateNow(db: Queryable, input: ProjectInput, actor: OperationActor, userId: string) {
  const admitted = await admitConsolidation(db, { spaceId: actor.space_id, projectId: input.project_id, requesterUserId: userId, trigger: { kind: "manual" } });
  if (admitted.outcome === "not_writer") throw hidden();
  if (admitted.outcome === "project_inactive") throw conflict("The Project is archived");
  return { id: input.project_id, project_id: input.project_id, space_id: actor.space_id, outcome: admitted.outcome, job_id: admitted.jobId, run_id: admitted.runId };
}

type BackfillInput = ProjectInput & { from: string; to: string; scope?: BackfillScope };

async function requestBackfill(db: Queryable, input: BackfillInput, actor: OperationActor, userId: string) {
  const admitted = await admitBackfill(db, { spaceId: actor.space_id, projectId: input.project_id, requesterUserId: userId, from: input.from, to: input.to, scope: input.scope ?? "project" });
  if (admitted.outcome === "project_inactive") throw conflict("The Project is archived");
  return { id: input.project_id, project_id: input.project_id, space_id: actor.space_id, outcome: admitted.outcome, backfill_id: admitted.backfillId, job_id: admitted.jobId, run_id: admitted.runId,
    message_count: admitted.messageCount, truncated_at: null, skipped_conversations: admitted.skippedConversations };
}

type BackfillRef = ProjectInput & { backfill_id: string };

/** The person's own backfill, locked after the setting row; anyone else's is hidden. */
async function ownBackfill(db: Queryable, input: BackfillRef, actor: OperationActor, userId: string) {
  const row = await readBackfill(db, actor.space_id, input.backfill_id, { lock: true });
  if (!row || row.project_id !== input.project_id || row.requested_by_user_id !== userId) throw hidden();
  return row;
}

/** Stops a backfill where it is: the running batch writes nothing, what earlier ones found stays, and it can be resumed. */
async function cancelBackfill(db: Queryable, input: BackfillRef, actor: OperationActor, userId: string) {
  await loadWorkDocSettings(db, actor.space_id, input.project_id, { lock: true });
  const row = await ownBackfill(db, input, actor, userId);
  if (isOpenBackfill(row)) await patchBackfill(db, row, { status: "cancelled", reason: "run_cancelled", next_attempt_at: null, finished_at: new Date().toISOString() });
  if (row.current_job_id) {
    const job = await activeJob(db, actor.space_id, input.project_id, { lock: true });
    if (job?.id === row.current_job_id) {
      await finishJob(db, actor.space_id, job.id, "cancelled", { errorCode: "run_cancelled" });
      if (job.run_id) await cancelJobRun(db, actor.space_id, job.run_id, userId, BACKFILL_CANCELLED);
    }
  }
  return { id: row.id, project_id: input.project_id, space_id: actor.space_id, backfill_id: row.id, status: (await readBackfill(db, actor.space_id, row.id))!.status };
}

/** Goes on where a stopped backfill is, as a new request of the same person on what organises the Project now. */
async function resumeBackfill(db: Queryable, input: BackfillRef, actor: OperationActor, userId: string) {
  const settings = await requireEnabled(db, actor.space_id, input.project_id);
  const row = await ownBackfill(db, input, actor, userId);
  if (row.status === "completed") throw conflict("This backfill already read its whole range");
  if (row.current_job_id && !isOpenBackfill(row)) throw conflict("Its last batch is still running; try again when it has ended");
  if (!row.current_job_id) {
    if ((await openBackfills(db, actor.space_id, input.project_id, { userId })).some(other => other.id !== row.id)) throw conflict("Another backfill of yours is not finished yet");
    const identity = await executionIdentity(db, settings);
    await patchBackfill(db, row, { status: "active", reason: null, error_code: null, failures: 0, checks: 0, next_attempt_at: null, finished_at: null, root_run_id: null,
      ...(identity && { route_hash: identity.route, credential_hash: identity.credential }) });
    await continueBackfill(db, actor.space_id, row.id);
  }
  const now = (await readBackfill(db, actor.space_id, row.id))!;
  return { id: row.id, project_id: input.project_id, space_id: actor.space_id, backfill_id: row.id, status: now.status, reason: now.reason };
}

type ShareInput = ProjectInput & { entry_id: string; text: string; confirm: true };

/**
 * Widens one private entry to the Project, only as the owner confirmed it: the
 * confirmed words become a new Project entry (the private one is closed and
 * stays traceable as its source, on the server only). Allowed for an entry
 * from the owner's own direct chat, or from a conversation every Project reader
 * reads that was kept back for what is the owner's own (`mayShareFrom`); one from
 * a narrower shared conversation stays private, and so does one resting on what
 * is not theirs. The Project entry carries the confirmed text alone: no topic,
 * detail, conversation, message or time of the private one reaches the Project,
 * its panel or the organiser's prompt — its time is when it was shared.
 */
async function shareEntry(db: Queryable, input: ShareInput, actor: OperationActor, userId: string) {
  if (input.confirm !== true) throw invalid("Sharing needs the owner's confirmation");
  await requireEnabled(db, actor.space_id, input.project_id);
  const entry = await lockEntry(db, actor.space_id, input.project_id, input.entry_id);
  if (!entry || entry.audience !== "private" || entry.owner_user_id !== userId) throw hidden();
  if (entry.status === "discarded" || entry.status === "applied") throw conflict("This entry was already handled");
  if (!entry.source_session_id) throw conflict("This entry has no conversation to check");
  const session = (await db.query<{ id: string }>(
    `SELECT id FROM sessions WHERE space_id=$1 AND id=$2 AND project_id=$3 AND deleted_at IS NULL FOR SHARE`, [actor.space_id, entry.source_session_id, input.project_id],
  )).rows[0];
  if (!session) throw conflict("The source conversation is no longer available");
  if (!await mayShareFrom(db, actor.space_id, input.project_id, session.id, entry.restriction, userId)) {
    throw conflict("Only entries from your own direct chat can be shared; ask the others to record it in a Project conversation");
  }
  // Their own conversation may still hold what is not theirs to widen (someone's private content, a source nobody can name).
  // Their own mail, notes or confidential mark is: they confirm these very words.
  if (!ownToGive(await turnAdmission(db, { spaceId: actor.space_id, projectId: input.project_id, sessionId: entry.source_session_id, runId: entry.source_run_id, until: null }), userId)) {
    throw conflict("This entry rests on content that is not yours to share to the Project");
  }
  const sharedAt = (await db.query<{ at: string }>(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`)).rows[0]!.at;
  const { inserted } = await insertEntries(db, actor.space_id, input.project_id, [{
    kind: entry.kind, summary: input.text, detail: null, topic: null, sourceKind: "shared", sourceEntryId: entry.id,
    sourceOccurredAt: sharedAt, audience: "project", ownerUserId: userId,
  }]);
  if (!inserted[0]) throw conflict("The Project already has this entry");
  await db.query(`UPDATE project_work_doc_entries SET status='discarded', review_reason=NULL, decided_by_user_id=$3, decided_at=now(), updated_at=now() WHERE space_id=$1 AND id=$2`, [actor.space_id, entry.id, userId]);
  // The confirmed words are organised now (or right after the running job), not left waiting for an unrelated trigger.
  const organisation = (await admitConsolidation(db, { spaceId: actor.space_id, projectId: input.project_id, requesterUserId: userId, trigger: { kind: "manual" } })).outcome;
  return { id: inserted[0], project_id: input.project_id, space_id: actor.space_id, entry_id: entry.id, shared_entry_id: inserted[0], organisation };
}

type ResolveInput = ProjectInput & { entry_id: string; decision: "apply" | "discard"; text?: string; mode?: "append" | "replace"; target?: z.infer<typeof WorkDocResolveTargetSchema> };

/**
 * A person settles a review item, as their own edit, at the version read under
 * the Note's lock. One suggestion may stand on several entries: the decision
 * settles all of them and its text is written once; asked again (a second
 * click, the same item seen twice) it answers with what was written.
 *
 * Applying puts the confirmed words where the person says, else where the item
 * proposed — an existing document's section, or the new document it named —
 * else where the entry's own kind and topic belong; never in a holding place.
 * `replace` replaces exactly the passage the suggestion named, and only while it
 * is unchanged since; otherwise it refuses, and the person edits by hand. Note
 * history keeps the earlier text. An entry closed as Task state can still be applied.
 */
export async function resolveEntry(db: Queryable, input: ResolveInput, actor: Pick<OperationActor, "space_id">, userId: string,
  /** Settled in a conversation (`agentEdits.ts`): by which Run, in which directory a new document goes, and what the corrected words bring of the person's own. */
  by: { runId: string; collectionId?: string | null; sources: readonly HeldSource[] } | null = null) {
  const settings = await requireEnabled(db, actor.space_id, input.project_id);
  const entry = await lockEntry(db, actor.space_id, input.project_id, input.entry_id);
  if (!entry || entry.audience !== "project") throw hidden();
  const done = (status: string, noteId: string | null, version: number | null, settled: readonly string[] = [entry.id]) =>
    ({ id: entry.id, project_id: input.project_id, space_id: actor.space_id, entry_id: entry.id, status, note_id: noteId, note_version: version, settled_entry_ids: [...settled] });
  if (input.decision === "apply" && entry.status === "applied" && entry.suggestion_json?.id && entry.applied_note_id) return done("applied", entry.applied_note_id, entry.applied_version);
  const restoring = input.decision === "apply" && entry.status === "discarded" && entry.review_reason === "task_state";
  if (entry.status !== "needs_review" && entry.status !== "unplaced" && !restoring) throw conflict("This entry is not waiting for review");
  // The stored audience may be stale: the entry's source is asked again now, before either decision. One that no
  // longer admits the Project goes back to its owner, unwritten and not discarded — nobody else decides about
  // what is now only theirs (a result, not an error, so the narrowing is kept).
  const verdicts = await entryVerdicts(db, actor.space_id, input.project_id, [entry]);
  if (!verdicts.get(entry.id)!.admitted) {
    if (restoring) throw conflict("The source of this entry is no longer available to the Project");
    await narrowRevokedEntries(db, actor.space_id, [entry.id], verdicts);
    return done(entry.owner_user_id ? "pending" : "discarded", null, null);
  }
  const intact = !entry.suggestion_json || await suggestionIntact(db, actor.space_id, input.project_id, entry.suggestion_json);
  if (input.decision === "discard") {
    const settled = intact ? await lockSharedSuggestion(db, actor.space_id, input.project_id, entry) : [entry.id];
    await db.query(`UPDATE project_work_doc_entries SET status='discarded', review_reason=NULL, decided_by_user_id=$3, decided_at=now(), updated_at=now() WHERE space_id=$1 AND id=ANY($2::varchar[])`, [actor.space_id, settled, userId]);
    return done("discarded", null, null, settled);
  }
  // A suggestion is model text written from every entry of its operation: when any of them lost the Project,
  // changed or left, the text is withdrawn from all of them and nothing is written; the person decides again.
  if (!intact) {
    await withdrawSuggestion(db, actor.space_id, input.project_id, entry);
    return done(entry.status, null, null);
  }
  const settled = await lockSharedSuggestion(db, actor.space_id, input.project_id, entry);
  const suggestion = entry.suggestion_json;
  const replacing = (input.mode ?? "append") === "replace";
  const expected = replacing && !input.target ? suggestion?.block_hashes : undefined;
  if (replacing && (!suggestion?.note_id || !expected || !Object.keys(expected).length)) throw invalid("This suggestion names no passage to replace; apply it as an addition");
  const text = input.text ?? suggestion?.text ?? (entry.detail && entry.source_kind !== "shared" ? `${entry.summary}\n\n${entry.detail}` : entry.summary);
  // Words resting on one person's own content are held for them wherever they are written (`documentSources.ts`).
  const rows = (await db.query<WorkDocEntryRow>(`SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e WHERE e.space_id=$1 AND e.id=ANY($2::varchar[])`, [actor.space_id, settled])).rows;
  const own = mergeSources([...(by?.sources ?? []), ...[...(await entryVerdicts(db, actor.space_id, input.project_id, rows)).values()].flatMap(verdict => verdict.sources)]);
  const { noteId, version } = await withNoteWrites(db, async scope => {
    const sets = await loadSets(db, settings);
    const chosen = input.target;
    const at = chosen && "note_id" in chosen ? chosen.note_id : chosen ? null : suggestion?.note_id ?? null;
    // The directory the chosen document lies in, else the one the item proposed.
    const lies = at ? (await listWorkDocuments(db, actor.space_id, input.project_id, "all")).find(doc => doc.note_id === at)?.collection_id : by?.collectionId ?? suggestion?.collection_id;
    const placer = await WorkDocsPlacer.open(scope, sets.find(set => set.id === (lies ?? null)) ?? sets[0]!, by?.runId ?? null);
    if (chosen && "note_id" in chosen && !placer.active(chosen.note_id)) throw invalid("Choose one of the Project's current work documents");
    const wish = !chosen ? { noteId: suggestion?.note_id ?? null, title: suggestion?.new_title ?? null, group: suggestion?.group ?? null, section: suggestion?.section ?? null }
      : "note_id" in chosen ? { noteId: chosen.note_id, title: null, group: null, section: chosen.section ?? (chosen.note_id === suggestion?.note_id ? suggestion.section ?? null : null) }
        : { noteId: null, title: chosen.new_document_title, byPerson: true, group: chosen.group_number ?? null, section: suggestion?.section ?? null };
    // A named document not every Project reader can read is said so, never quietly swapped for another.
    if (wish.noteId && placer.active(wish.noteId) && !placer.writable.has(wish.noteId)) throw conflict("Not every Project reader can read that document; move the text yourself");
    if (replacing && !placer.active(wish.noteId)) throw conflict("The passage changed since this suggestion; edit the document by hand");
    // A document the person chose is written as they say; any other is one kept as these words are.
    if (!chosen || !("note_id" in chosen)) placer.rests = own;
    const place = await placer.place({ ...wish, stage: null, positioning: null }, [entry]);
    // The person writes as themself: their own note write reach.
    await new PgKnowledgeRepository(db).requireNoteWriteReach({ spaceId: actor.space_id, userId }, place.noteId);
    // A lead's synthesis is kept up as one text (`leads.ts`), so it takes no source line.
    const synthesis = replacing && suggestion?.lead_summary === place.noteId;
    const blocks = [...await workDocBlocks(db, actor.space_id, input.project_id, text), ...(synthesis ? [] : [pm.paragraph(`来源：人工确认 · ${publicSource(entry).occurred_at.slice(0, 10)}`)])];
    let written: number;
    if (replacing) {
      const result = await replaceBlocks(scope, { spaceId: actor.space_id, noteId: place.noteId, expected: expected!, blocks, runId: null, userId });
      if (result.outcome !== "written") throw conflict("The passage changed since this suggestion; edit the document by hand");
      written = result.version;
      if (synthesis) await settleSummary(db, actor.space_id, place.noteId, result.blockIds, text === suggestion.text);
    } else {
      written = (await appendToSection(scope, { spaceId: actor.space_id, noteId: place.noteId, section: place.section, blocks, runId: null, userId })).version;
    }
    await holdDocuments(db, { spaceId: actor.space_id, projectId: input.project_id, noteIds: [place.noteId], sources: own });
    if (placer.created || own.length) await placer.finish();
    return { noteId: place.noteId, version: written };
  });
  await db.query(
    `UPDATE project_work_doc_entries SET status='applied', review_reason=NULL, applied_note_id=$3, applied_version=$4, decided_by_user_id=$5, decided_at=now(), updated_at=now() WHERE space_id=$1 AND id=ANY($2::varchar[])`,
    [actor.space_id, settled, noteId, version, userId],
  );
  return done("applied", noteId, version, settled);
}

type DeprecateInput = ProjectInput & { note_id: string };

/** A person files a document among the deprecated ones (`restructure.ts`). */
async function deprecateByPerson(db: Queryable, input: DeprecateInput, actor: OperationActor, userId: string) {
  const settings = await requireEnabled(db, actor.space_id, input.project_id);
  const doc = (await listWorkDocuments(db, actor.space_id, input.project_id, "all")).find(item => item.note_id === input.note_id);
  if (!doc) throw hidden();
  await new PgKnowledgeRepository(db).requireNoteWriteReach({ spaceId: actor.space_id, userId }, doc.note_id);
  const set = (await loadSets(db, settings)).find(item => item.id === doc.collection_id)!;
  return withNoteWrites(db, async scope => {
    const done = await deprecateDocument(scope, { spaceId: actor.space_id, projectId: input.project_id, runId: null, userId, source: "user_edit" }, set, doc);
    if (!done.ok) throw conflict(done.reason === "document_required" ? "A required document cannot be deprecated" : "This document is already deprecated");
    await syncNavigation(scope, set, { runId: null });
    return { id: doc.note_id, project_id: input.project_id, space_id: actor.space_id, note_id: doc.note_id, slot_code: done.slot, title: done.title };
  });
}

/** Every list the system keeps in the Project's documents, as things stand now. The caller holds the setting row. */
const refreshNavigation = (db: Queryable, spaceId: string, projectId: string) => withNoteWrites(db, async scope => {
  for (const set of (await loadSets(db, (await loadWorkDocSettings(db, spaceId, projectId))!)).reverse()) await syncNavigation(scope, set, { runId: null });
});

type ReleaseInput = ProjectInput & { note_ids?: string[]; confirm: true };

/** Its owner lets the Project read documents held for resting on their own content (`documentSources.ts`): those named, or all. */
async function releaseHeld(db: Queryable, input: ReleaseInput, actor: OperationActor, userId: string) {
  if (input.confirm !== true) throw invalid("Opening these documents needs the owner's confirmation");
  const settings = await loadWorkDocSettings(db, actor.space_id, input.project_id, { lock: "update" });
  if (!settings) throw hidden();
  const opened = await releaseDocuments(db, { spaceId: actor.space_id, projectId: input.project_id, ownerUserId: userId, ...(input.note_ids ? { noteIds: input.note_ids } : {}) });
  if (!input.note_ids) await releaseNames(db, await loadSets(db, settings), userId);
  // The lists everybody reads name them from now on, and what a directory lacks for everybody is made by the upkeep.
  await refreshNavigation(db, actor.space_id, input.project_id);
  await requestUpkeep(db, actor.space_id, input.project_id);
  return { id: input.project_id, project_id: input.project_id, space_id: actor.space_id, released: opened.length };
}

async function liftMark(db: Queryable, input: ProjectInput & { mark_id: string }, actor: OperationActor, userId: string) {
  await loadWorkDocSettings(db, actor.space_id, input.project_id, { lock: true });
  if (!await liftConfidentialMark(db, actor.space_id, input.project_id, userId, input.mark_id)) throw hidden();
  return { id: input.mark_id, project_id: input.project_id, space_id: actor.space_id, mark_id: input.mark_id };
}

export function projectWorkDocsRegistrations(definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>): OperationRegistration[] {
  return [
    writerCommand<SettingsInput>(mustDefine(definitions, "project.work_docs.settings.update"), updateSettings),
    writerCommand<ProjectInput>(mustDefine(definitions, "project.work_docs.structure.ensure"), (db, input, actor) => requestStructure(db, input, actor)),
    writerCommand<ProjectInput>(mustDefine(definitions, "project.work_docs.consolidate"), consolidateNow, { successStatus: 202 }),
    writerCommand<BackfillInput>(mustDefine(definitions, "project.work_docs.backfill.request"), requestBackfill, { successStatus: 202 }),
    writerCommand<BackfillRef>(mustDefine(definitions, "project.work_docs.backfill.cancel"), cancelBackfill),
    writerCommand<BackfillRef>(mustDefine(definitions, "project.work_docs.backfill.resume"), resumeBackfill, { successStatus: 202 }),
    writerCommand<ShareInput>(mustDefine(definitions, "project.work_docs.entry.share"), shareEntry),
    writerCommand<ResolveInput>(mustDefine(definitions, "project.work_docs.entry.resolve"), resolveEntry),
    writerCommand<DeprecateInput>(mustDefine(definitions, "project.work_docs.document.deprecate"), deprecateByPerson),
    ownContentCommand<ReleaseInput>(mustDefine(definitions, "project.work_docs.document.release"), releaseHeld),
    ownContentCommand<ProjectInput & { mark_id: string }>(mustDefine(definitions, "project.work_docs.confidential.lift"), liftMark),
  ];
}
