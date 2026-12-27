import { randomUUID } from "node:crypto";
import { WORK_DOC_CLOSING_CONDITIONS, type WorkDocEntryKind, type WorkDocExecutorProblem } from "@rainver/protocol";
import { HttpError, objectValue, optionalString, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { PgRunRepository, RunCreateValidationError, type RunRecord } from "../runs/repository.js";
import { canonicalRunOutput } from "../runs/orchestrationResults.js";
import { enqueueProviderTaskRunJob, providerTaskRunPreparers } from "../runs/providerTaskRunHandler.js";
import { BoundedProviderTaskError } from "../runs/boundedProviderTaskRun.js";
import { withRunTerminalOwner } from "../systemActions/operations/proposalTransitions.js";
import { lockCurrentJobClaim } from "../jobs/effectAuthority.js";
import type { JobEnvelopeForHandler } from "../jobs/handlerRegistry.js";
import { readSpaceRetrievalSettings } from "../retrieval/settings.js";
import { projectReaderIds } from "../projects/access.js";
import { carryTaskLinks, taskLinkRenderer, workDocBlocks } from "./taskReferences.js";
import { withNoteWrites, type NoteWriteScope } from "../knowledge/noteWriter.js";
import { pmBlockText } from "../knowledge/noteDocument.js";
import {
  CONFIDENCE_THRESHOLD, CONTINUATION_SECTION, DIRECTORIES_SECTION, FRAME_SECTIONS, GOAL_SECTION, GROUP_MAP_SECTION, GUIDE_SECTION, HISTORY_SECTION, INDEX_SECTION, METHOD_RELEASE, OVERVIEW_SECTION, currentOpenGroup,
  methodPromptRules, nextGroupNumber, slotKind,
} from "./method/betterNotesMethod.js";
import { queueWorkDocsAgentRun, type WorkDocsOutputContract } from "./agentRun.js";
import type { FrozenJobAuthority } from "./agentRunContract.js";
import { resolveWorkDocsExecution, type WorkDocsExecution } from "./executor.js";
import { loadWorkDocSettings, WORK_DOCS_PROVIDER_TASK, type WorkDocSettingsRow } from "./settings.js";
import {
  appendToSection, blockHashes, blockIdOf, documentOutline, documentText, headingLevel, documentsReadableByAll, listAgentWorkDocuments, mergeSystemBlocks, replaceBlocks, updatableSystemBlock,
  type SystemBlocks, type WorkDocRow,
} from "./documents.js";
import { lockProjectMailConsents } from "../sources/gmail/gmailProjectResults.js";
import { atPlace, inPlace } from "./places.js";
import { groupsFor, holdDocuments, mergeSources, soleReader, unreleasedSources } from "./documentSources.js";
import { leadView, leadsDue, recordGists, retireTables, writeSummaries, type LeadAnswer, type LeadBases } from "./leads.js";
import { lookedUpReleased, outdatedContinuation } from "./liveProgress.js";
import { ensureStructure, syncNavigation } from "./navigation.js";
import { lostInRewording } from "./reword.js";
import { deprecateDocument, mergeDocuments, openDirectory, renameDocument, splitDocument, type ChangeContext } from "./restructure.js";
import { loadSets, projectGoal } from "./sets.js";
import { sourceLine, tidySources } from "./sources.js";
import { markUnplaced, relatedUnplaced, returnUnplaced, wasUnplaced } from "./unplaced.js";
import { executionIdentity, sameIdentity } from "./executionIdentity.js";
import { PASSING_PROBLEMS, RULES_CHANGED, clearRecovery, recoveryPlan, scheduleCheck, waitingEntries } from "./recovery.js";
import { WorkDocsPlacer, type Destination, type GroupChange, type PlacementWish } from "./placement.js";
import { ENTRY_COLUMNS, INTERNAL_REVIEW_SQL, KIND_LABELS, publicContent, publicSource, type WorkDocEntryRow } from "./entries.js";
import {
  CONSOLIDATION_CAPABILITY, MAX_ENTRY_ATTEMPTS, retryAfterSql, WORK_DOCS_DEADLINE_SECONDS, activeJob, authorizeWorkDocsAttempt, entriesWithRevokedSource, entryVerdicts, entryFingerprint,
  enqueueWorkDocsReconcile, finishJob, frozenAuthority, lockWorkDocsAuthority, narrowRevokedEntries, recordDeferredTrigger, releaseJobClaim, settleWorkDocsJob, watchWorkDocsRun,
  workDocsEgressPolicy, type DeferredTrigger, type FrozenProviderAuthority, type WorkDocsRunFacts,
} from "./jobAuthority.js";

export { BACKFILL_CAPABILITY, CONSOLIDATION_CAPABILITY, JOB_COLUMNS, MAX_ENTRY_ATTEMPTS, WORK_DOCS_CAPABILITIES, activeJob, finishJob, releaseJobClaim, settleWorkDocsJob } from "./jobAuthority.js";
export type { WorkDocJobRow } from "./jobAuthority.js";

export const MAX_CLAIMED_ENTRIES = 40;
/** After a failed organisation, automatic triggers wait this long; a person's request does not. */
export const FAILURE_COOLDOWN_MS = 10 * 60 * 1000;
/** Pending Project entries that start an organisation even without a key change. */
export const PENDING_TRIGGER_COUNT = 5;

export type AdmitOutcome = "queued" | "nothing_pending" | "already_active" | "deferred" | WorkDocExecutorProblem | "disabled" | "cooling_down" | "not_writer" | "project_inactive";

/** A failure on what organised before somebody changed the choice holds nothing back. */
async function coolingDown(db: Queryable, { space_id: spaceId, project_id: projectId, automation_since: since }: WorkDocSettingsRow): Promise<boolean> {
  const last = (await db.query<{ status: string; finished_at: Date | null }>(
    `SELECT status, finished_at FROM project_work_doc_jobs WHERE space_id=$1 AND project_id=$2 AND kind='consolidate' AND finished_at IS NOT NULL AND error_code IS DISTINCT FROM '${RULES_CHANGED}'
        AND ($3::timestamptz IS NULL OR created_at >= $3::timestamptz)
      ORDER BY finished_at DESC LIMIT 1`, [spaceId, projectId, since],
  )).rows[0];
  return last?.status === "failed" && last.finished_at !== null && Date.now() - new Date(last.finished_at).getTime() < FAILURE_COOLDOWN_MS;
}

/**
 * The common gate of both background jobs, in the module's lock order: the
 * Project active and written by the requester, then the setting row on, the
 * saved choice of provider or Agent available to that requester, and no job
 * active. A choice that is not available is stated; nothing is claimed and
 * nothing else is tried. A job whose Run already ended without settling it (a
 * lost reconcile nudge) is settled here; an Agent's result still to be applied
 * is handed to the reconciler, and the job is active until then.
 */
export async function admitWorkDocsJob(db: Queryable, input: { spaceId: string; projectId: string; requesterUserId: string }): Promise<
  { ok: true; settings: WorkDocSettingsRow; execution: WorkDocsExecution } | { ok: false; outcome: AdmitOutcome; activeJobId?: string }
> {
  const authority = await lockWorkDocsAuthority(db, input.spaceId, input.projectId, input.requesterUserId);
  if (authority === "project_inactive") return { ok: false, outcome: "project_inactive" };
  const settings = await loadWorkDocSettings(db, input.spaceId, input.projectId, { lock: "update" });
  if (!settings) throw new HttpError(404, "Project not found");
  if (!settings.enabled) return { ok: false, outcome: "disabled" };
  if (authority === "not_writer") return { ok: false, outcome: "not_writer" };
  const resolved = await resolveWorkDocsExecution(db, settings, input.requesterUserId, { lock: true });
  if (!resolved.ok) return { ok: false, outcome: resolved.problem };
  const active = await activeJob(db, input.spaceId, input.projectId);
  const settled = active ? await settleWorkDocsJob(db, input.spaceId, active.id) : null;
  if (active && (settled === "active" || settled === "result_ready")) {
    if (settled === "result_ready") await enqueueWorkDocsReconcile(db, input.spaceId, active.requested_by_user_id, active.run_id!);
    return { ok: false, outcome: "already_active", activeJobId: active.id };
  }
  return { ok: true, settings, execution: resolved.execution };
}

const nullable = <T>(schema: T) => ({ anyOf: [schema, { type: "null" }] }) as const;
const shortId = { type: "string", maxLength: 36 } as const;
const idList = (minItems: number, maxItems: number) => ({ type: "array", items: shortId, minItems, maxItems }) as const;
const confidence = { type: "number", minimum: 0, maximum: 1 } as const;
const groupRef = { type: "integer", minimum: 1, maximum: 99 } as const;

const OPERATION_SCHEMA = {
  type: "object",
  properties: {
    type: { type: "string", enum: ["append", "update", "confirm", "skip"] },
    entry_ids: idList(1, MAX_CLAIMED_ENTRIES),
    document_id: nullable(shortId),
    block_ids: idList(0, 12),
    /** The set a new document goes to: null for the main one. */
    collection_id: nullable(shortId),
    new_document_title: nullable({ type: "string", maxLength: 200 }),
    new_document_stage: nullable({ type: "string", enum: ["current", "new"] }),
    new_document_group: nullable(groupRef),
    new_document_positioning: nullable({ type: "string", maxLength: 300 }),
    new_document_usage: nullable({ type: "string", maxLength: 300 }),
    section: nullable({ type: "string", maxLength: 80 }),
    markdown: nullable({ type: "string", maxLength: 4000 }),
    question: nullable({ type: "string", maxLength: 600 }),
    affects_next: { type: "boolean" },
    dropped_task_ids: idList(0, 20),
    confidence,
  },
  required: ["type", "entry_ids", "document_id", "block_ids", "collection_id", "new_document_title", "new_document_stage", "new_document_group", "new_document_positioning", "new_document_usage", "section", "markdown", "question", "affects_next", "dropped_task_ids", "confidence"],
  additionalProperties: false,
} as const;

const CONDITION_SCHEMA = {
  type: "object", properties: { met: { type: "boolean" }, evidence: { type: "string", maxLength: 400 } }, required: ["met", "evidence"], additionalProperties: false,
} as const;

/** A condition with the passages or records that show it, for the server to look up (`restructure.ts`). */
const GROUNDED_SCHEMA = { ...CONDITION_SCHEMA, properties: { ...CONDITION_SCHEMA.properties, refs: idList(0, 20) }, required: ["met", "evidence", "refs"] } as const;

/** A new group, with the grounds the server checks (`WorkDocsPlacer.considerGroupChange`); it opens only where its evidence lands. */
const GROUP_CHANGE_SCHEMA = {
  type: "object",
  properties: {
    collection_id: nullable(shortId),
    kind: { type: "string", enum: ["advance", "parallel"] },
    title: { type: "string", maxLength: 80 },
    basis: nullable({ type: "string", enum: ["process", "content"] }),
    mode: nullable({ type: "string", enum: ["expand", "summarise"] }),
    depends_on: { type: "array", items: groupRef, minItems: 0, maxItems: 8 },
    closes: nullable(groupRef),
    closing: nullable({
      type: "object",
      properties: { core_conclusions: CONDITION_SCHEMA, open_questions: CONDITION_SCHEMA, next_depends: CONDITION_SCHEMA, lead_ready: CONDITION_SCHEMA },
      required: ["core_conclusions", "open_questions", "next_depends", "lead_ready"], additionalProperties: false,
    }),
    reason: { type: "string", maxLength: 300 },
    entry_ids: idList(1, MAX_CLAIMED_ENTRIES),
    confidence,
  },
  required: ["collection_id", "kind", "title", "basis", "mode", "depends_on", "closes", "closing", "reason", "entry_ids", "confidence"],
  additionalProperties: false,
} as const;

/** One line on what a document of a group says now, for the group lead's overview. */
const GIST_SCHEMA = {
  type: "object",
  properties: { document_id: nullable(shortId), new_document_title: nullable({ type: "string", maxLength: 200 }), text: { type: "string", maxLength: 300 } },
  required: ["document_id", "new_document_title", "text"], additionalProperties: false,
} as const;

/** What a group's documents say together, for its lead. */
const GROUP_SUMMARY_SCHEMA = {
  type: "object", properties: { collection_id: nullable(shortId), group: groupRef, markdown: { type: "string", maxLength: 2000 } }, required: ["collection_id", "group", "markdown"], additionalProperties: false,
} as const;

/** A paragraph of the continuation point looked at again after its change landed; null text keeps it as it is. */
const REFRESHED_SCHEMA = {
  type: "object",
  properties: { block_ids: idList(1, 20), markdown: nullable({ type: "string", maxLength: 4000 }) },
  required: ["block_ids", "markdown"], additionalProperties: false,
} as const;

/** Tidying documents as a whole. The server moves the words itself; none pass through the answer. */
const DOCUMENT_CHANGE_SCHEMA = {
  type: "object",
  properties: {
    type: { type: "string", enum: ["rename", "merge", "split", "deprecate"] },
    document_id: shortId, into_document_id: nullable(shortId), new_document_title: nullable({ type: "string", maxLength: 200 }), block_ids: idList(0, 100),
    reason: { type: "string", maxLength: 300 }, confidence,
  },
  required: ["type", "document_id", "into_document_id", "new_document_title", "block_ids", "reason", "confidence"], additionalProperties: false,
} as const;

/** A directory of its own for work that outgrew the main one; the server checks what it can of each condition (`openDirectory`). */
const NEW_COLLECTION_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", maxLength: 40 }, goal: { type: "string", maxLength: 400 }, acceptance: { type: "string", maxLength: 400 },
    own_goal: GROUNDED_SCHEMA, sustained: GROUNDED_SCHEMA, outgrown: GROUNDED_SCHEMA,
    // Which later passage builds on which earlier one.
    rests_on: { type: "array", minItems: 0, maxItems: 20, items: { type: "object", properties: { ref: shortId, on_ref: shortId }, required: ["ref", "on_ref"], additionalProperties: false } },
    documents: { type: "array", minItems: 1, maxItems: 9, items: { type: "object", properties: { document_id: shortId, overview: { type: "string", maxLength: 600 } }, required: ["document_id", "overview"], additionalProperties: false } },
    confidence,
  },
  required: ["name", "goal", "acceptance", "own_goal", "sustained", "outgrown", "rests_on", "documents", "confidence"], additionalProperties: false,
} as const;

export const CONSOLIDATION_OUTPUT_CONTRACT = {
  type: "json_schema",
  schema_id: "project.work_docs.consolidation.v7",
  strict: true,
  stage: "project_work_docs_consolidate",
  schema: {
    type: "object",
    properties: {
      group_change: nullable(GROUP_CHANGE_SCHEMA), operations: { type: "array", minItems: 0, maxItems: 20, items: OPERATION_SCHEMA },
      gists: { type: "array", minItems: 0, maxItems: 40, items: GIST_SCHEMA }, group_summaries: { type: "array", minItems: 0, maxItems: 5, items: GROUP_SUMMARY_SCHEMA },
      refreshed: { type: "array", minItems: 0, maxItems: 20, items: REFRESHED_SCHEMA },
      document_changes: { type: "array", minItems: 0, maxItems: 5, items: DOCUMENT_CHANGE_SCHEMA }, new_collection: nullable(NEW_COLLECTION_SCHEMA),
    },
    required: ["group_change", "operations", "gists", "group_summaries", "refreshed", "document_changes", "new_collection"],
    additionalProperties: false,
  },
} as const;

/** What the release before answered with: a stage change without grounds, and suggestions put to a person. */
const V6 = (() => {
  const { collection_id: _set, new_document_usage: _usage, affects_next: _affects, ...kept } = OPERATION_SCHEMA.properties;
  const operation = { type: "object", properties: { ...kept, type: { type: "string", enum: ["append", "update", "suggest", "confirm", "skip"] }, block_ids: idList(0, 8), suggestion: nullable({ type: "string", maxLength: 4000 }) },
    required: ["type", "entry_ids", "document_id", "block_ids", "new_document_title", "new_document_stage", "new_document_group", "new_document_positioning", "section", "markdown", "suggestion", "question", "dropped_task_ids", "confidence"], additionalProperties: false } as const;
  const stage = { type: "object", properties: { title: { type: "string", maxLength: 80 }, reason: { type: "string", maxLength: 300 }, entry_ids: idList(1, MAX_CLAIMED_ENTRIES), confidence }, required: ["title", "reason", "entry_ids", "confidence"], additionalProperties: false } as const;
  const summary = { type: "object", properties: { group: groupRef, markdown: { type: "string", maxLength: 2000 } }, required: ["group", "markdown"], additionalProperties: false } as const;
  return { stage_change: nullable(stage), operations: { type: "array", minItems: 0, maxItems: 20, items: operation },
    gists: { type: "array", minItems: 0, maxItems: 40, items: GIST_SCHEMA }, group_summaries: { type: "array", minItems: 0, maxItems: 5, items: summary }, refreshed: { type: "array", minItems: 0, maxItems: 20, items: REFRESHED_SCHEMA } } as const;
})();
/**
 * What an Agent's Run answers with, by the contract it was queued under. What
 * one of an earlier release organised still counts; the stage change it may
 * report does not, for it says nothing of the four conditions.
 */
export const CONSOLIDATION_ANSWER_CONTRACTS: readonly WorkDocsOutputContract[] = [CONSOLIDATION_OUTPUT_CONTRACT, {
  schema_id: "project.work_docs.consolidation.v6",
  schema: { type: "object", properties: V6, required: ["stage_change", "operations", "gists", "group_summaries", "refreshed"], additionalProperties: false },
}, {
  schema_id: "project.work_docs.consolidation.v5",
  schema: { type: "object", properties: { stage_change: V6.stage_change, operations: V6.operations }, required: ["stage_change", "operations"], additionalProperties: false },
}];

/** The batch every organisation freezes, whoever executes it. */
export interface FrozenConsolidation extends FrozenJobAuthority {
  /** Each claimed entry with the fingerprint of what it said when it was frozen. */
  entries: Array<{ id: string; fingerprint: string }>;
  document_ids: string[];
  /** This pass reads one person's own content: every document it writes is held for them. */
  own?: true;
  /** What each document of a group said (`leads.ts`). Absent on a Run queued before leads were kept. */
  lead_bases?: LeadBases;
  /** What each block offered for rewording said, by block id: one changed since is left as it is. */
  block_hashes?: Record<string, string>;
  /** The continuation paragraphs offered for another look, with the landed changes they were offered for. */
  needs_review?: Array<{ block_ids: string[]; change_ids: string[] }>;
}

export function frozenConsolidation<A extends FrozenJobAuthority>(authority: A | null, raw: Record<string, unknown>): (A & FrozenConsolidation) | null {
  return authority && Array.isArray(raw.entries) && Array.isArray(raw.document_ids)
    ? { ...authority, entries: raw.entries, document_ids: raw.document_ids } as A & FrozenConsolidation : null;
}

type ConsolidationTrigger =
  | { kind: "manual" }
  | { kind: "key_change"; runId: string }
  | { kind: "follow_up"; parentRunId: string }
  | { kind: "deferred_request" }
  /** The documents themselves are behind their own content (`upkeep.ts`): an organisation that may have no records at all. */
  | { kind: "upkeep"; parentRunId: string | null }
  /** The Project's own plan come due (`recovery.ts`): as the turn it continues, or as the person whose request or change it carries out. */
  | { kind: "recovery"; parentRunId: string | null };

/**
 * Entries an earlier release handed to a person for a reason only the system
 * could fix (a refused title or group, a failed job, an answer that named no
 * document, a bare "Task state"), and changes it left for a person to confirm,
 * wait for the organiser again, from a fresh count. A real question becomes an
 * unplaced record: nobody has to work through a list.
 */
export async function recoverInternalReviews(db: Queryable, spaceId: string, projectId: string): Promise<number> {
  const recovered = (await db.query(
    `UPDATE project_work_doc_entries e SET status='pending', review_reason=NULL, suggestion_json=NULL, attempt_count=0, retry_after=NULL, updated_at=now()
      WHERE e.space_id=$1 AND e.project_id=$2 AND ${INTERNAL_REVIEW_SQL}`, [spaceId, projectId],
  )).rowCount ?? 0;
  const asked = (await db.query(
    `UPDATE project_work_doc_entries SET status='unplaced', updated_at=now(),
            suggestion_json=CASE WHEN suggestion_json IS NULL THEN NULL ELSE suggestion_json || '{"kind":"unplaced","affects_next":false}'::jsonb END
      WHERE space_id=$1 AND project_id=$2 AND audience='project' AND status='needs_review' AND review_reason='low_confidence'`, [spaceId, projectId],
  )).rowCount ?? 0;
  return recovered + asked;
}

const occurredAt = (entry: Pick<WorkDocEntryRow, "source_kind" | "source_session_id" | "source_message_id" | "source_occurred_at" | "created_at">) => Date.parse(publicSource(entry).occurred_at);

/** When what each organised block says was said: the latest of the entries it was written from. */
async function blockDates(db: Queryable, spaceId: string, projectId: string, registries: readonly SystemBlocks[]): Promise<(entryIds: readonly string[]) => string | null> {
  const ids = [...new Set(registries.flatMap(registry => Object.values(registry).flatMap(record => record.entry_ids)))];
  if (!ids.length) return () => null;
  const rows = (await db.query<WorkDocEntryRow>(`SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e WHERE e.space_id=$1 AND e.project_id=$2 AND e.id=ANY($3::varchar[])`, [spaceId, projectId, ids])).rows;
  const dates = new Map(rows.map(row => [row.id, publicSource(row).occurred_at]));
  return entryIds => entryIds.map(id => dates.get(id)).filter((at): at is string => Boolean(at)).sort().at(-1) ?? null;
}

/** The lists the system keeps: the documents themselves are given, and a list may name one this pass is not to know. */
const NAVIGATION_SECTIONS: ReadonlySet<string> = new Set([INDEX_SECTION, GROUP_MAP_SECTION, GUIDE_SECTION, OVERVIEW_SECTION, DIRECTORIES_SECTION]);

/** What waits is taken up once the chosen model or Agent can be used again, unless a plan already sees to it. */
async function planForExecutor(db: Queryable, input: { spaceId: string; projectId: string; requesterUserId: string }, parentRunId: string | null): Promise<void> {
  const settings = (await loadWorkDocSettings(db, input.spaceId, input.projectId))!;
  const identity = await executionIdentity(db, settings);
  // A plan for another account or model would only stop: this request is a permission of its own for the present one.
  const planned = recoveryPlan(settings);
  if (!identity || (planned && sameIdentity(planned.identity, identity)) || !(await waitingEntries(db, settings)).any) return;
  await scheduleCheck(db, input.spaceId, input.projectId, { user_id: input.requesterUserId, parent_run_id: parentRunId, identity, checks: 0 });
}

/**
 * Admits one background organisation in the caller's transaction: claims
 * pending Project entries, freezes the method, the explicit provider or Agent, the
 * outline of the documents every Project reader may read (no other document
 * is named) and the entries on a queued private Run (a ProviderTask, or a closed
 * managed Agent Run), and enqueues it. A person's request (`manual`, or one they made while another job ran) is
 * that person's own Run; an automatic one is a child of the turn or job that
 * caused it, so credential spend and every origin gate answer as that turn.
 * While another job runs, the request is kept on it (`deferred`) and started
 * when it ends. While the chosen model or Agent is only unavailable, it is kept
 * as the Project's plan (`recovery.ts`), which looks again by itself. A queued
 * organisation takes the place of any plan made before it.
 */
export async function admitConsolidation(db: Queryable, input: {
  spaceId: string; projectId: string; requesterUserId: string; trigger: ConsolidationTrigger;
}): Promise<{ outcome: AdmitOutcome; jobId: string | null; runId: string | null }> {
  const none = { jobId: null, runId: null };
  const parentRunId = input.trigger.kind === "key_change" ? input.trigger.runId : input.trigger.kind === "follow_up" || input.trigger.kind === "recovery" || input.trigger.kind === "upkeep" ? input.trigger.parentRunId : null;
  const gate = await admitWorkDocsJob(db, input);
  if (!gate.ok) {
    if (gate.outcome === "already_active" && gate.activeJobId && input.trigger.kind !== "follow_up" && input.trigger.kind !== "upkeep" && !(input.trigger.kind === "recovery" && input.trigger.parentRunId)) {
      const identity = await executionIdentity(db, (await loadWorkDocSettings(db, input.spaceId, input.projectId))!);
      const deferred: DeferredTrigger = input.trigger.kind === "key_change"
        ? { kind: "run", run_id: input.trigger.runId, user_id: input.requesterUserId, identity }
        : { kind: "person", user_id: input.requesterUserId, identity };
      await recordDeferredTrigger(db, input.spaceId, gate.activeJobId, deferred);
      return { outcome: "deferred", ...none };
    }
    if (PASSING_PROBLEMS.has(gate.outcome) && input.trigger.kind !== "recovery" && input.trigger.kind !== "upkeep") await planForExecutor(db, input, parentRunId);
    return { outcome: gate.outcome, ...none };
  }
  const automatic = input.trigger.kind === "key_change" || input.trigger.kind === "follow_up" || input.trigger.kind === "upkeep" || (input.trigger.kind === "recovery" && parentRunId !== null);
  if (automatic && await coolingDown(db, gate.settings)) return { outcome: "cooling_down", ...none };
  await recoverInternalReviews(db, input.spaceId, input.projectId);
  // An automatic path never reaches back before the Project's history boundary: only a backfill or a share does.
  const candidates = (await db.query<WorkDocEntryRow>(
    `SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e
      WHERE e.space_id=$1 AND e.project_id=$2 AND e.audience='project' AND e.status='pending'
        AND (NOT $4 OR e.source_kind <> 'conversation' OR e.source_occurred_at >= $5::timestamptz)
        AND (NOT $4 OR e.retry_after IS NULL OR e.retry_after <= now())
      ORDER BY e.attempt_count ASC, e.created_at ASC LIMIT $3 FOR UPDATE SKIP LOCKED`,
    [input.spaceId, input.projectId, MAX_CLAIMED_ENTRIES, automatic, gate.settings.history_boundary_at],
  )).rows;
  // A source that no longer admits the Project narrows its entries back to their owner, unsent.
  const verdicts = await entryVerdicts(db, input.spaceId, input.projectId, candidates);
  const revoked = candidates.filter(entry => !verdicts.get(entry.id)!.admitted).map(entry => entry.id);
  await narrowRevokedEntries(db, input.spaceId, revoked, verdicts);
  const admitted = candidates.filter(entry => !revoked.includes(entry.id));
  // What rests on one person's own content is organised apart from the rest, which never reads it: the two do not run together (`documentSources.ts`).
  const common = admitted.filter(entry => !verdicts.get(entry.id)!.sources.length);
  const fresh = common.length ? common : admitted;
  // Records that had no certain home are judged again only beside new ones that bear on them.
  const related = await relatedUnplaced(db, input.spaceId, input.projectId, fresh);
  const relatedVerdicts = common.length ? await entryVerdicts(db, input.spaceId, input.projectId, related) : null;
  const undecided = related.filter(entry => !relatedVerdicts?.get(entry.id)!.sources.length);
  const claimed = [...fresh, ...undecided];
  const nothing = async () => {
    // Asked for by a person and nothing waits at all: no earlier plan or stop has anything left to say.
    if (!automatic) await clearRecovery(db, input.spaceId, input.projectId);
    return { outcome: "nothing_pending" as const, ...none };
  };
  const tending = input.trigger.kind === "manual" || input.trigger.kind === "deferred_request" || input.trigger.kind === "upkeep";
  // A Project nothing was ever recorded in gets no documents just for being looked at.
  if (!claimed.length && !(tending && gate.settings.initialized_at)) return nothing();
  await withNoteWrites(db, scope => ensureStructure(scope, gate.settings));
  const settings = (await loadWorkDocSettings(db, input.spaceId, input.projectId))!;
  const sets = await loadSets(db, settings);
  // What the documents already say brings their own navigation up to date; no model is asked for that.
  if (!claimed.length) await withNoteWrites(db, async scope => { for (const set of sets) await syncNavigation(scope, set, { runId: null, ensureLeads: true }); });
  const docs = (await listAgentWorkDocuments(db, input.spaceId, input.projectId)).filter(doc => doc.status === "active");
  const readers = await projectReaderIds(db, input.spaceId, input.projectId);
  const admissible = await documentsReadableByAll(db, input.spaceId, docs.map(doc => doc.note_id), readers, { agent: true });
  const heldIds = new Set((await unreleasedSources(db, input.spaceId, [...admissible])).keys());
  // One that gave its place to another is not read as the present state, nor written (`places.ts`).
  const seen = docs.filter(doc => admissible.has(doc.note_id) && inPlace(doc, heldIds.has(doc.note_id)));
  /** What the pass may read, and what is due in it: with one person's own content, or without any of it. */
  const passOver = (own: boolean) => {
    const outline = own ? seen : seen.filter(doc => !heldIds.has(doc.note_id));
    const view = leadView(seen, heldIds, own), due = leadsDue(view, sets);
    const lead = (docs: readonly WorkDocRow[], set: string | null, group: number) => docs.some(doc => doc.collection_id === set && doc.slot_code === `${group}0`);
    // A group whose only lead is held keeps its synthesis there; one without a lead gets it with its first synthesis.
    return { own, outline, bases: due.bases, gists: due.gists.filter(id => heldIds.has(id) === own), summaries: due.summaries.filter(item => lead(view, item.collection_id, item.group) || (!own && !lead(seen, item.collection_id, item.group))) };
  };
  let due = passOver(claimed.length > 0 && !common.length);
  const top = atPlace(seen.filter(doc => doc.collection_id === null && (due.own || !heldIds.has(doc.note_id))), "00");
  // The present position is the whole Project's: it is looked at again only without anybody's own content.
  const outdated = due.own ? [] : await outdatedContinuation(db, { spaceId: input.spaceId, projectId: input.projectId, top, readers });
  if (!claimed.length && !due.gists.length && !due.summaries.length && !outdated.length) due = passOver(true);
  const { outline } = due;
  // Links to live Tasks are part of what the organiser reads, or a rewrite of the passage would lose them.
  const render = await taskLinkRenderer(db, input.spaceId, input.projectId, outline.map(doc => doc.content_json));
  const asOf = await blockDates(db, input.spaceId, input.projectId, outline.map(doc => doc.system_blocks_json));
  if (!claimed.length && !due.gists.length && !due.summaries.length && !outdated.length) return nothing();
  const goal = await projectGoal(db, input.spaceId, input.projectId);
  const topBlocks = new Map(((top?.content_json.content as Array<Record<string, unknown>> | undefined) ?? []).map(block => [blockIdOf(block), block]));
  const jobId = randomUUID();
  const frozen: FrozenConsolidation = {
    job_id: jobId, method_release: METHOD_RELEASE, structure_version: settings.structure_version,
    entries: claimed.map(entry => ({ id: entry.id, fingerprint: entryFingerprint(entry) })), document_ids: outline.map(doc => doc.note_id),
    ...(due.own ? { own: true as const } : {}), lead_bases: due.bases, block_hashes: Object.assign({}, ...outline.map(doc => blockHashes(doc.content_json))), needs_review: outdated.map(({ block_ids, change_ids }) => ({ block_ids, change_ids })),
  };
  const instruction = JSON.stringify({
    project_goal: goal,
    // The main set has a null id; each directory of its own has its own numbers and groups.
    // One whose own `00` this pass does not read is not named, nor is what a group is called after somebody's own content.
    collections: sets.filter(set => set.id === null || outline.some(doc => doc.collection_id === set.id && doc.slot_code === "00")).map(set => ({ collection_id: set.id, name: set.name, goal: set.goal, acceptance: set.acceptance, groups: groupsFor(set.groups, due.own ? soleReader(readers) : null), current_open_group: currentOpenGroup(set.groups), can_open_group: nextGroupNumber(set.groups) !== null })),
    documents: outline.map(doc => ({ document_id: doc.note_id, collection_id: doc.collection_id, title: doc.title, slot: doc.slot_code, group: doc.group_number, chars: documentText(doc.content_json).length,
      sections: documentOutline(doc.content_json, doc.system_blocks_json, render, undefined, asOf, section => !rewordable(doc, section)).filter(item => !NAVIGATION_SECTIONS.has(item.section)) })),
    gists_due: due.gists, summaries_due: due.summaries,
    needs_review: outdated.map(item => ({ block_ids: item.block_ids, text: item.block_ids.map(id => pmBlockText(render(topBlocks.get(id)!))).join("\n\n"), fact: `这段所说的改动已于 ${item.landed_at.slice(0, 10)} 合入 ${item.target}` })),
    // A shared entry is only the words its owner confirmed: no private topic, detail or time reaches the model.
    entries: claimed.map(entry => ({ entry_id: entry.id, kind: entry.kind, label: KIND_LABELS[entry.kind], summary: entry.summary, ...publicContent(entry), occurred_at: publicSource(entry).occurred_at, from_history: entry.source_kind === "backfill",
      ...(entry.status === "unplaced" ? { undecided: true, earlier_question: entry.suggestion_json?.reason ?? null } : {}) })),
  });
  const run = await queueWorkDocsRun(db, gate.execution, {
    ...input, parentRunId, capability: CONSOLIDATION_CAPABILITY, frozen: { ...frozen }, batch: instruction,
    title: "Organise captured changes into the Project work documents", rules: methodPromptRules(), contract: CONSOLIDATION_OUTPUT_CONTRACT,
  });
  if (!run) return { outcome: "agent_unavailable", ...none };
  const trigger = input.trigger.kind === "manual" || input.trigger.kind === "key_change" || input.trigger.kind === "upkeep" ? input.trigger.kind : "follow_up";
  const identity = await executionIdentity(db, gate.settings);
  await db.query(
    `INSERT INTO project_work_doc_jobs (id, space_id, project_id, kind, status, run_id, requested_by_user_id, trigger, entry_count, route_hash, credential_hash, created_at)
     VALUES ($1,$2,$3,'consolidate','queued',$4,$5,$6,$7,$8,$9,clock_timestamp())`,
    [jobId, input.spaceId, input.projectId, run.id, input.requesterUserId, trigger, claimed.length, identity?.route ?? null, identity?.credential ?? null],
  );
  await clearRecovery(db, input.spaceId, input.projectId);
  await db.query(
    `UPDATE project_work_doc_entries SET status='claimed', job_id=$3, review_reason=NULL, updated_at=now() WHERE space_id=$1 AND id=ANY($2::varchar[])`,
    [input.spaceId, claimed.map(entry => entry.id), jobId],
  );
  return { outcome: "queued", jobId, runId: run.id };
}

/**
 * Queues a job's Run on exactly the chosen executor, with everything it may
 * use frozen on it. One attempt, one physical send: a failure gives the
 * entries back with an attempt counted, or is asked for again by a person; it
 * is never silently billed again. Null: the Agent cannot be given this Run
 * (nothing was written).
 */
export async function queueWorkDocsRun(db: Queryable, execution: WorkDocsExecution, input: {
  spaceId: string; projectId: string; requesterUserId: string; parentRunId: string | null; capability: string;
  frozen: FrozenJobAuthority & Record<string, unknown>; batch: string; title: string; rules: string; contract: Parameters<typeof queueWorkDocsAgentRun>[1]["contract"];
}): Promise<{ id: string } | null> {
  if (execution.kind === "agent") {
    try {
      const run = await queueWorkDocsAgentRun(db, { ...input, agent: execution.agent });
      await watchWorkDocsRun(db, input.spaceId, input.requesterUserId, run.id);
      return run;
    } catch (error) { if (error instanceof RunCreateValidationError) return null; throw error; }
  }
  const { providerId, model } = execution.provider;
  const run = await new PgRunRepository(db).createQueuedProviderTaskRun({
    space_id: input.spaceId, user_id: input.requesterUserId, trigger_origin: input.parentRunId ? "system" : "manual", run_type: "agent",
    task: WORK_DOCS_PROVIDER_TASK, prompt: input.title, instruction: input.batch,
    project_id: input.projectId, capability_id: input.capability, visibility: "private", parent_run_id: input.parentRunId,
    contract_snapshot: {
      source: { kind: "direct", id: input.projectId }, project_id: input.projectId,
      workflow_input_json: { project_work_docs: { ...input.frozen, provider_id: providerId, model } },
      route_hints_json: { owner_domain: "projectWorkDocs", stage: input.capability, provider_id: providerId, model },
    },
  });
  await enqueueProviderTaskRunJob(db, { run_id: run.id, space_id: input.spaceId, user_id: input.requesterUserId, project_id: input.projectId, max_attempts: 1 });
  await watchWorkDocsRun(db, input.spaceId, input.requesterUserId, run.id);
  return run;
}

/**
 * Whether the frozen batch still stands, as a whole: each frozen entry is still
 * this job's claimed Project entry saying exactly what was frozen, every
 * claimed entry's source still admits the Project audience, every frozen
 * document is still read in full by every Project reader, and every landed
 * change it was told of is still theirs to see. `lock` takes the
 * entries, their conversations, the work-document folder and the frozen
 * documents (`FOR UPDATE`, as the writes that follow take them) in the
 * caller's transaction (after the Project, setting, job and Run), so what was
 * checked holds until the writes commit. `revoked`: entries whose source no longer
 * admits the Project.
 */
async function frozenBatchVerdict(db: Queryable, run: WorkDocsRunFacts, frozen: FrozenConsolidation, options: { lock?: boolean; folderId?: string | null } = {}): Promise<{ ok: true } | { ok: false; reason: string; revoked: Set<string> }> {
  const rows = (await db.query<WorkDocEntryRow>(
    `SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e WHERE e.space_id=$1 AND e.job_id=$2 AND e.status='claimed'
      ORDER BY e.id${options.lock ? " FOR UPDATE" : ""}`,
    [run.space_id, frozen.job_id],
  )).rows;
  if (options.lock) {
    const sessions = [...new Set(rows.map(row => row.source_session_id).filter((id): id is string => Boolean(id)))].sort();
    if (sessions.length) await db.query(`SELECT id FROM sessions WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE`, [run.space_id, sessions]);
    // The finalizer writes these documents next (`withNoteWrites` takes each `FOR UPDATE`), so they are taken
    // `FOR UPDATE` here at once — a share lock upgraded later deadlocks against a second writer holding its own
    // share lock. Note lock order: the folder (`FOR KEY SHARE`) before its notes, notes by id.
    if (options.folderId) await db.query(`SELECT id FROM note_collections WHERE space_id=$1 AND id=$2 FOR KEY SHARE`, [run.space_id, options.folderId]);
    if (frozen.document_ids.length) await db.query(`SELECT id FROM space_objects WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR UPDATE`, [run.space_id, [...new Set(frozen.document_ids)].sort()]);
  }
  const revoked = await entriesWithRevokedSource(db, run.space_id, run.project_id, rows.filter(row => row.audience === "project"));
  const current = new Map(rows.map(row => [row.id, row]));
  if (rows.length !== frozen.entries.length || frozen.entries.some(entry => { const row = current.get(entry.id); return !row || row.audience !== "project" || entryFingerprint(row) !== entry.fingerprint; })) {
    return { ok: false, reason: "entries_changed", revoked };
  }
  if (revoked.size) return { ok: false, reason: "source_revoked", revoked };
  // It was read with a passage that somebody has since called confidential: whatever it says may rest on it.
  if ((await db.query(`SELECT 1 FROM project_work_doc_changes c JOIN runs r ON r.id=$3 AND r.space_id=c.space_id WHERE c.space_id=$1 AND c.project_id=$2 AND c.action='withdraw' AND c.created_at>=r.created_at LIMIT 1`, [run.space_id, run.project_id, run.id])).rows.length) return { ok: false, reason: "passage_withdrawn", revoked };
  const readers = await projectReaderIds(db, run.space_id, run.project_id);
  const readable = await documentsReadableByAll(db, run.space_id, frozen.document_ids, readers, { agent: true });
  if (readable.size !== new Set(frozen.document_ids).size) return { ok: false, reason: "document_unreadable", revoked };
  // The organiser was told these changes landed; that rests on every reader seeing them.
  if (!await lookedUpReleased(db, { spaceId: run.space_id, readers, task_ids: [], change_ids: (frozen.needs_review ?? []).flatMap(item => item.change_ids) })) return { ok: false, reason: "change_unreadable", revoked };
  return { ok: true };
}

/** Before each attempt and send: the frozen batch still stands, or nothing is sent. */
export async function assertFrozenEntries(db: Queryable, run: WorkDocsRunFacts, frozen: FrozenConsolidation): Promise<void> {
  const verdict = await frozenBatchVerdict(db, run, frozen);
  if (!verdict.ok) throw new HttpError(409, `The frozen work-document batch no longer stands (${verdict.reason})`);
}

type Operation = {
  type: "append" | "update" | "confirm" | "skip"; entry_ids: string[]; document_id: string | null; block_ids: string[]; collection_id: string | null; new_document_title: string | null;
  new_document_stage: "current" | "new" | null; new_document_group: number | null; new_document_positioning: string | null; new_document_usage: string | null; section: string | null; markdown: string | null; question: string | null;
  affects_next: boolean;
  /** Tasks an update no longer refers to on purpose; any other live Task link it leaves out keeps the old text. */
  dropped_task_ids: string[]; confidence: number;
};

const textOf = (value: unknown, max: number) => typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
const idsOf = (value: unknown): string[] => Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0))] : [];
const numberOf = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0;
const groupOf = (value: unknown) => Number.isInteger(value) ? value as number : null;
const listOf = (output: unknown, key: string): Record<string, unknown>[] => { const list = objectValue(output)[key]; return Array.isArray(list) ? list.map(objectValue) : []; };

function parseOperations(output: unknown): Operation[] {
  return listOf(output, "operations").slice(0, 20).map(op => ({
    // An earlier contract's `suggest` is a change it wanted to make: it is made now, under the same guard as any other.
    type: op.type === "suggest" ? "update" : op.type === "append" || op.type === "update" || op.type === "skip" ? op.type : "confirm",
    entry_ids: idsOf(op.entry_ids), document_id: textOf(op.document_id, 36), block_ids: idsOf(op.block_ids).slice(0, 12), collection_id: textOf(op.collection_id, 36),
    new_document_title: textOf(op.new_document_title, 200),
    new_document_stage: op.new_document_stage === "current" || op.new_document_stage === "new" ? op.new_document_stage : null,
    new_document_group: groupOf(op.new_document_group), new_document_positioning: textOf(op.new_document_positioning, 300), new_document_usage: textOf(op.new_document_usage, 300),
    section: textOf(op.section, 80), markdown: textOf(op.markdown, 4000) ?? textOf(op.suggestion, 4000), question: textOf(op.question, 600), affects_next: op.affects_next === true,
    dropped_task_ids: idsOf(op.dropped_task_ids).slice(0, 20), confidence: op.type === "suggest" ? 1 : numberOf(op.confidence),
  } satisfies Operation));
}

const conditionOf = (value: unknown) => { const item = objectValue(value); return { met: item.met === true, evidence: textOf(item.evidence, 400) ?? "" }; };

function parseGroupChange(output: unknown): (GroupChange & { collection_id: string | null }) | null {
  const raw = objectValue(output).group_change;
  if (!raw || typeof raw !== "object") return null;
  const change = objectValue(raw), closing = objectValue(change.closing);
  return {
    collection_id: textOf(change.collection_id, 36), kind: change.kind === "parallel" ? "parallel" : "advance", title: textOf(change.title, 80) ?? "", reason: textOf(change.reason, 300) ?? "",
    basis: change.basis === "process" || change.basis === "content" ? change.basis : null, mode: change.mode === "expand" || change.mode === "summarise" ? change.mode : null,
    depends_on: Array.isArray(change.depends_on) ? change.depends_on.map(groupOf).filter((n): n is number => n !== null) : [], closes: groupOf(change.closes),
    closing: change.closing ? Object.fromEntries(WORK_DOC_CLOSING_CONDITIONS.map(key => [key, conditionOf(closing[key])])) as NonNullable<GroupChange["closing"]> : null,
    entry_ids: idsOf(change.entry_ids), confidence: numberOf(change.confidence),
  };
}

function parseLeads(output: unknown): LeadAnswer {
  return {
    gists: listOf(output, "gists").slice(0, 40).flatMap(item => typeof item.text === "string" && item.text.trim()
      ? [{ document_id: optionalString(item.document_id) ?? null, new_document_title: optionalString(item.new_document_title) ?? null, text: item.text }] : []),
    group_summaries: listOf(output, "group_summaries").slice(0, 5).flatMap(item => Number.isInteger(item.group) && typeof item.markdown === "string" && item.markdown.trim()
      ? [{ collection_id: optionalString(item.collection_id) ?? null, group: item.group as number, markdown: item.markdown.trim().slice(0, 2000) }] : []),
  };
}

function parseDocumentChanges(output: unknown) {
  return listOf(output, "document_changes").slice(0, 5).map(item => ({
    type: item.type, document_id: textOf(item.document_id, 36), into_document_id: textOf(item.into_document_id, 36), new_document_title: textOf(item.new_document_title, 200),
    block_ids: idsOf(item.block_ids).slice(0, 100), reason: textOf(item.reason, 300) ?? "", confidence: numberOf(item.confidence),
  }));
}

const groundedOf = (value: unknown) => ({ ...conditionOf(value), refs: idsOf(objectValue(value).refs).slice(0, 20) });

function parseNewCollection(output: unknown) {
  const raw = objectValue(output).new_collection;
  if (!raw || typeof raw !== "object") return null;
  const item = objectValue(raw);
  return {
    name: textOf(item.name, 40), goal: textOf(item.goal, 400), acceptance: textOf(item.acceptance, 400), own_goal: groundedOf(item.own_goal), sustained: groundedOf(item.sustained), outgrown: groundedOf(item.outgrown),
    rests_on: listOf(item, "rests_on").slice(0, 20).map(link => ({ ref: textOf(link.ref, 36) ?? "", on_ref: textOf(link.on_ref, 36) ?? "" })), documents: listOf(item, "documents").slice(0, 9).flatMap(doc => typeof doc.document_id === "string" && doc.document_id ? [{ document_id: doc.document_id, overview: textOf(doc.overview, 600) }] : []),
    confidence: numberOf(item.confidence),
  };
}

/** Everything an entry may say to the Project, for a review item that must lose none of it. */
function entryText(entry: WorkDocEntryRow): string {
  const { detail } = publicContent(entry);
  return detail ? `${entry.summary}\n\n${detail}` : entry.summary;
}

/** Sections the system keeps, or that say how a document is used: organised text never goes into them. */
const SYSTEM_SECTIONS: ReadonlySet<string> = new Set([INDEX_SECTION, GROUP_MAP_SECTION, GUIDE_SECTION, GOAL_SECTION, DIRECTORIES_SECTION, "阅读协议", "使用方式"]);
/** In a group's lead also whatever else would be another synthesis or overview beside the one kept there. */
const LEAD_SECTIONS = /综述|速览|导读/u;
/** Whether the words of this section may be reworded at all: not the frame, nor what the system keeps up itself. */
const rewordable = (doc: Pick<WorkDocRow, "slot_code">, section: string) => !FRAME_SECTIONS.has(section) && !(slotKind(doc.slot_code) === "group_lead" && LEAD_SECTIONS.test(section));

/** Kinds that may be nothing but Task state; every other kind says something of its own. */
const TASK_STATE_KINDS: ReadonlySet<WorkDocEntryKind> = new Set(["process", "continuation", "material"]);
/** Words of a reason, a blocker, a finding or a handover: an entry with one is kept whatever the organiser called it. */
const KEEPS_KNOWLEDGE = /原因|因为|由于|依据|理由|决定|否决|放弃|改用|阻塞|卡在|卡住|停在|等待|等.{0,12}(?:回|来|确认|回复|批)|依赖|前提|风险|发现|结论|教训|问题|待定|未定|交接|接手|接续|下一步|先别|先不|不要|不能|必须|\b(?:because|since|decid|reject|block|wait|depend|risk|found|issue|next step|hand ?over|must)/iu;
const onlyTaskState = (entry: WorkDocEntryRow) => TASK_STATE_KINDS.has(entry.kind) && !KEEPS_KNOWLEDGE.test(`${entry.summary}\n${entry.detail ?? ""}`);

export interface ConsolidationCounts {
  applied: number; updated: number; unplaced: number; created: number; skipped: number; retry: number; summaries: number; refreshed: number; restructured: number;
  group_change?: { number: number; kind: string; title: string; reason: string; entry_ids: string[] };
  new_directory?: string;
}

/**
 * Applies one organisation's result. The organiser names topics, places and
 * facts; numbers, titles, groups and navigation are the server's
 * (`WorkDocsPlacer`), so nothing about the documents' own order is ever asked
 * of a person. It appends, and it rewrites a passage in place: its own words
 * freely while nobody changed them (stable block id + the hash recorded when
 * written) and only with something said no earlier than what they say; a
 * person's words only when nothing they commit to is lost (`lostInRewording`).
 * Whatever may not be rewritten stays, and what is new goes beside it.
 *
 * Nobody is asked for permission. An entry whose home, or whose claim against
 * another, is not settled with confidence becomes `unplaced`: it alone, with
 * its words, source and the question, while the rest goes on (`unplaced.ts`).
 * An entry it calls passing (`skip`) is closed on the record (`task_state`,
 * still listed and restorable) only when it says nothing else; otherwise its
 * own words go to the one home of its kind, or wait as `unplaced`. Entries the answer leaves out are organised again
 * once; after that one whose kind has one home is filed there and any other
 * waits as `unplaced`.
 *
 * Runs in the transaction that settles the job: under the Run's terminal owner
 * for a provider's answer, after the Run ended for an Agent's. A group opens
 * only when an entry it rests on is really written as part of the present —
 * never on one left unplaced, closed as passing, left out or filed as history.
 * The change, the documents, their entries and the navigation commit together.
 */
export async function applyConsolidationResult(scope: NoteWriteScope, input: {
  spaceId: string; projectId: string; jobId: string; runId: string; output: unknown; frozen: Pick<FrozenConsolidation, "document_ids" | "lead_bases" | "needs_review" | "block_hashes">;
}): Promise<ConsolidationCounts> {
  const db = scope.db;
  const { spaceId, projectId, runId } = input;
  const rows = (await db.query<WorkDocEntryRow>(
    `SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e WHERE e.space_id=$1 AND e.job_id=$2 AND e.status='claimed' FOR UPDATE`,
    [spaceId, input.jobId],
  )).rows;
  // The caller checked the whole frozen batch under lock (`frozenBatchVerdict`) before calling this.
  const claimed = new Map(rows.filter(row => row.audience === "project").map(entry => [entry.id, entry]));
  const settings = (await loadWorkDocSettings(db, spaceId, projectId, { lock: "update" }))!;
  const placers = new Map<string | null, WorkDocsPlacer>();
  for (const set of await loadSets(db, settings)) placers.set(set.id, await WorkDocsPlacer.open(scope, set, runId));
  const main = placers.get(null)!;
  const everything = () => [...placers.values()].flatMap(item => item.docs);
  /** What this pass may write (`WorkDocsPlacer.takes`), as things stand now. */
  const writable = () => new Set([...placers.values()].flatMap(item => item.docs.map(doc => doc.note_id).filter(id => item.takes(id))));
  /** The set a document lies in, or the one named for a new document; an unknown one is the main set. */
  const setOf = (noteId: string | null, named: string | null = null) => [...placers.values()].find(item => item.active(noteId)) ?? placers.get(named) ?? main;
  const frozen = new Set(input.frozen.document_ids);
  const before = everything(), leads = parseLeads(input.output), bases = input.frozen.lead_bases ?? {};
  // Everything one person's own the model was given, as it stands now: what this pass writes may rest on any of it.
  const heldBefore = await unreleasedSources(db, spaceId, before.map(doc => doc.note_id));
  const sources = mergeSources([...[...(await entryVerdicts(db, spaceId, projectId, rows)).values()].flatMap(verdict => verdict.sources), ...[...heldBefore].flatMap(([id, held]) => frozen.has(id) ? held : [])]);
  // What everybody reads stays everybody's: a pass with one person's own content writes only documents held for them, one without it only the others.
  for (const [id, placer] of placers) {
    placer.rests = sources;
    if (!sources.length && id !== null && !placer.docs.some(doc => doc.slot_code === "00" && doc.status === "active" && !heldBefore.has(doc.note_id))) placers.delete(id);
  }
  /** The documents this answer named and got, by the name it used. */
  const named = new Map<string, string>();
  /** Documents written here, whose source lines are gathered at the end. */
  const touched = new Set<string>();
  const counts: ConsolidationCounts = { applied: 0, updated: 0, unplaced: 0, created: 0, skipped: 0, retry: 0, summaries: 0, refreshed: 0, restructured: 0 };
  const change = parseGroupChange(input.output), changing = change ? placers.get(change.collection_id) ?? main : main;
  // A group is closed only on a lead that is really there: the synthesis this answer brings for it is written first, and then looked at.
  const closing = change ? changing.closedBy(change) : null, takeover = leads.group_summaries.filter(item => (item.collection_id ?? null) === changing.set.id && item.group === closing);
  if (takeover.length) {
    if (!changing.has(`${closing}0`)) { await changing.finish(); await changing.reload(); }
    counts.summaries = (await writeSummaries(scope, { spaceId, projectId, runId, answer: { gists: [], group_summaries: takeover }, bases, before, writable: writable(), held: new Set(heldBefore.keys()), own: sources.length > 0 })).written;
    await changing.reload();
  }
  await changing.considerGroupChange(change, claimed, CONFIDENCE_THRESHOLD);
  // A held group opens where its evidence is written, so that evidence goes first: the rest of the batch then knows which group it is in.
  const operations = parseOperations(input.output).map(op => ({ op, first: changing.isGroupEvidence(op.entry_ids.flatMap(id => claimed.get(id) ?? [])) }))
    .sort((a, b) => Number(b.first) - Number(a.first)).map(({ op }) => op);

  const settle = async (entries: readonly WorkDocEntryRow[], noteId: string, version: number) => {
    await db.query(
      `UPDATE project_work_doc_entries SET status='applied', job_id=NULL, applied_note_id=$3, applied_version=$4, review_reason=NULL, suggestion_json=NULL, retry_after=NULL, updated_at=now()
        WHERE space_id=$1 AND id=ANY($2::varchar[]) AND status='claimed'`,
      [spaceId, entries.map(entry => entry.id), noteId, version],
    );
    touched.add(noteId);
    await setOf(noteId).reload();
  };
  const latest = (entries: readonly WorkDocEntryRow[]) => Math.max(...entries.map(occurredAt));
  const contentOf = (noteId: string) => (setOf(noteId).active(noteId)?.content_json.content as Array<Record<string, unknown>> | undefined) ?? [];
  const idOf = (block: Record<string, unknown>) => blockIdOf(block) ?? "";
  /** The latest time anything in these organised blocks was said; -Infinity when none of them is the organiser's. */
  const saidAt = async (noteId: string, blockIds: readonly string[]) => {
    const registry = setOf(noteId).active(noteId)?.system_blocks_json ?? {};
    const asOf = await blockDates(db, spaceId, projectId, [registry]);
    return Math.max(...blockIds.map(id => { const at = registry[id] ? asOf(registry[id]!.entry_ids) : null; return at ? Date.parse(at) : -Infinity; }), -Infinity);
  };
  /** One text for one place is written once, however many operations of this answer repeat it. */
  const writtenHere = new Map<string, number>();
  /** The section this text really goes to. */
  const sectionFor = async (entries: readonly WorkDocEntryRow[], destination: Destination): Promise<string> => {
    const doc = setOf(destination.noteId).active(destination.noteId), slot = doc?.slot_code ?? "";
    const lead = slotKind(slot) === "group_lead";
    const section = SYSTEM_SECTIONS.has(destination.section) || FRAME_SECTIONS.has(destination.section) || (lead && LEAD_SECTIONS.test(destination.section)) ? "记录" : destination.section;
    if (section !== CONTINUATION_SECTION) return section;
    // This section says where things stand now: something older than what it holds is history there, not the present.
    const content = contentOf(destination.noteId), at = content.findIndex(block => block.type === "heading" && pmBlockText(block).trim() === CONTINUATION_SECTION);
    const next = content.findIndex((block, index) => index > at && block.type === "heading");
    const current = at < 0 ? [] : content.slice(at + 1, next < 0 ? undefined : next).map(idOf);
    return latest(entries) < await saidAt(destination.noteId, current) ? HISTORY_SECTION : section;
  };
  const append = async (entries: readonly WorkDocEntryRow[], destination: Destination, markdown: string) => {
    const section = await sectionFor(entries, destination);
    const key = JSON.stringify([destination.noteId, section, markdown.trim()]);
    let version = writtenHere.get(key);
    if (version === undefined) {
      const body = [...await workDocBlocks(db, spaceId, projectId, markdown), sourceLine(entries)];
      version = (await appendToSection(scope, { spaceId, noteId: destination.noteId, section, blocks: body, runId, entryIds: entries.map(entry => entry.id), entryBlocks: body.length - 1 })).version;
      writtenHere.set(key, version);
    }
    await settle(entries, destination.noteId, version);
    counts.applied += entries.length;
  };
  const ownWords = (entries: readonly WorkDocEntryRow[]) => entries.map(entryText).join("\n\n");
  /** Waits by itself, with its words and the question (`unplaced.ts`). */
  const setAside = async (entries: readonly WorkDocEntryRow[], placer: WorkDocsPlacer, at: Awaited<ReturnType<WorkDocsPlacer["propose"]>>, text: string, reason: string, affectsNext: boolean) => {
    await markUnplaced(db, spaceId, projectId, entries, { collection_id: placer.set.id, note_id: at.note_id, new_title: at.new_title, group: at.group, section: at.section, text, reason, affects_next: affectsNext });
    counts.unplaced += entries.length;
  };
  const nowhere: PlacementWish = { noteId: null, title: null, group: null, stage: null, positioning: null, section: null };

  /**
   * Continuation paragraphs whose change landed since: only those offered, still the organiser's own and untouched, are
   * rewritten, on the entries they already rest on. One left as it is, or rewritten, is not offered for that landing
   * again; one that would lose a live Task link stays and is offered the next time.
   */
  const refreshContinuation = async (): Promise<number> => {
    let refreshed = 0;
    for (const answer of listOf(input.output, "refreshed")) {
      const ids = Array.isArray(answer.block_ids) ? answer.block_ids : [];
      const offered = (input.frozen.needs_review ?? []).find(item => item.block_ids.length === ids.length && item.block_ids.every(id => ids.includes(id)));
      await main.reload();
      const top = atPlace(main.docs.filter(doc => main.takes(doc.note_id)), "00");
      const records = top ? offered?.block_ids.map(id => top.system_blocks_json[id]) ?? [] : [];
      if (!offered || !top || !records.length || !records.every(record => updatableSystemBlock(record))) continue;
      const reviewed = [...new Set([...records.flatMap(record => record!.reviewed ?? []), ...offered.change_ids])];
      const text = typeof answer.markdown === "string" ? answer.markdown.trim().slice(0, 4000) : "";
      if (!text) { await mergeSystemBlocks(db, spaceId, top.note_id, Object.fromEntries(offered.block_ids.map((id, i) => [id, { ...records[i]!, reviewed }]))); continue; }
      const carried = await carryTaskLinks(db, { spaceId, projectId, replaced: contentOf(top.note_id).filter(block => offered.block_ids.includes(idOf(block))), markdown: text, released: [] });
      if (carried.lost.length) continue;
      const blocks = await workDocBlocks(db, spaceId, projectId, carried.markdown);
      const written = await replaceBlocks(scope, { spaceId, noteId: top.note_id, expected: Object.fromEntries(offered.block_ids.map((id, i) => [id, records[i]!.hash])), blocks, runId, entryIds: [...new Set(records.flatMap(record => record!.entry_ids))], entryBlocks: blocks.length });
      if (written.outcome === "conflict") continue;
      await main.reload();
      const now = main.active(top.note_id)!.system_blocks_json;
      await mergeSystemBlocks(db, spaceId, top.note_id, Object.fromEntries(written.blockIds.flatMap(id => now[id] ? [[id, { ...now[id], reviewed }]] : [])));
      refreshed++;
    }
    return refreshed;
  };

  for (const op of operations) {
    const entries = op.entry_ids.map(id => claimed.get(id)).filter((entry): entry is WorkDocEntryRow => Boolean(entry));
    if (!entries.length) continue;
    for (const entry of entries) claimed.delete(entry.id);
    if (op.type === "skip") {
      for (const entry of entries) {
        // Called passing, but it says something of its own: a kind with one home goes there; where any other belongs was never judged, so it is not guessed.
        if (!onlyTaskState(entry) && main.hasHome([entry])) { await append([entry], await main.place(nowhere, [entry]), entryText(entry)); continue; }
        if (!onlyTaskState(entry)) { await setAside([entry], main, await main.propose(nowhere, [entry]), entryText(entry), op.question ?? "这条看起来不只是进度，该不该留、归到哪里还不确定。", op.affects_next); continue; }
        await db.query(`UPDATE project_work_doc_entries SET status='discarded', job_id=NULL, review_reason='task_state', suggestion_json=NULL, decided_at=now(), updated_at=now() WHERE space_id=$1 AND id=$2 AND status='claimed'`, [spaceId, entry.id]);
        counts.skipped++;
      }
      continue;
    }
    const named_ = op.document_id && frozen.has(op.document_id) ? op.document_id : null;
    const placer = setOf(named_, op.collection_id);
    const target = placer.active(named_);
    const wish: PlacementWish = { noteId: target?.note_id ?? null, title: op.new_document_title, group: op.new_document_group, stage: op.new_document_stage, positioning: op.new_document_positioning, usage: op.new_document_usage, section: op.section };
    const markdown = op.markdown ?? ownWords(entries);
    if (op.type === "confirm" || op.confidence < CONFIDENCE_THRESHOLD) {
      await setAside(entries, placer, await placer.propose(wish, entries), markdown, op.question ?? "这条内容该归到哪里还不确定。", op.affects_next);
      continue;
    }
    const replaced = target ? contentOf(target.note_id).filter(block => op.block_ids.includes(idOf(block))) : [];
    if (op.type === "update" && target && placer.takes(target.note_id) && op.markdown && replaced.length === op.block_ids.length && replaced.length) {
      const registry = target.system_blocks_json;
      const own = replaced.filter(block => updatableSystemBlock(registry[idOf(block)]) && registry[idOf(block)]!.hash === blockHashes({ content: [block] })[idOf(block)]).map(idOf);
      if (latest(entries) < await saidAt(target.note_id, replaced.map(idOf))) {
        await append(entries, { noteId: target.note_id, section: HISTORY_SECTION }, ownWords(entries));
        continue;
      }
      const carried = await carryTaskLinks(db, { spaceId, projectId, replaced, markdown: op.markdown, released: op.dropped_task_ids });
      const said = await workDocBlocks(db, spaceId, projectId, carried.markdown), body = [...said, sourceLine(entries)];
      const theirs = replaced.filter(block => !own.includes(idOf(block)));
      const frozenHashes = input.frozen.block_hashes ?? {};
      const at = contentOf(target.note_id);
      // A person's passage only as it was read, outside what the system keeps, and only when nothing it says is lost.
      const mayReword = theirs.every(block => frozenHashes[idOf(block)] === blockHashes({ content: [block] })[idOf(block)] && rewordable(target, sectionOf(at, block)) && !pmBlockText(block).startsWith("来源："))
        && (!theirs.length || lostInRewording(theirs, said).length === 0);
      const written = !carried.lost.length && mayReword
        ? await replaceBlocks(scope, { spaceId, noteId: target.note_id, expected: blockHashes({ content: replaced }), blocks: body, runId, entryIds: entries.map(entry => entry.id), entryBlocks: body.length - 1 })
        : { outcome: "conflict" as const };
      if (written.outcome === "written") {
        if (!placer.inClosedGroup(target.note_id)) await placer.enterGroup(entries);
        await settle(entries, target.note_id, written.version);
        counts.updated += entries.length;
        continue;
      }
      // What stands there stays word for word; what these records say goes beside it.
      const beside = sectionOf(at, replaced[0]!);
      if (!placer.inClosedGroup(target.note_id)) await placer.enterGroup(entries);
      await append(entries, await placer.place({ ...wish, section: beside || op.section }, entries), ownWords(entries));
      continue;
    }
    if (placer.isGroupEvidence(entries)) {
      // Only evidence written as part of the present, not filed as history or into a group that already ended, opens a group.
      const at = await placer.propose(wish, entries);
      const past = at.note_id && await sectionFor(entries, { noteId: at.note_id, section: at.section }) === HISTORY_SECTION;
      if (!past && !placer.inClosedGroup(at.note_id, at.group)) await placer.enterGroup(entries);
    }
    const place = await placer.place(wish, entries);
    if (op.new_document_title && !target) named.set(op.new_document_title, place.noteId);
    await append(entries, place, markdown);
  }
  counts.refreshed = await refreshContinuation();
  // Entries the answer did not place are asked for once more; after that one whose kind has one home goes there, and any other waits for its place.
  await returnUnplaced(db, spaceId, [...claimed.values()].filter(wasUnplaced).map(entry => entry.id));
  const left = [...claimed.values()].filter(entry => !wasUnplaced(entry));
  const again = left.filter(entry => entry.attempt_count + 1 < MAX_ENTRY_ATTEMPTS);
  for (const entry of left.filter(entry => !again.includes(entry))) {
    if (main.hasHome([entry])) await append([entry], await main.place(nowhere, [entry]), entryText(entry));
    else await setAside([entry], main, await main.propose(nowhere, [entry]), entryText(entry), "整理时没能判断这条该归到哪里。", false);
  }
  if (again.length) await db.query(
    `UPDATE project_work_doc_entries SET job_id=NULL, attempt_count=attempt_count+1, status='pending', review_reason=NULL, retry_after=${retryAfterSql("attempt_count + 1")}, updated_at=now()
      WHERE space_id=$1 AND id=ANY($2::varchar[]) AND status='claimed'`,
    [spaceId, again.map(entry => entry.id)],
  );
  counts.retry = again.length;
  if (changing.groupChange) { const { number, kind, title, reason, entry_ids } = changing.groupChange; counts.group_change = { number, kind, title, reason, entry_ids }; }

  // Whole documents: only ones the organiser read and every Project reader reads, only with confidence. Each refusal leaves them as they are.
  const context: ChangeContext = { spaceId, projectId, runId, userId: null, source: "ai_work_docs" };
  const reachable = async (id: string | null) => {
    if (!id || !frozen.has(id)) return undefined;
    await setOf(id).reload();
    return setOf(id).takes(id) ? setOf(id).active(id) : undefined;
  };
  const count = (result: { ok: boolean }) => { if (result.ok) counts.restructured++; };
  for (const item of parseDocumentChanges(input.output)) {
    const doc = await reachable(item.document_id);
    if (!doc || item.confidence < CONFIDENCE_THRESHOLD || !item.reason) continue;
    const set = setOf(doc.note_id).set, ctx = { ...context, reason: item.reason };
    if (item.type === "rename" && item.new_document_title) count(await renameDocument(scope, ctx, set, doc, item.new_document_title));
    else if (item.type === "merge") { const into = await reachable(item.into_document_id); if (into) count(await mergeDocuments(scope, ctx, set, doc, into)); }
    else if (item.type === "split" && item.new_document_title) count(await splitDocument(scope, ctx, set, doc, item.block_ids, item.new_document_title));
    else if (item.type === "deprecate") count(await deprecateDocument(scope, ctx, set, doc));
  }
  const wanted = parseNewCollection(input.output);
  if (wanted && wanted.confidence >= CONFIDENCE_THRESHOLD) {
    const docs: Array<{ doc: WorkDocRow; overview: string | null }> = [];
    for (const item of wanted.documents) { const doc = await reachable(item.document_id); if (doc) docs.push({ doc, overview: item.overview }); }
    // One that cannot move leaves the whole request aside: part of it was not what was judged.
    const opened = docs.length !== wanted.documents.length ? null : await openDirectory(scope, { ...context, reason: wanted.own_goal.evidence }, main.set, { ...wanted, documents: docs }, { ...wanted, given: everything().filter(doc => setOf(doc.note_id).takes(doc.note_id)) });
    if (opened) { counts.new_directory = opened.name!; placers.set(opened.id, await WorkDocsPlacer.open(scope, opened, runId)); }
  }

  // What changed here, or is new, is held with everything the pass was given; then the lines, for the overview lists
  // them; the navigation, with any lead it has to make; and the syntheses in the leads.
  const reload = async () => { for (const placer of placers.values()) await placer.reload(); };
  const hold = async (since: readonly WorkDocRow[], fresh: boolean) => {
    if (!sources.length) return;
    const then = new Map(since.map(doc => [doc.note_id, `${doc.version} ${doc.title}`])), may = writable();
    await holdDocuments(db, { spaceId, projectId, sources, noteIds: everything().filter(doc => then.has(doc.note_id) ? may.has(doc.note_id) && then.get(doc.note_id) !== `${doc.version} ${doc.title}` : fresh).map(doc => doc.note_id) });
    await reload();
  };
  await reload();
  await hold(before, true);
  await recordGists(db, { spaceId, projectId, answer: leads, bases, before, writable: writable(), created: named });
  // Directories before the main set, whose `00` names them.
  for (const placer of [...placers.values()].reverse()) { await placer.finish(); await placer.reload(); }
  const navigated = everything(), held = new Set((await unreleasedSources(db, spaceId, navigated.map(doc => doc.note_id))).keys());
  counts.summaries += (await writeSummaries(scope, { spaceId, projectId, runId, answer: leads, bases, before, writable: writable(), held, own: sources.length > 0 })).written;
  await retireTables(scope, { spaceId, projectId, runId, writable: writable() });
  await tidySources(scope, { spaceId, projectId, runId, noteIds: [...touched] });
  await reload();
  await hold(navigated, false);
  counts.created = [...placers.values()].reduce((sum, item) => sum + item.created, 0);
  // The Project has now seen this method release.
  await db.query(`UPDATE project_work_doc_settings SET method_release=$3 WHERE space_id=$1 AND project_id=$2 AND method_release<>$3`, [spaceId, projectId, METHOD_RELEASE]);
  return counts;
}

/** The section a block stands in. */
function sectionOf(content: ReadonlyArray<Record<string, unknown>>, block: Record<string, unknown>): string {
  let section = "";
  for (const item of content) {
    const level = headingLevel(item);
    if (level !== null && level <= 2) section = pmBlockText(item).trim();
    if (item === block) return section;
  }
  return section;
}

/** What a settlement holds before it writes: the authority, the Project's mailbox consents, the setting row (`FOR UPDATE`) and the job row, in the module's order. */
export async function lockConsolidation(tx: Queryable, run: WorkDocsRunFacts, jobId: string) {
  const authority = await lockWorkDocsAuthority(tx, run.space_id, run.project_id, run.instructed_by_user_id);
  // What a mailbox's owner allows cannot change between the last look at it and the writes that rest on it.
  await lockProjectMailConsents(tx, run.space_id, run.project_id);
  const settings = await loadWorkDocSettings(tx, run.space_id, run.project_id, { lock: "update" });
  const job = (await tx.query<{ status: string }>(`SELECT status FROM project_work_doc_jobs WHERE space_id=$1 AND id=$2 AND run_id=$3 FOR UPDATE`, [run.space_id, jobId, run.id])).rows[0];
  return { authority, settings, active: Boolean(job && ["queued", "running"].includes(job.status)) };
}

/**
 * Settles one organisation with its result, under `lockConsolidation`. A job
 * that is no longer active (turned off, cancelled) writes nothing; a lost
 * writer, an archived Project or a disabled setting releases the claim
 * instead; a batch that no longer stands as frozen (`frozenBatchVerdict`,
 * under lock) writes nothing of the output. The same for a provider's answer
 * and an Agent's.
 */
export async function settleConsolidation(tx: Queryable, run: WorkDocsRunFacts, frozen: FrozenConsolidation, held: Awaited<ReturnType<typeof lockConsolidation>>, output: unknown): Promise<Record<string, unknown>> {
  const { authority, settings } = held;
  if (!held.active) return { outcome: "job_not_active" };
  if (!settings?.enabled || authority !== "ok" || settings.structure_version !== frozen.structure_version) {
    const released = await releaseJobClaim(tx, run.space_id, frozen.job_id, { countAttempt: false });
    const code = !settings?.enabled ? "work_docs_disabled" : authority === "project_inactive" ? "project_inactive" : authority === "not_writer" ? "requester_not_writer" : "structure_changed";
    await finishJob(tx, run.space_id, frozen.job_id, "cancelled", { errorCode: code, result: { released } });
    return { outcome: "released", released };
  }
  const verdict = await frozenBatchVerdict(tx, run, frozen, { lock: true, folderId: settings.folder_id });
  if (!verdict.ok) {
    // Something in the batch changed while the model worked: its whole output is dropped — appends, updates and
    // suggestions alike, since any of them may carry the changed entry's words. Entries whose source no longer
    // admits the Project go back to their owners; the rest are released without an attempt counted and are not
    // sent again until a later trigger admits them anew.
    await narrowRevokedEntries(tx, run.space_id, [...verdict.revoked]);
    const released = await releaseJobClaim(tx, run.space_id, frozen.job_id, { countAttempt: false });
    await finishJob(tx, run.space_id, frozen.job_id, "cancelled", { errorCode: "batch_changed", result: { reason: verdict.reason, narrowed: verdict.revoked.size, released } });
    return { outcome: "discarded", reason: verdict.reason, narrowed: verdict.revoked.size, released };
  }
  const counts = await withNoteWrites(tx, scope => applyConsolidationResult(scope, { spaceId: run.space_id, projectId: run.project_id, jobId: frozen.job_id, runId: run.id, output, frozen }));
  await finishJob(tx, run.space_id, frozen.job_id, "succeeded", { result: { ...counts } });
  return { outcome: "applied", ...counts };
}

/** A provider's answer: its writes and the Run's success commit together, after the same authority as each attempt. */
async function finalizeConsolidation(db: Queryable, run: WorkDocsRunFacts, frozen: FrozenConsolidation, output: unknown, job: JobEnvelopeForHandler): Promise<void> {
  await withRunTerminalOwner(db, async () => [{ space_id: run.space_id, id: run.id }], async owner => withQueryableTransaction(owner, async tx => {
    const status = async (lock: boolean) => (await tx.query<{ status: string }>(`SELECT status FROM runs WHERE id=$1 AND space_id=$2${lock ? " FOR UPDATE" : ""}`, [run.id, run.space_id])).rows[0]?.status;
    if (await status(false) !== "running") return;
    const held = await lockConsolidation(tx, run, frozen.job_id);
    if (await status(true) !== "running") return;
    await lockCurrentJobClaim(tx, job);
    const result = await settleConsolidation(tx, run, frozen, held, output);
    await new PgRunRepository(tx).markRunTerminal({ run_id: run.id, space_id: run.space_id, status: "succeeded",
      output_json: canonicalRunOutput({ success: true, outputText: "", outputJson: result }), completed_at: new Date().toISOString() });
  }));
}

/** The domain refusals a finalizer or attempt gate states, settled once as the task's own failure. */
export function asTaskRefusal(code: string, error: unknown): never {
  if (error instanceof HttpError && [403, 404, 409, 422].includes(error.statusCode)) throw new BoundedProviderTaskError(code, error.message);
  throw error;
}

/**
 * How the shared provider_task worker performs a queued organisation Run:
 * everything comes from the Run. One claim-bound physical send to the frozen
 * provider and model (no fallback, no retry), spending as the Run — that is,
 * as the person or turn at the root of its lineage.
 */
export function registerConsolidationRuns(): void {
  providerTaskRunPreparers.register(CONSOLIDATION_CAPABILITY, async ({ db, run, job }) => {
    const raw = objectValue(objectValue(objectValue(run.contract_snapshot_json).workflow_input_json).project_work_docs);
    const frozen = frozenConsolidation<FrozenProviderAuthority>(frozenAuthority(raw), raw);
    const userId = optionalString(run.instructed_by_user_id), projectId = run.project_id;
    if (!frozen || !userId || !projectId) throw new Error("Work document Run is missing its frozen authority");
    const facts: WorkDocsRunFacts = { space_id: run.space_id, id: run.id, project_id: projectId, instructed_by_user_id: userId };
    const check = (tx: Queryable) => assertFrozenEntries(tx, facts, frozen);
    return {
      completion: "structured", outputFormat: CONSOLIDATION_OUTPUT_CONTRACT,
      spaceId: run.space_id, userId, projectId, task: WORK_DOCS_PROVIDER_TASK, capabilityId: CONSOLIDATION_CAPABILITY,
      providerId: frozen.provider_id, model: frozen.model,
      system: methodPromptRules(), messages: [{ role: "user", content: run.instruction ?? "" }], prompt: run.prompt ?? "", instruction: run.instruction ?? null,
      runType: run.run_type ?? "agent", triggerOrigin: run.trigger_origin ?? "system", spend: { kind: "run", run: run as RunRecord },
      allowProviderFallback: false, singleAttempt: true, deadlineSeconds: WORK_DOCS_DEADLINE_SECONDS, claimBound: true,
      authorizeAttempt: async (attemptDb, refs) => { await authorizeWorkDocsAttempt(attemptDb, facts, frozen, refs); await check(attemptDb); },
      egressPolicy: workDocsEgressPolicy(db, facts, frozen, job, (await readSpaceRetrievalSettings(db, run.space_id)).externalEgressEnabled, check),
      finalize: async completion => {
        try { await finalizeConsolidation(db, facts, frozen, completion.output, job); }
        catch (error) { asTaskRefusal("work_docs_consolidation_rejected", error); }
        return null;
      },
    };
  });
}
