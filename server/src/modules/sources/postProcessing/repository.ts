import { ITEM_FETCH_JOB_SQL, JOINABLE_FETCH_TYPES_SQL, joinedTextRequestSql, textRequested } from "../extractionJobScope.js";
import { currentPdfOriginal, declaredPdfSql, pdfTextOfRaw, rawOfTextReadableSql, supersededByPdfSql } from "../pdfOriginals.js";
import { queueStoredPdfText } from "../pdfTextJobs.js";
import { parseStructuredReaderContent } from "../contentParsing.js";
import { excerptHead } from "../../../text.js";
import {BoundSourceRuleChangedError, ScheduledSourceRuleChangedError, SourceProcessingInputError} from './commandErrors.js';
import { randomUUID, createHash } from "node:crypto";
import { insertProposalRow } from "../../proposals/reviewPackets.js";
import { HttpError, bestEffortStep, page, countFromRow, type Queryable, type SpaceUserIdentity, withQueryableTransaction } from "../../routeUtils/common.js";
import { PgSchedulerTaskStore, type SchedulerTaskRow } from "../../scheduler/taskStore.js";
import { localDateNow, localDayUtcBounds } from "../../scheduler/localDay.js";
import { computeNextRunAt, InvalidScheduleError, normalizeScheduleConfig } from "../../automations/schedule.js";
import type { ScheduleSpec } from "@rainver/protocol";
import { parseScheduleSpec } from "../../scheduler/scheduleSpec.js";
import type { SourceConnectionRow, SourceItemRow, EvidenceRow } from "../sourceRepositoryRows.js";
import { ITEM_COLUMNS, evidenceColumnsForAlias } from "../sourceRepositoryRows.js";
import { inheritContentAccessGrants } from "../../access/contentAccessInheritance.js";
import { contentFullReadSql, artifactReadSql, contentAccessLevelSql, projectReadAccessSql } from "../../access/contentAccessSql.js";
import { artifactBodyReleased } from "../../artifacts/repository.js";
import { contentResourceDefinition } from "../../access/contentAccessRegistry.js";
import { bodyWithheld, type WithAccessLevel } from "../../access/contentAccessTypes.js";
import {
  reindexExtractedEvidenceAndParentForRetrieval,
} from "../retrievalIndexing.js";
import {
  enforceSourceRetentionPolicy,
  normalizeSourceConnectionReadGovernance,
} from "../sourceConsent.js";
import { SOURCE_POST_PROCESSING_LIMITS } from "./config.js";
import { upsertCanonicalEvidence } from "../evidenceIdentity.js";
import { lockActiveProjectForMutation } from "../../projects/access.js";
import { connectionAdmitsReaderClause, evidenceProvenanceReadableClause, sourceConnectionLiveSubscriberClause, sourceDerivedArtifactReadableClause, sourceItemFullContentReadClause, sourceItemReadableClause } from "../sourceItemAccess.js";
import { dailyBriefingAggregateKey } from "./briefingOrigins.js";

const POST_PROCESSING_SOURCE_ACCESS = contentResourceDefinition("source_item")!;
/** Read in full by the person alone (no oversight), as the batch's items are (`sourceItemFullContentReadClause`). */
const readInFull = (type: "artifact" | "source_snapshot", alias: string, user: string) =>
  `(${contentFullReadSql(type, alias, user, { includeOversight: false })})`;

export const SOURCE_POST_PROCESSING_EVENT_JOB_TYPE = "source_post_processing_event";
export const SOURCE_POST_PROCESSING_TASK_TYPE = "source_post_processing_rule";

export type SourcePostProcessingTriggerType = "items_materialized" | "schedule" | "manual";
export type SourcePostProcessingRuleStatus = "active" | "paused" | "archived";
export type SourcePostProcessingRunStatus = "queued" | "running" | "succeeded" | "failed" | "skipped";
export type SourcePostProcessingContentProfile = "generic" | "arxiv_new_papers";
export type SourcePostProcessingStrategy = "batch_digest" | "screen_then_digest" | "screen_extract_digest";
export type SourcePostProcessingContentSource =
  | "excerpt_only"
  | "prefer_extracted_text_for_candidates"
  | "require_extracted_text_for_candidates";
export type SourcePostProcessingRetrievalDomain = "knowledge" | "project" | "memory" | "source";
type SourcePostProcessingRetrievalMode = "exact" | "lexical" | "hybrid" | "hybrid_rerank";
type SourcePostProcessingDeepAnalysisContentSource = "prefer_extracted_text" | "require_extracted_text";
type SourcePostProcessingDeepAnalysisOutput = "deep_report" | "per_item_deep_summary";
export type SourcePostProcessingDecisionReviewStatus =
  | "pending"
  | "accepted"
  | "ignored"
  | "queued"
  | "proposed"
  | "rerun"
  | "dismissed";

export interface SourcePostProcessingActions {
  batch_digest: boolean;
  per_item_summary: boolean;
  extract_evidence: boolean;
  create_proposals: boolean;
  mark_items: boolean;
}

export type SourcePostProcessingItemRelevance = "relevant" | "maybe" | "not_relevant";

export interface SourcePostProcessingItemDecision {
  source_item_id: string;
  relevance: SourcePostProcessingItemRelevance;
  confidence: number | null;
  reason: string | null;
  matched_context_refs: Record<string, unknown>[];
}

export interface SourcePostProcessingInputConfig {
  window: "new_since_last_success" | "local_day" | "last_24h" | "explicit";
  item_limit: number;
  max_batches_per_event: number;
  processing_strategy: SourcePostProcessingStrategy;
  content_source: SourcePostProcessingContentSource;
  processing_phase?: "standard" | "deep_analysis";
  source_post_processing_parent_run_id?: string | null;
  include_excerpts: boolean;
  include_evidence: boolean;
  timezone: string;
  content_profile?: SourcePostProcessingContentProfile;
  summary_goal?: string;
  output_instructions?: string;
  retrieval_context: SourcePostProcessingRetrievalContextConfig;
  candidate_prefilter: SourcePostProcessingCandidatePrefilterConfig;
  deep_analysis: SourcePostProcessingDeepAnalysisConfig;
  relevance_profile?: SourcePostProcessingRelevanceProfile;
  /** Optional explicit runtime selection captured with the research workflow. */
  runtime_profile_id?: string;
  /** Research-owned rules use a provider-enforced structured output contract. */
  structured_output_schema_id?: "source_post_processing.result.v1";
}

export interface SourcePostProcessingCandidatePrefilterConfig {
  enabled: boolean;
  mode: SourcePostProcessingRetrievalMode;
  max_candidates: number;
  min_score?: number;
}

export interface SourcePostProcessingDeepAnalysisConfig {
  enabled: boolean;
  trigger_relevance: Array<"relevant" | "maybe">;
  min_confidence: number;
  max_candidates_per_run: number;
  content_source: SourcePostProcessingDeepAnalysisContentSource;
  output: SourcePostProcessingDeepAnalysisOutput;
}

export interface SourcePostProcessingRetrievalContextConfig {
  enabled: boolean;
  domains: SourcePostProcessingRetrievalDomain[];
  query?: string;
  max_results_per_domain: number;
  mode: SourcePostProcessingRetrievalMode;
}

export interface SourcePostProcessingRelevanceDecisionPolicy {
  relevant?: string;
  maybe?: string;
  not_relevant?: string;
}

export interface SourcePostProcessingProjectCriteria {
  include_keywords: string[];
  exclude_keywords: string[];
  domain_criteria: Record<string, string[]>;
  date_range_start: string | null;
  date_range_end: string | null;
  source_restrictions: string[];
  required_evidence_fields: string[];
}

export interface SourcePostProcessingRelevanceProfile {
  enabled: boolean;
  objective?: string;
  include_criteria: string[];
  exclude_criteria: string[];
  must_have: string[];
  nice_to_have: string[];
  decision_policy?: SourcePostProcessingRelevanceDecisionPolicy;
  project_criteria?: SourcePostProcessingProjectCriteria;
}

export interface SourcePostProcessingTriggerConfig {
  min_new_items: number;
  cooldown_seconds: number;
  cron?: string;
  /** Any time rule (`ScheduleSpec`); replaces `cron` when present (`automations/schedule.ts`). */
  schedule?: ScheduleSpec;
  timezone: string;
  skip_when_no_new_items: boolean;
}

export interface SourcePostProcessingRuleRow {
  id: string;
  space_id: string;
  source_channel_id: string;
  agent_id: string;
  project_id: string | null;
  name: string;
  status: SourcePostProcessingRuleStatus;
  trigger_type: SourcePostProcessingTriggerType;
  trigger_config_json: Record<string, unknown>;
  input_config_json: Record<string, unknown>;
  actions_json: Record<string, unknown>;
  cursor_json: Record<string, unknown> | null;
  last_fired_at: unknown;
  created_by_user_id: string;
  responsible_user_id: string;
  created_at: unknown;
  updated_at: unknown;
  next_run_at?: unknown;
}

interface SourcePostProcessingRunRow {
  id: string;
  space_id: string;
  rule_id: string | null;
  source_channel_id: string;
  agent_id: string;
  project_id: string | null;
  agent_run_id: string | null;
  triggered_by_user_id: string | null;
  trigger_type: SourcePostProcessingTriggerType;
  status: SourcePostProcessingRunStatus;
  input_item_ids_json: unknown;
  input_evidence_ids_json: unknown;
  output_artifact_ids_json: unknown;
  output_proposal_ids_json: unknown;
  output_job_ids_json: unknown;
  cursor_before_json: unknown;
  cursor_after_json: unknown;
  retrieval_context_json: unknown;
  item_decisions_json: unknown;
  summary: string | null;
  error_json: unknown;
  started_at: unknown;
  completed_at: unknown;
  created_at: unknown;
}

interface SourcePostProcessingItemDecisionRow {
  id: string;
  space_id: string;
  source_channel_id: string;
  rule_id: string | null;
  run_id: string;
  project_id: string | null;
  source_item_id: string;
  research_question_version: number;
  relevance: SourcePostProcessingItemRelevance;
  confidence: number | null;
  reason: string | null;
  matched_context_refs_json: unknown;
  review_status: SourcePostProcessingDecisionReviewStatus;
  action_json: unknown;
  created_at: unknown;
  updated_at: unknown;
  item_title?: string | null;
  item_source_uri?: string | null;
  item_source_domain?: string | null;
  item_author?: string | null;
  item_read_status?: string | null;
  item_content_state?: string | null;
  rule_name?: string | null;
  run_status?: string | null;
  run_created_at?: unknown;
}

export interface SourcePostProcessingRuleOut {
  id: string;
  space_id: string;
  source_channel_id: string;
  agent_id: string;
  project_id: string | null;
  name: string;
  status: SourcePostProcessingRuleStatus;
  trigger_type: SourcePostProcessingTriggerType;
  trigger_config_json: SourcePostProcessingTriggerConfig;
  input_config_json: SourcePostProcessingInputConfig;
  actions_json: SourcePostProcessingActions;
  cursor_json: Record<string, unknown> | null;
  last_fired_at: string | null;
  next_run_at: string | null;
  /** Provenance only: who first created it. */
  created_by_user_id: string;
  /** Who its unattended runs are for (ADR 0039 §1): whoever last set it up, changed it or turned it back on. */
  responsible_user_id: string;
  created_at: string;
  updated_at: string;
}

export interface SourcePostProcessingRunOut {
  id: string;
  space_id: string;
  rule_id: string | null;
  source_channel_id: string;
  agent_id: string;
  project_id: string | null;
  agent_run_id: string | null;
  triggered_by_user_id: string | null;
  trigger_type: SourcePostProcessingTriggerType;
  status: SourcePostProcessingRunStatus;
  input_item_ids: string[];
  input_evidence_ids: string[];
  output_artifact_ids: string[];
  output_proposal_ids: string[];
  output_job_ids: string[];
  cursor_before_json: Record<string, unknown> | null;
  cursor_after_json: Record<string, unknown> | null;
  retrieval_context_json: Record<string, unknown>;
  item_decisions_json: Record<string, unknown>[];
  summary: string | null;
  error_json: Record<string, unknown> | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
}

export interface SourcePostProcessingItemDecisionOut {
  id: string;
  space_id: string;
  source_channel_id: string;
  rule_id: string | null;
  run_id: string;
  project_id: string | null;
  source_item_id: string;
  research_question_version: number;
  relevance: SourcePostProcessingItemRelevance;
  confidence: number | null;
  reason: string | null;
  matched_context_refs: Record<string, unknown>[];
  review_status: SourcePostProcessingDecisionReviewStatus;
  action_json: Record<string, unknown>;
  item: {
    title: string | null;
    source_uri: string | null;
    source_domain: string | null;
    author: string | null;
    read_status: string;
    content_state: string | null;
  };
  rule_name: string | null;
  run_status: string | null;
  run_created_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SourcePostProcessingBacklogRuleOut {
  rule_id: string;
  rule_name: string;
  status: SourcePostProcessingRuleStatus;
  trigger_type: SourcePostProcessingTriggerType;
  pending_item_count: number;
  batch_size: number;
  max_batches_per_event: number;
  cursor_json: Record<string, unknown> | null;
  last_fired_at: string | null;
  last_run: SourcePostProcessingRunOut | null;
  last_success_run: SourcePostProcessingRunOut | null;
  last_failed_run: SourcePostProcessingRunOut | null;
}

export interface SourcePostProcessingBacklogOut {
  source_channel_id: string;
  rules: SourcePostProcessingBacklogRuleOut[];
}

/** One row of the space-level Brief reading stream: a source connection's
 *  aggregated output for one local day. See listBriefings/getBriefing and
 *  .agent/modules/brief.md. */
export interface SourcePostProcessingBriefingDaySummaryOut {
  source_channel_id: string;
  connection_name: string;
  project_id: string | null;
  date: string;
  run_ids: string[];
  run_count: number;
  item_decision_counts: { relevant: number; maybe: number; not_relevant: number };
  digest_artifact_id: string | null;
  digest_preview: string | null;
  latest_run_created_at: string;
}

export interface SourcePostProcessingBriefingDetailOut {
  source_channel_id: string;
  connection_name: string;
  project_id: string | null;
  date: string;
  runs: Array<{ run_id: string; status: SourcePostProcessingRunStatus; created_at: string; summary: string | null }>;
  digests: Array<{ run_id: string; artifact_id: string; title: string; content: string }>;
  item_summaries: Array<{ source_item_id: string; artifact_id: string; title: string; content: string }>;
  item_decisions: SourcePostProcessingItemDecisionOut[];
}

export interface SourceWatermark {
  created_at: string;
  id: string;
}

export interface SourcePostProcessingInputBatch {
  items: SourceItemRow[];
  evidence: EvidenceRow[];
  cursorBefore: SourceWatermark | null;
  cursorAfter: SourceWatermark | null;
}

const RULE_COLUMNS = `
  id, space_id, source_channel_id, agent_id, project_id, name, status,
  trigger_type, trigger_config_json, input_config_json, actions_json,
  cursor_json, last_fired_at, created_by_user_id, responsible_user_id, created_at, updated_at
`;

const RUN_COLUMNS = `
  id, space_id, rule_id, source_channel_id, agent_id, project_id, agent_run_id,
  triggered_by_user_id, trigger_type, status, input_item_ids_json,
  input_evidence_ids_json, output_artifact_ids_json, output_proposal_ids_json,
  output_job_ids_json, cursor_before_json, cursor_after_json, summary, error_json,
  retrieval_context_json, item_decisions_json, started_at, completed_at, created_at
`;

const RUN_STATUS_COLUMNS = `
  id, space_id, rule_id, source_channel_id, agent_id, project_id,
  triggered_by_user_id, trigger_type, status, started_at, completed_at, created_at
`;

type RunStatusRow = Pick<SourcePostProcessingRunRow,
  "id" | "space_id" | "rule_id" | "source_channel_id" | "agent_id" | "project_id"
  | "triggered_by_user_id" | "trigger_type" | "status" | "started_at" | "completed_at" | "created_at"
>;

const DECISION_COLUMNS = `
  d.id, d.space_id, d.source_channel_id, d.rule_id, d.run_id, d.project_id,
  d.source_item_id, d.research_question_version, d.relevance, d.confidence, d.reason,
  d.matched_context_refs_json, d.review_status,
  d.action_json, d.created_at, d.updated_at,
  ii.title AS item_title, ii.source_uri AS item_source_uri,
  ii.source_domain AS item_source_domain, ii.author AS item_author,
  'unread'::varchar AS item_read_status,
  ii.content_state AS item_content_state,
  r.name AS rule_name, pr.status AS run_status, pr.created_at AS run_created_at
`;

function decisionColumnsWithAccess(userExpr: string): string {
  return `${DECISION_COLUMNS},
  ${contentAccessLevelSql({ definition: POST_PROCESSING_SOURCE_ACCESS, alias: "ii", userExpr })} AS effective_access_level`;
}

const DECISION_COLUMNS_WITH_USER_STATE = `
  d.id, d.space_id, d.source_channel_id, d.rule_id, d.run_id, d.project_id,
  d.source_item_id, d.research_question_version, d.relevance, d.confidence, d.reason,
  d.matched_context_refs_json, d.review_status,
  d.action_json, d.created_at, d.updated_at,
  ii.title AS item_title, ii.source_uri AS item_source_uri,
  ii.source_domain AS item_source_domain, ii.author AS item_author,
  COALESCE(sius.read_status, 'unread') AS item_read_status,
  ii.content_state AS item_content_state,
  r.name AS rule_name, pr.status AS run_status, pr.created_at AS run_created_at
`;

/** Bounded recency window for the briefing list's in-app grouping — see
 *  listBriefings' doc comment for why this isn't an exact SQL GROUP BY. */
const BRIEFING_LIST_WINDOW_RUNS = 500;
const BRIEFING_LOCAL_DAY = "(pr.created_at AT TIME ZONE COALESCE(r.input_config_json->>'timezone', 'UTC'))::date::text";

function briefingSourceReadable(user: '$2' | '$4'): string {
  return `sch.status <> 'archived' AND ${connectionAdmitsReaderClause("sc", user)}
    AND (pr.project_id IS NULL OR ${projectReadAccessSql("pr.space_id", "pr.project_id", user)})`;
}

/** Row `row` (with `space_id`, `source_channel_id`) belongs to a live channel whose Source connection still admits `user`. */
export function channelAdmitsReader(row: string, user: string): string {
  return `EXISTS (
    SELECT 1 FROM source_channels channel
    JOIN source_connections connection
      ON connection.space_id = channel.space_id AND connection.id = channel.source_connection_id
    WHERE channel.space_id = ${row}.space_id AND channel.id = ${row}.source_channel_id
      AND channel.status <> 'archived' AND ${connectionAdmitsReaderClause("connection", user)}
  )`;
}

/** Row `row` is personal, or of a Project `user` still reads. */
export function processingProjectReadable(row: string, user: string): string {
  return `(${row}.project_id IS NULL OR ${projectReadAccessSql(`${row}.space_id`, `${row}.project_id`, user)})`;
}

interface BriefingRunRow {
  run_id: string;
  source_channel_id: string;
  connection_name: string;
  project_id: string | null;
  output_artifact_ids_json: unknown;
  created_at: unknown;
  local_date: string;
}

interface BriefingRunDetailRow {
  run_id: string;
  connection_name: string;
  project_id: string | null;
  status: SourcePostProcessingRunStatus;
  output_artifact_ids_json: unknown;
  created_at: unknown;
}

interface BriefingArtifactRow {
  id: string;
  title: string;
  content: string | null;
  metadata_json: unknown;
}

function firstBriefingArtifact(ids: readonly string[], artifacts: ReadonlyMap<string, BriefingArtifactRow>): BriefingArtifactRow | undefined {
  for (const id of ids) {
    const artifact = artifacts.get(id);
    if (artifact) return artifact;
  }
  return undefined;
}

interface DailyBriefingActivityRunRow {
  run_id: string;
  source_channel_id: string;
  connection_name: string;
  connection_id: string;
  connection_visibility: string;
  owner_user_id: string;
  triggered_by_user_id: string | null;
  project_id: string | null;
  output_artifact_ids_json: unknown;
  summary: string | null;
  created_at: unknown;
  local_date: string;
  config_json: unknown;
}

interface DailyBriefingActivityDayRunRow {
  run_id: string;
  project_id: string | null;
  output_artifact_ids_json: unknown;
  summary: string | null;
  created_at: unknown;
}

interface DailyBriefingDecisionCountRow {
  relevance: SourcePostProcessingItemRelevance;
  count: string;
}

/** In-memory grouping key for listBriefings; not part of the public output shape
 *  (hydrateBriefingSummaries maps these into SourcePostProcessingBriefingDaySummaryOut). */
interface BriefingBucket {
  source_channel_id: string;
  connection_name: string;
  project_id: string | null;
  date: string;
  run_ids: string[];
  artifact_ids: string[];
  latest_created_at: string;
}

/** Groups recency-ordered run rows by (source_channel_id, local_date), preserving
 *  the input's recency order across buckets (first occurrence of a key = most recent). */
function groupBriefingRuns(rows: BriefingRunRow[]): BriefingBucket[] {
  const order: string[] = [];
  const byKey = new Map<string, BriefingBucket>();
  for (const row of rows) {
    const key = `${row.source_channel_id}::${row.local_date}`;
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = {
        source_channel_id: row.source_channel_id,
        connection_name: row.connection_name,
        project_id: row.project_id,
        date: row.local_date,
        run_ids: [],
        artifact_ids: [],
        latest_created_at: timestampString(row.created_at) ?? "",
      };
      byKey.set(key, bucket);
      order.push(key);
    }
    bucket.run_ids.push(row.run_id);
    bucket.artifact_ids.push(...stringArray(row.output_artifact_ids_json));
  }
  return order.map((key) => byKey.get(key)!);
}

/** Strips common markdown syntax for a short list-view preview; the full digest
 *  is rendered through MarkdownReader (apps/web) once the user opens the day. */
function digestPreviewFromMarkdown(markdown: string, maxLen = 220): string {
  const stripped = markdown
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`>#-]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return stripped.length > maxLen ? `${stripped.slice(0, maxLen).trimEnd()}…` : stripped;
}

function truncateText(value: string, maxLen: number): string {
  return value.length > maxLen ? `${value.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...` : value;
}

function decisionCountsSummary(counts: { relevant: number; maybe: number; not_relevant: number }): string {
  const total = counts.relevant + counts.maybe + counts.not_relevant;
  if (total === 0) return "No item decisions yet.";
  return `${total} items screened: ${counts.relevant} relevant, ${counts.maybe} maybe, ${counts.not_relevant} not relevant.`;
}

function dailyBriefingTitle(
  connectionName: string,
  date: string,
  counts: { relevant: number; maybe: number; not_relevant: number },
): string {
  const total = counts.relevant + counts.maybe + counts.not_relevant;
  const suffix = total > 0
    ? ` (${counts.relevant} relevant, ${counts.maybe} maybe, ${counts.not_relevant} not relevant)`
    : "";
  return truncateText(`${connectionName} - ${date} briefing${suffix}`, 512);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class PgSourcePostProcessingRepository {
  private readonly scheduler: PgSchedulerTaskStore;

  constructor(private readonly db: Queryable) {
    this.scheduler = new PgSchedulerTaskStore(db);
  }

  async getConnection(spaceId: string, connectionId: string): Promise<SourceConnectionRow | null> {
    const result = await this.db.query<SourceConnectionRow>(
      `SELECT sc.*, c.connector_key, c.connector_type, c.ingestion_mode,
              ch.id AS source_channel_id
         FROM source_channels ch
         JOIN source_connections sc ON sc.id = ch.source_connection_id
         JOIN source_provider_connectors spc ON spc.id = sc.provider_connector_id
         JOIN source_connectors c ON c.id = spc.connector_id
        WHERE ch.space_id = $1 AND ch.id = $2 AND ch.status <> 'archived'
          AND sc.deleted_at IS NULL
        LIMIT 1`,
      [spaceId, connectionId],
    );
    return result.rows[0] ?? null;
  }

  async getRule(spaceId: string, ruleId: string): Promise<SourcePostProcessingRuleRow | null> {
    const result = await this.db.query<SourcePostProcessingRuleRow>(
      `SELECT ${RULE_COLUMNS}
         FROM source_post_processing_rules
        WHERE space_id = $1 AND id = $2
        LIMIT 1`,
      [spaceId, ruleId],
    );
    return result.rows[0] ? this.withSchedule(result.rows[0]) : null;
  }

  async listRules(spaceId: string, connectionId: string, userId: string): Promise<SourcePostProcessingRuleOut[]> {
    const result = await this.db.query<SourcePostProcessingRuleRow>(
      `SELECT ${RULE_COLUMNS}
         FROM source_post_processing_rules
        WHERE space_id = $1 AND source_channel_id = $2
          AND ${channelAdmitsReader("source_post_processing_rules", "$3")}
          AND ${processingProjectReadable("source_post_processing_rules", "$3")}
        ORDER BY created_at DESC, id DESC`,
      [spaceId, connectionId, userId],
    );
    const tasks = await this.scheduler.getByKeys(SOURCE_POST_PROCESSING_TASK_TYPE, result.rows.map(row => row.id));
    return result.rows.map(row => ruleOut({ ...row, next_run_at: tasks.get(row.id)?.next_run_at ?? null }));
  }

  async listActiveRulesForSource(
    spaceId: string,
    connectionId: string,
    triggerType: SourcePostProcessingTriggerType,
  ): Promise<SourcePostProcessingRuleRow[]> {
    const result = await this.db.query<SourcePostProcessingRuleRow>(
      `SELECT ${RULE_COLUMNS}
         FROM source_post_processing_rules
        WHERE space_id = $1
          AND source_channel_id = $2
          AND trigger_type = $3
          AND status = 'active'
        ORDER BY created_at ASC, id ASC`,
      [spaceId, connectionId, triggerType],
    );
    return result.rows;
  }

  async listRuns(
    spaceId: string,
    connectionId: string,
    userId: string,
    limit: number,
    offset: number,
  ): Promise<{ items: SourcePostProcessingRunOut[]; total: number; limit: number; offset: number }> {
    const where = `space_id = $1 AND source_channel_id = $2
      AND ${channelAdmitsReader("source_post_processing_runs", "$3")}
      AND ${processingProjectReadable("source_post_processing_runs", "$3")}`;
    const total = await this.db.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM source_post_processing_runs WHERE ${where}`,
      [spaceId, connectionId, userId],
    );
    const result = await this.db.query<RunStatusRow>(
      `SELECT ${RUN_STATUS_COLUMNS} FROM source_post_processing_runs WHERE ${where}
        ORDER BY created_at DESC, id DESC LIMIT $4 OFFSET $5`,
      [spaceId, connectionId, userId, limit, offset],
    );
    return page(result.rows.map(runStatusOut), countFromRow(total.rows[0]), limit, offset);
  }

  async backlog(spaceId: string, connectionId: string, userId: string): Promise<SourcePostProcessingBacklogOut> {
    const rulesResult = await this.db.query<SourcePostProcessingRuleRow>(
      `SELECT ${RULE_COLUMNS}
         FROM source_post_processing_rules
        WHERE space_id = $1
          AND source_channel_id = $2
          AND status <> 'archived'
          AND ${channelAdmitsReader("source_post_processing_rules", "$3")}
          AND ${processingProjectReadable("source_post_processing_rules", "$3")}
        ORDER BY created_at ASC, id ASC`,
      [spaceId, connectionId, userId],
    );
    const rules: SourcePostProcessingBacklogRuleOut[] = [];
    for (const rule of rulesResult.rows) {
      const inputConfig = normalizeInputConfig(rule.input_config_json);
      const [pendingItemCount, recentRuns] = await Promise.all([
        this.countPendingItemsForRule(rule, userId),
        this.recentRunsForRule(spaceId, rule.id, userId),
      ]);
      rules.push({
        rule_id: rule.id,
        rule_name: rule.name,
        status: rule.status,
        trigger_type: rule.trigger_type,
        pending_item_count: pendingItemCount,
        batch_size: inputConfig.item_limit,
        max_batches_per_event: inputConfig.max_batches_per_event,
        cursor_json: null,
        last_fired_at: timestampString(rule.last_fired_at),
        last_run: recentRuns[0] ?? null,
        last_success_run: recentRuns.find((run) => run.status === "succeeded") ?? null,
        last_failed_run: recentRuns.find((run) => run.status === "failed") ?? null,
      });
    }
    return { source_channel_id: connectionId, rules };
  }

  async listDecisions(input: {
    spaceId: string;
    userId: string;
    connectionId?: string | null;
    projectId?: string | null;
    ruleId?: string | null;
    relevance?: SourcePostProcessingItemRelevance | null;
    excludeNotRelevant?: boolean;
    reviewStatus?: SourcePostProcessingDecisionReviewStatus | null;
    limit: number;
    offset: number;
  }): Promise<{ items: SourcePostProcessingItemDecisionOut[]; total: number; limit: number; offset: number }> {
    const { where, params } = decisionListWhere(input);
    const total = await this.db.query<{ total: string }>(
      `SELECT count(*)::text AS total
         FROM source_post_processing_item_decisions d
         JOIN source_items ii
           ON ii.space_id = d.space_id
          AND ii.id = d.source_item_id
        WHERE ${where}`,
      params,
    );
    const result = await this.db.query<WithAccessLevel<SourcePostProcessingItemDecisionRow>>(
      `SELECT ${decisionColumnsWithAccess("$2")}
         FROM source_post_processing_item_decisions d
         JOIN source_items ii
           ON ii.space_id = d.space_id
          AND ii.id = d.source_item_id
         LEFT JOIN source_post_processing_rules r
           ON r.space_id = d.space_id
          AND r.id = d.rule_id
         LEFT JOIN source_post_processing_runs pr
           ON pr.space_id = d.space_id
          AND pr.id = d.run_id
        WHERE ${where}
        ORDER BY d.created_at DESC, d.id DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, input.limit, input.offset],
    );
    const items = await this.readDecisionContext(input.spaceId, input.userId, result.rows);
    return page(items, countFromRow(total.rows[0]), input.limit, input.offset);
  }

  async getDecision(spaceId: string, userId: string, decisionId: string): Promise<SourcePostProcessingItemDecisionOut | null> {
    const result = await this.db.query<WithAccessLevel<SourcePostProcessingItemDecisionRow>>(
      `SELECT ${decisionColumnsWithAccess("$2")}
         FROM source_post_processing_item_decisions d
         JOIN source_items ii
           ON ii.space_id = d.space_id
          AND ii.id = d.source_item_id
         LEFT JOIN source_post_processing_rules r
           ON r.space_id = d.space_id
          AND r.id = d.rule_id
         LEFT JOIN source_post_processing_runs pr
           ON pr.space_id = d.space_id
          AND pr.id = d.run_id
        WHERE d.space_id = $1 AND d.id = $3
          AND ${sourceItemReadableClause("ii", "$2", false)}
          AND ${processingProjectReadable("d", "$2")}
          AND ${channelAdmitsReader("d", "$2")}
        LIMIT 1`,
      [spaceId, userId, decisionId],
    );
    return (await this.readDecisionContext(spaceId, userId, result.rows))[0] ?? null;
  }

  /**
   * Space-level briefing stream: one entry per (source connection, local day)
   * that had at least one succeeded post-processing run. This is a read
   * model over existing runs/artifacts/decisions. "Local day" uses the firing
   * rule's `input_config.timezone` (UTC when the run has no rule or the rule
   * has none set).
   *
   * Pagination note: buckets are grouped in application code over a bounded
   * recency window (`BRIEFING_LIST_WINDOW_RUNS`), not an exact SQL GROUP BY
   * over the full history. Brief is a recency-oriented reading stream, not
   * an archival browser (Artifacts/the per-source Runs tab are); this keeps
   * the query simple while still being correct for the windowed range.
   */
  async listBriefings(input: {
    spaceId: string;
    userId: string;
    connectionId?: string | null;
    projectId?: string | null;
    date?: string | null;
    limit: number;
    offset: number;
  }): Promise<{ items: SourcePostProcessingBriefingDaySummaryOut[]; total: number; limit: number; offset: number }> {
    const params: unknown[] = [input.spaceId, input.userId];
    const clauses = ["pr.space_id = $1", "pr.status = 'succeeded'", "scus.status = 'subscribed'", "scus.digest_enabled = true", briefingSourceReadable("$2")];
    if (input.connectionId) {
      params.push(input.connectionId);
      clauses.push(`pr.source_channel_id = $${params.length}`);
    }
    if (input.projectId) {
      params.push(input.projectId);
      clauses.push(`pr.project_id = $${params.length}`);
    }
    if (input.date) {
      params.push(input.date);
      clauses.push(`${BRIEFING_LOCAL_DAY} = $${params.length}`);
    }
    params.push(BRIEFING_LIST_WINDOW_RUNS);
    const result = await this.db.query<BriefingRunRow>(
      `SELECT pr.id AS run_id, pr.source_channel_id, sc.name AS connection_name,
              pr.project_id, pr.output_artifact_ids_json, pr.created_at,
              ${BRIEFING_LOCAL_DAY} AS local_date
         FROM source_post_processing_runs pr
         JOIN source_channels sch
           ON sch.space_id = pr.space_id AND sch.id = pr.source_channel_id
         JOIN source_connections sc
           ON sc.space_id = sch.space_id AND sc.id = sch.source_connection_id
         JOIN source_channel_user_subscriptions scus
           ON scus.space_id = pr.space_id
          AND scus.source_channel_id = sch.id
          AND scus.user_id = $2
         LEFT JOIN source_post_processing_rules r
           ON r.space_id = pr.space_id AND r.id = pr.rule_id
        WHERE ${clauses.join(" AND ")}
        ORDER BY pr.created_at DESC
        LIMIT $${params.length}`,
      params,
    );
    const buckets = groupBriefingRuns(result.rows);
    const total = buckets.length;
    const pageBuckets = buckets.slice(input.offset, input.offset + input.limit);
    const items = await this.hydrateBriefingSummaries(input.spaceId, input.userId, pageBuckets);
    return page(items, total, input.limit, input.offset);
  }

  /** Full detail for one (source connection, local day) briefing: every digest and
   *  per-item summary artifact produced that day, plus the day's item decisions. */
  async getBriefing(input: {
    spaceId: string;
    userId: string;
    connectionId: string;
    date: string;
  }): Promise<SourcePostProcessingBriefingDetailOut | null> {
    const runsResult = await this.db.query<BriefingRunDetailRow>(
      `SELECT pr.id AS run_id, sc.name AS connection_name, pr.project_id,
              pr.status, pr.output_artifact_ids_json, pr.created_at
         FROM source_post_processing_runs pr
         JOIN source_channels sch
           ON sch.space_id = pr.space_id AND sch.id = pr.source_channel_id
         JOIN source_connections sc
           ON sc.space_id = sch.space_id AND sc.id = sch.source_connection_id
         JOIN source_channel_user_subscriptions scus
           ON scus.space_id = pr.space_id
          AND scus.source_channel_id = sch.id
          AND scus.user_id = $4
         LEFT JOIN source_post_processing_rules r
           ON r.space_id = pr.space_id AND r.id = pr.rule_id
        WHERE pr.space_id = $1
          AND pr.source_channel_id = $2
          AND pr.status = 'succeeded'
          AND scus.status = 'subscribed'
          AND scus.digest_enabled = true
          AND ${briefingSourceReadable("$4")}
          AND ${BRIEFING_LOCAL_DAY} = $3
        ORDER BY pr.created_at DESC`,
      [input.spaceId, input.connectionId, input.date, input.userId],
    );
    if (runsResult.rows.length === 0) return null;

    const artifactIds = uniqueStrings(runsResult.rows.flatMap((row) => stringArray(row.output_artifact_ids_json)));
    const artifacts = await this.readBriefingArtifacts(input.spaceId, input.userId, artifactIds);
    const digestsById = new Map(artifacts.filter(row => recordValue(row.metadata_json)?.action === "batch_digest").map(row => [row.id, row]));

    // artifacts.run_id is the underlying agent run id, not
    // source_post_processing_runs.id — map each artifact back to the
    // post-processing run id via output_artifact_ids_json membership instead
    // of the artifact row's own run_id column.
    const postProcessingRunIdByArtifact = new Map<string, string>();
    for (const row of runsResult.rows) {
      for (const artifactId of stringArray(row.output_artifact_ids_json)) {
        postProcessingRunIdByArtifact.set(artifactId, row.run_id);
      }
    }

    const digests: SourcePostProcessingBriefingDetailOut["digests"] = [];
    const itemSummaries: SourcePostProcessingBriefingDetailOut["item_summaries"] = [];
    for (const row of artifacts) {
      const metadata = recordValue(row.metadata_json);
      const action = stringValue(metadata?.action);
      const runId = postProcessingRunIdByArtifact.get(row.id) ?? "";
      if (action === "batch_digest") {
        digests.push({ run_id: runId, artifact_id: row.id, title: row.title, content: row.content ?? "" });
      } else if (action === "per_item_summary") {
        const sourceItemId = stringValue(metadata?.source_item_id);
        if (sourceItemId) {
          itemSummaries.push({ source_item_id: sourceItemId, artifact_id: row.id, title: row.title, content: row.content ?? "" });
        }
      }
    }

    const runIds = runsResult.rows.map((row) => row.run_id);
    const decisionsResult = await this.db.query<WithAccessLevel<SourcePostProcessingItemDecisionRow>>(
      `SELECT ${DECISION_COLUMNS_WITH_USER_STATE},
              ${contentAccessLevelSql({ definition: POST_PROCESSING_SOURCE_ACCESS, alias: "ii", userExpr: "$3" })} AS effective_access_level
         FROM source_post_processing_item_decisions d
         JOIN source_items ii
           ON ii.space_id = d.space_id AND ii.id = d.source_item_id
         LEFT JOIN source_item_user_states sius
           ON sius.space_id = d.space_id
          AND sius.source_item_id = d.source_item_id
          AND sius.user_id = $3
         LEFT JOIN source_post_processing_rules r
           ON r.space_id = d.space_id AND r.id = d.rule_id
         LEFT JOIN source_post_processing_runs pr
           ON pr.space_id = d.space_id AND pr.id = d.run_id
        WHERE d.space_id = $1 AND d.run_id = ANY($2::text[])
          AND ${sourceItemReadableClause("ii", "$3", false)}
        ORDER BY d.created_at DESC, d.id DESC`,
      [input.spaceId, runIds, input.userId],
    );

    const first = runsResult.rows[0]!;
    return {
      source_channel_id: input.connectionId,
      connection_name: first.connection_name,
      project_id: first.project_id,
      date: input.date,
      runs: runsResult.rows.map((row) => {
        // Derive the read-side summary from a body this reader actually
        // received. The stored Run summary can contain other outputs.
        const digest = firstBriefingArtifact(stringArray(row.output_artifact_ids_json), digestsById);
        return {
          run_id: row.run_id,
          status: row.status,
          created_at: timestampString(row.created_at) ?? "",
          summary: digest?.content ? excerptHead(digest.content, 1000) : null,
        };
      }),
      digests,
      item_summaries: itemSummaries,
      item_decisions: await this.readDecisionContext(input.spaceId, input.userId, decisionsResult.rows, artifacts),
    };
  }

  private async readDecisionContext(
    spaceId: string,
    userId: string,
    rows: WithAccessLevel<SourcePostProcessingItemDecisionRow>[],
    releasedArtifacts?: BriefingArtifactRow[],
  ): Promise<SourcePostProcessingItemDecisionOut[]> {
    if (rows.length === 0) return [];
    const runIds = uniqueStrings(rows.map(row => row.run_id));
    const runs = await this.db.query<{ id: string; output_artifact_ids_json: unknown }>(
      `SELECT pr.id, pr.output_artifact_ids_json
         FROM source_post_processing_runs pr
        WHERE pr.space_id = $1 AND pr.id = ANY($2::text[])
          AND (pr.project_id IS NULL OR ${projectReadAccessSql("pr.space_id", "pr.project_id", "$3")})`,
      [spaceId, runIds, userId],
    );
    const outputs = new Map(runs.rows.map(run => [run.id, new Set(stringArray(run.output_artifact_ids_json))]));
    const artifacts = releasedArtifacts ?? await this.readBriefingArtifacts(spaceId, userId, uniqueStrings(runs.rows.flatMap(run => stringArray(run.output_artifact_ids_json))));
    const verifiedContextByRun = new Map<string, Set<string>>();
    for (const artifact of artifacts) {
      const metadata = recordValue(artifact.metadata_json);
      const runId = stringValue(metadata?.source_post_processing_run_id);
      if (runId && outputs.get(runId)?.has(artifact.id)
        && metadata?.generated_by === "source_post_processing"
        && Array.isArray(metadata.input_item_ids) && Array.isArray(metadata.input_evidence_ids)
        && Array.isArray(metadata.retrieval_context_refs)) {
        verifiedContextByRun.set(runId, new Set(stringArray(metadata.retrieval_context_refs)));
      }
    }
    return rows.map(row => {
      const decision = decisionOut(row);
      const verified = verifiedContextByRun.get(row.run_id);
      const refs = decision.matched_context_refs.map(entry => ({ ...entry, ref: stringValue(entry.ref)?.trim() }));
      const readable = verified && !bodyWithheld(row.effective_access_level)
        && refs.every(entry => entry.ref && verified.has(entry.ref));
      return readable ? { ...decision, matched_context_refs: refs } : { ...decision, reason: null, matched_context_refs: [] };
    });
  }

  private async readBriefingArtifacts(spaceId: string, userId: string, ids: string[], previewGroups?: string[][]): Promise<BriefingArtifactRow[]> {
    if (ids.length === 0) return [];
    const candidates = await this.db.query<Omit<BriefingArtifactRow, "content">>(
      `SELECT a.id, a.title, a.metadata_json
         FROM artifacts a
        WHERE a.space_id = $1 AND a.id = ANY($2::text[])
          AND ${artifactReadSql("$3")}
          AND (a.metadata_json->>'action' = 'batch_digest'
            OR (NOT $4::boolean AND a.metadata_json->>'action' = 'per_item_summary'))`,
      [spaceId, ids, userId, Boolean(previewGroups)],
    );
    const candidatesById = new Map(candidates.rows.map(row => [row.id, row]));
    const checked = new Map<string, BriefingArtifactRow | null>();
    const groups = previewGroups ?? [candidates.rows.map(row => row.id)];
    for (const group of groups) {
      for (const id of group) {
        const candidate = candidatesById.get(id);
        if (!candidate) continue;
        if (!checked.has(id)) {
          try {
            const body = await artifactBodyReleased(this.db, { spaceId, userId }, id);
            checked.set(id, body === null ? null : { ...candidate, content: body });
          } catch (error) {
            if (!(error instanceof HttpError && [404, 409].includes(error.statusCode))) throw error;
            checked.set(id, null);
          }
        }
        if (previewGroups && checked.get(id)) break;
      }
    }
    return [...checked.values()].filter((row): row is BriefingArtifactRow => row !== null);
  }

  private async hydrateBriefingSummaries(
    spaceId: string,
    userId: string,
    buckets: BriefingBucket[],
  ): Promise<SourcePostProcessingBriefingDaySummaryOut[]> {
    if (buckets.length === 0) return [];
    const runIds = uniqueStrings(buckets.flatMap((bucket) => bucket.run_ids));
    const artifactIds = uniqueStrings(buckets.flatMap((bucket) => bucket.artifact_ids));

    const [decisionCounts, digestArtifacts] = await Promise.all([
      this.db.query<{ run_id: string; relevance: SourcePostProcessingItemRelevance; count: string }>(
        `SELECT d.run_id, d.relevance, count(*)::text AS count
           FROM source_post_processing_item_decisions d
           JOIN source_items ii ON ii.space_id = d.space_id AND ii.id = d.source_item_id
          WHERE d.space_id = $1 AND d.run_id = ANY($2::text[])
            AND ${sourceItemReadableClause("ii", "$3", false)}
          GROUP BY d.run_id, d.relevance`,
        [spaceId, runIds, userId],
      ),
      this.readBriefingArtifacts(spaceId, userId, artifactIds, buckets.map(bucket => bucket.artifact_ids)),
    ]);

    const countsByRun = new Map<string, { relevant: number; maybe: number; not_relevant: number }>();
    for (const row of decisionCounts.rows) {
      const counts = countsByRun.get(row.run_id) ?? { relevant: 0, maybe: 0, not_relevant: 0 };
      counts[row.relevance] = Number(row.count);
      countsByRun.set(row.run_id, counts);
    }
    // Keyed by artifact id, not artifacts.run_id: that column is the underlying
    // agent run id, not source_post_processing_runs.id, so it can't be matched
    // against bucket.run_ids directly. Membership in the bucket's own collected
    // output_artifact_ids_json is the correct (and only) link back to a bucket.
    const digestById = new Map<string, BriefingArtifactRow>();
    for (const row of digestArtifacts) {
      digestById.set(row.id, row);
    }

    return buckets.map((bucket) => {
      const counts = { relevant: 0, maybe: 0, not_relevant: 0 };
      for (const runId of bucket.run_ids) {
        const runCounts = countsByRun.get(runId);
        if (!runCounts) continue;
        counts.relevant += runCounts.relevant;
        counts.maybe += runCounts.maybe;
        counts.not_relevant += runCounts.not_relevant;
      }
      const digest = firstBriefingArtifact(bucket.artifact_ids, digestById);
      return {
        source_channel_id: bucket.source_channel_id,
        connection_name: bucket.connection_name,
        project_id: bucket.project_id,
        date: bucket.date,
        run_ids: bucket.run_ids,
        run_count: bucket.run_ids.length,
        item_decision_counts: counts,
        digest_artifact_id: digest?.id ?? null,
        digest_preview: digest?.content ? digestPreviewFromMarkdown(digest.content) : null,
        latest_run_created_at: bucket.latest_created_at,
      };
    });
  }

  async createRule(input: {
    spaceId: string;
    sourceChannelId: string;
    agentId: string;
    projectId: string | null;
    name: string;
    triggerType: SourcePostProcessingTriggerType;
    triggerConfig: SourcePostProcessingTriggerConfig;
    inputConfig: SourcePostProcessingInputConfig;
    actions: SourcePostProcessingActions;
    createdByUserId: string;
  }): Promise<SourcePostProcessingRuleOut> {
    const write = async (db: Queryable) => {
      if (input.projectId) await lockActiveProjectForMutation(db, input.spaceId, input.projectId);
      const id = randomUUID();
      const now = new Date().toISOString();
      const result = await db.query<SourcePostProcessingRuleRow>(
        `INSERT INTO source_post_processing_rules (
           id, space_id, source_channel_id, agent_id, project_id, name, status,
           trigger_type, trigger_config_json, input_config_json, actions_json,
           cursor_json, created_by_user_id, responsible_user_id, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, 'active',
           $7, $8::jsonb, $9::jsonb, $10::jsonb,
           NULL, $11, $11, $12, $12
         )
         RETURNING ${RULE_COLUMNS}`,
        [
          id,
          input.spaceId,
          input.sourceChannelId,
          input.agentId,
          input.projectId,
          input.name,
          input.triggerType,
          JSON.stringify(input.triggerConfig),
          JSON.stringify(input.inputConfig),
          JSON.stringify(input.actions),
          input.createdByUserId,
          now,
        ],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Post-processing rule insert returned no row");
      const task = await new PgSourcePostProcessingRepository(db).upsertRuleSchedule(row, now);
      return ruleOut({ ...row, next_run_at: task?.next_run_at ?? null });
    };
    return withQueryableTransaction(this.db, write);
  }

  async updateRule(
    spaceId: string,
    ruleId: string,
    patch: {
      name?: string;
      agentId?: string;
      projectId?: string | null;
      status?: SourcePostProcessingRuleStatus;
      triggerType?: SourcePostProcessingTriggerType;
      triggerConfig?: SourcePostProcessingTriggerConfig;
      inputConfig?: SourcePostProcessingInputConfig;
      actions?: SourcePostProcessingActions;
      responsibleUserId?: string;
    },
  ): Promise<SourcePostProcessingRuleOut> {
    return withQueryableTransaction(this.db, (db) =>
      new PgSourcePostProcessingRepository(db).updateRuleLocked(spaceId, ruleId, patch));
  }

  private async updateRuleLocked(
    spaceId: string,
    ruleId: string,
    patch: {
      name?: string;
      agentId?: string;
      projectId?: string | null;
      status?: SourcePostProcessingRuleStatus;
      triggerType?: SourcePostProcessingTriggerType;
      triggerConfig?: SourcePostProcessingTriggerConfig;
      inputConfig?: SourcePostProcessingInputConfig;
      actions?: SourcePostProcessingActions;
      responsibleUserId?: string;
    },
  ): Promise<SourcePostProcessingRuleOut> {
    const existing = await this.getRule(spaceId, ruleId);
    if (!existing) throw new HttpError(404, "Post-processing rule not found");
    const projectIds = [...new Set([existing.project_id, patch.projectId].filter((id): id is string => Boolean(id)))].sort();
    for (const projectId of projectIds) await lockActiveProjectForMutation(this.db, spaceId, projectId);
    const now = new Date().toISOString();
    const setProject = patch.projectId !== undefined;
    const result = await this.db.query<SourcePostProcessingRuleRow>(
      `UPDATE source_post_processing_rules
          SET name = COALESCE($3, name),
              agent_id = COALESCE($4, agent_id),
              project_id = CASE WHEN $5::boolean THEN $6 ELSE project_id END,
              status = COALESCE($7, status),
              trigger_type = COALESCE($8, trigger_type),
              trigger_config_json = COALESCE($9::jsonb, trigger_config_json),
              input_config_json = COALESCE($10::jsonb, input_config_json),
              actions_json = COALESCE($11::jsonb, actions_json),
              responsible_user_id = COALESCE($13, responsible_user_id),
              updated_at = $12
        WHERE space_id = $1 AND id = $2
        RETURNING ${RULE_COLUMNS}`,
      [
        spaceId,
        ruleId,
        patch.name ?? null,
        patch.agentId ?? null,
        setProject,
        patch.projectId ?? null,
        patch.status ?? null,
        patch.triggerType ?? null,
        patch.triggerConfig ? JSON.stringify(patch.triggerConfig) : null,
        patch.inputConfig ? JSON.stringify(patch.inputConfig) : null,
        patch.actions ? JSON.stringify(patch.actions) : null,
        now,
        patch.responsibleUserId ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new HttpError(404, "Post-processing rule not found");
    const task = await this.upsertRuleSchedule(row, now);
    return ruleOut({ ...row, next_run_at: task?.next_run_at ?? null });
  }

  async getDeepAnalysisParent(spaceId: string, runId: string): Promise<Pick<SourcePostProcessingRunRow, "rule_id" | "source_channel_id" | "project_id" | "trigger_type" | "triggered_by_user_id"> | null> {
    const { rows } = await this.db.query<Pick<SourcePostProcessingRunRow, "rule_id" | "source_channel_id" | "project_id" | "trigger_type" | "triggered_by_user_id">>(
      `SELECT rule_id, source_channel_id, project_id, trigger_type, triggered_by_user_id FROM source_post_processing_runs WHERE space_id=$1 AND id=$2`,
      [spaceId, runId],
    );
    return rows[0] ?? null;
  }

  async createRun(input: {
    spaceId: string;
    ruleId: string | null;
    sourceChannelId: string;
    agentId: string;
    projectId: string | null;
    triggeredByUserId: string | null;
    triggerType: SourcePostProcessingTriggerType;
    inputItemIds: string[];
    inputEvidenceIds: string[];
    cursorBefore: SourceWatermark | null;
    cursorAfter: SourceWatermark | null;
    expectedRuleFingerprint?: string;
    expectedBoundProjectId?: string | null;
  }): Promise<SourcePostProcessingRunRow> {
    return withQueryableTransaction(this.db, async (db) => {
      const repo = new PgSourcePostProcessingRepository(db);
      if (input.expectedBoundProjectId !== undefined) {
        if (!input.ruleId || input.projectId !== input.expectedBoundProjectId) throw new BoundSourceRuleChangedError();
        await repo.lockActiveBoundRule(input.spaceId, input.expectedBoundProjectId, input.ruleId, input.sourceChannelId, input.expectedRuleFingerprint);
      } else if (input.projectId) {
        await lockActiveProjectForMutation(db, input.spaceId, input.projectId);
      }
      if (input.expectedRuleFingerprint && input.expectedBoundProjectId === undefined) {
        const result = await db.query<SourcePostProcessingRuleRow>(
          `SELECT ${RULE_COLUMNS} FROM source_post_processing_rules
            WHERE space_id = $1 AND id = $2 AND source_channel_id = $3
            FOR SHARE`,
          [input.spaceId, input.ruleId, input.sourceChannelId],
        );
        const rule = result.rows[0];
        if (!rule || sourceRuleExecutionFingerprint(rule) !== input.expectedRuleFingerprint) {
          throw new ScheduledSourceRuleChangedError();
        }
      }
      return repo.createRunLocked(input);
    });
  }

  /** Called in the Run creation or output transaction, before any rule-dependent write. */
  async lockActiveBoundRule(spaceId: string, projectId: string | null, ruleId: string, channelId: string, expectedFingerprint?: string, lock: "SHARE" | "NO KEY UPDATE" = "SHARE"): Promise<void> {
    if (projectId) await lockActiveProjectForMutation(this.db, spaceId, projectId, { allowForeignKeyChecks: true });
    const result = await this.db.query<SourcePostProcessingRuleRow>(
      `SELECT ${RULE_COLUMNS} FROM source_post_processing_rules
        WHERE space_id = $1 AND project_id IS NOT DISTINCT FROM $2 AND id = $3 AND source_channel_id = $4 AND status = 'active'
        FOR ${lock}`,
      [spaceId, projectId, ruleId, channelId],
    );
    const rule = result.rows[0];
    if (!rule || (expectedFingerprint && sourceRuleExecutionFingerprint(rule) !== expectedFingerprint)) {
      throw new BoundSourceRuleChangedError();
    }
  }

  async lockProcessingRuleForCursor(spaceId: string, ruleId: string): Promise<void> {
    await this.db.query(
      `SELECT id FROM source_post_processing_rules WHERE space_id=$1 AND id=$2 FOR NO KEY UPDATE`,
      [spaceId, ruleId],
    );
  }

  private async createRunLocked(input: {
    spaceId: string;
    ruleId: string | null;
    sourceChannelId: string;
    agentId: string;
    projectId: string | null;
    triggeredByUserId: string | null;
    triggerType: SourcePostProcessingTriggerType;
    inputItemIds: string[];
    inputEvidenceIds: string[];
    cursorBefore: SourceWatermark | null;
    cursorAfter: SourceWatermark | null;
  }): Promise<SourcePostProcessingRunRow> {
    const id = randomUUID();
    const now = new Date().toISOString();
    const result = await this.db.query<SourcePostProcessingRunRow>(
      `INSERT INTO source_post_processing_runs (
         id, space_id, rule_id, source_channel_id, agent_id, project_id,
         triggered_by_user_id, trigger_type, status, input_item_ids_json,
         input_evidence_ids_json, cursor_before_json, cursor_after_json,
         started_at, created_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, 'running', $9::jsonb,
         $10::jsonb, $11::jsonb, $12::jsonb,
         $13, $13
       )
       RETURNING ${RUN_COLUMNS}`,
      [
        id,
        input.spaceId,
        input.ruleId,
        input.sourceChannelId,
        input.agentId,
        input.projectId,
        input.triggeredByUserId,
        input.triggerType,
        JSON.stringify(input.inputItemIds),
        JSON.stringify(input.inputEvidenceIds),
        input.cursorBefore ? JSON.stringify(input.cursorBefore) : null,
        input.cursorAfter ? JSON.stringify(input.cursorAfter) : null,
        now,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Post-processing run insert returned no row");
    const { workRunStarted } = await import("../../access/workRuns.js");
    if (row.rule_id) await workRunStarted(this.db, { spaceId: row.space_id, category: "source_processing_rule", itemId: row.rule_id, trigger: processingTrigger(row.trigger_type),
      runKey: `processing:${row.id}`, runId: row.agent_run_id });
    return row;
  }

  async markRunFinished(input: {
    runId: string;
    spaceId: string;
    status: SourcePostProcessingRunStatus;
    agentRunId?: string | null;
    outputArtifactIds?: string[];
    outputProposalIds?: string[];
    outputJobIds?: string[];
    retrievalContext?: Record<string, unknown> | null;
    itemDecisions?: Record<string, unknown>[];
    summary?: string | null;
    errorJson?: Record<string, unknown> | null;
    /** A skip because nothing new matched the rule (a real check that found nothing); other skips checked nothing. */
    noMatch?: boolean;
  }): Promise<SourcePostProcessingRunOut> {
    const now = new Date().toISOString();
    const result = await this.db.query<SourcePostProcessingRunRow>(
      `UPDATE source_post_processing_runs
          SET status = $3,
              agent_run_id = COALESCE($4, agent_run_id),
              output_artifact_ids_json = $5::jsonb,
              output_proposal_ids_json = $6::jsonb,
              output_job_ids_json = COALESCE((
                SELECT jsonb_agg(DISTINCT value ORDER BY value)
                  FROM jsonb_array_elements_text(COALESCE(output_job_ids_json, '[]'::jsonb) || $7::jsonb) AS ids(value)
                 WHERE value <> ''
              ), '[]'::jsonb),
              retrieval_context_json = COALESCE($8::jsonb, retrieval_context_json),
              item_decisions_json = COALESCE($9::jsonb, item_decisions_json),
              summary = $10,
              error_json = $11::jsonb,
              completed_at = $12
        WHERE space_id = $1 AND id = $2
        RETURNING ${RUN_COLUMNS}`,
      [
        input.spaceId,
        input.runId,
        input.status,
        input.agentRunId ?? null,
        JSON.stringify(input.outputArtifactIds ?? []),
        JSON.stringify(input.outputProposalIds ?? []),
        JSON.stringify(input.outputJobIds ?? []),
        input.retrievalContext ? JSON.stringify(input.retrievalContext) : null,
        input.itemDecisions ? JSON.stringify(input.itemDecisions) : null,
        input.summary ?? null,
        input.errorJson ? JSON.stringify(input.errorJson) : null,
        now,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new HttpError(404, "Post-processing run not found");
    // The rule's run record (ADR 0040, `access/workRuns.ts`): artifacts it produced are written results; a skip with
    // nothing new matched is a real "no match"; proposals still awaiting a decision prove nothing written yet.
    {
      const { workRunFinished } = await import("../../access/workRuns.js");
      const artifacts = Array.isArray(row.output_artifact_ids_json) ? row.output_artifact_ids_json.length : 0;
      const failure = (row.error_json ?? {}) as { error_code?: unknown; agent_run_error_code?: unknown };
      const code = typeof failure.error_code === "string" ? failure.error_code
        : typeof failure.agent_run_error_code === "string" ? failure.agent_run_error_code : "processing_failed";
      const outcome = row.status === "failed" ? "failed" as const : row.status === "skipped" ? (input.noMatch ? "no_match" as const : "unverified" as const)
        : row.status === "succeeded" ? (artifacts > 0 ? "wrote" as const : "unverified" as const) : null;
      if (outcome && row.rule_id) await workRunFinished(this.db, { spaceId: row.space_id, category: "source_processing_rule", itemId: row.rule_id, trigger: processingTrigger(row.trigger_type),
        runKey: `processing:${row.id}`, runId: row.agent_run_id, outcome, failureCode: outcome === "failed" ? code : null });
    }
    if (row.status === "succeeded") {
      try {
        await this.upsertDailyBriefingActivity({ spaceId: input.spaceId, runId: input.runId });
      } catch (error) {
        process.stderr.write(
          `[source.post_processing] daily briefing Activity pointer emission failed (${input.runId}): ${errorMessage(error)}\n`,
        );
      }
    }
    return runOut(row);
  }

  async upsertDailyBriefingActivity(input: {
    spaceId: string;
    runId: string;
  }): Promise<void> {
    const runResult = await this.db.query<DailyBriefingActivityRunRow>(
      `SELECT pr.id AS run_id, pr.source_channel_id, sc.name AS connection_name,
              sc.id AS connection_id, sc.owner_user_id, sc.visibility AS connection_visibility, pr.triggered_by_user_id,
              pr.project_id, pr.output_artifact_ids_json, pr.summary, pr.created_at,
              (pr.created_at AT TIME ZONE COALESCE(r.input_config_json->>'timezone', 'UTC'))::date::text AS local_date,
              sc.config_json
         FROM source_post_processing_runs pr
         JOIN source_channels sch
           ON sch.space_id = pr.space_id AND sch.id = pr.source_channel_id
         JOIN source_connections sc
           ON sc.space_id = sch.space_id AND sc.id = sch.source_connection_id
         LEFT JOIN source_post_processing_rules r
           ON r.space_id = pr.space_id AND r.id = pr.rule_id
        WHERE pr.space_id = $1
          AND pr.id = $2
          AND pr.status = 'succeeded'
        LIMIT 1`,
      [input.spaceId, input.runId],
    );
    const run = runResult.rows[0];
    if (!run) return;

    const connectionConfig = recordValue(run.config_json) ?? {};
    if (connectionConfig.daily_inbox_briefing === false) return;
    if (connectionConfig.daily_inbox_briefing !== true) {
      const enabledResult = await this.db.query<{ enabled: boolean }>(
        `SELECT EXISTS (
           SELECT 1
             FROM source_post_processing_rules
            WHERE space_id = $1
              AND source_channel_id = $2
              AND status = 'active'
         ) AS enabled`,
        [input.spaceId, run.source_channel_id],
      );
      if (enabledResult.rows[0]?.enabled !== true) return;
    }

    const dayRunsResult = await this.db.query<DailyBriefingActivityDayRunRow>(
      `SELECT pr.id AS run_id, pr.project_id, pr.output_artifact_ids_json, pr.summary, pr.created_at
         FROM source_post_processing_runs pr
         LEFT JOIN source_post_processing_rules r
           ON r.space_id = pr.space_id AND r.id = pr.rule_id
        WHERE pr.space_id = $1
          AND pr.source_channel_id = $2
          AND pr.status = 'succeeded'
          AND (pr.created_at AT TIME ZONE COALESCE(r.input_config_json->>'timezone', 'UTC'))::date::text = $3
        ORDER BY pr.created_at DESC, pr.id DESC`,
      [input.spaceId, run.source_channel_id, run.local_date],
    );
    const dayRuns = dayRunsResult.rows;
    if (dayRuns.length === 0) return;

    const runIds = dayRuns.map((row) => row.run_id);
    const artifactIds = uniqueStrings(dayRuns.flatMap((row) => stringArray(row.output_artifact_ids_json)));
    const [decisionCounts, digestArtifacts] = await Promise.all([
      this.db.query<DailyBriefingDecisionCountRow>(
        `SELECT relevance, count(*)::text AS count
           FROM source_post_processing_item_decisions
          WHERE space_id = $1 AND run_id = ANY($2::text[])
          GROUP BY relevance`,
        [input.spaceId, runIds],
      ),
      artifactIds.length
        ? this.db.query<BriefingArtifactRow>(
            `SELECT id, title, content, metadata_json
               FROM artifacts
              WHERE space_id = $1 AND id = ANY($2::text[])
                AND metadata_json->>'action' = 'batch_digest'`,
            [input.spaceId, artifactIds],
          )
        : Promise.resolve({ rows: [] as BriefingArtifactRow[] }),
    ]);

    const counts = { relevant: 0, maybe: 0, not_relevant: 0 };
    for (const row of decisionCounts.rows) {
      counts[row.relevance] = Number(row.count);
    }
    const digestById = new Map(digestArtifacts.rows.map((row) => [row.id, row]));
    const digest = firstBriefingArtifact(artifactIds, digestById);
    // A pointer, not a copy (B24A): the counts and where to read, never the
    // digest text. The briefing is read in Library under the connection's
    // own gate, which is re-checked on every open.
    const content = truncateText(
      `${decisionCountsSummary(counts)} ${digest ? "A digest was written for this day." : ""} Open the briefing in Library to read it.`.replace(/\s+/g, " ").trim(),
      500,
    );
    const projectId = dayRuns.find((row) => row.project_id)?.project_id ?? run.project_id;
    const payload = {
      briefing_date: run.local_date,
      source_channel_id: run.source_channel_id,
      source_connection_name: run.connection_name,
      post_processing_run_ids: runIds,
      artifact_ids: artifactIds,
      decision_counts: counts,
      run_count: runIds.length,
    };
    const now = new Date().toISOString();
    const aggregateKey = dailyBriefingAggregateKey(run.source_channel_id, run.local_date);
    const occurredAt = timestampString(dayRuns[0]?.created_at ?? run.created_at) ?? now;

    await this.db.query(
      `INSERT INTO activity_records (
         id, space_id, user_id, project_id, source_url, activity_type, title, content,
         payload_json, occurred_at, created_at, status, updated_at, source_kind,
         source_trust, visibility, owner_user_id, aggregate_key
       ) VALUES (
         $1, $2, $3, $4, NULL, 'source', $5, $6,
         $7::jsonb, $8::timestamptz, $9::timestamptz, 'raw', $9::timestamptz, 'source',
         'internal_system', $13, $10, $11
       )
       ON CONFLICT (space_id, aggregate_key) WHERE aggregate_key IS NOT NULL
       DO UPDATE SET title = EXCLUDED.title,
                     content = EXCLUDED.content,
                     payload_json = EXCLUDED.payload_json,
                     project_id = EXCLUDED.project_id,
                     occurred_at = GREATEST(activity_records.occurred_at, EXCLUDED.occurred_at),
                     updated_at = EXCLUDED.updated_at,
                     user_id = COALESCE(EXCLUDED.user_id, activity_records.user_id),
                     owner_user_id = COALESCE(EXCLUDED.owner_user_id, activity_records.owner_user_id),
                     visibility = EXCLUDED.visibility,
                     status = CASE
                       WHEN ((activity_records.payload_json -> 'post_processing_run_ids') ? $12)
                         THEN activity_records.status
                       ELSE 'raw'
                     END,
                     processed_at = CASE
                       WHEN ((activity_records.payload_json -> 'post_processing_run_ids') ? $12)
                         THEN activity_records.processed_at
                       ELSE NULL
                     END,
                     discarded_at = CASE
                       WHEN ((activity_records.payload_json -> 'post_processing_run_ids') ? $12)
                         THEN activity_records.discarded_at
                       ELSE NULL
                     END`,
      [
        randomUUID(),
        input.spaceId,
        run.triggered_by_user_id,
        projectId,
        dailyBriefingTitle(run.connection_name, run.local_date, counts),
        content,
        JSON.stringify(payload),
        occurredAt,
        now,
        run.owner_user_id,
        aggregateKey,
        input.runId,
        // The pointer reaches the people the briefing is for: a private
        // connection's owner alone; otherwise the channel's current digest
        // subscribers whom the connection still admits, granted below.
        run.connection_visibility === "private" ? "private" : "selected_users",
      ],
    );
    if (run.connection_visibility !== "private") {
      await this.grantBriefingToSubscribers(input.spaceId, {
        activityId: await this.dailyBriefingActivityId(input.spaceId, aggregateKey),
        channelId: run.source_channel_id,
        connectionId: run.connection_id,
        grantedByUserId: run.owner_user_id,
        at: now,
      });
    }
  }

  /**
   * Grants a shared briefing pointer to exactly the channel's current digest
   * subscribers whom the connection admits today, and revokes it from anyone
   * who no longer is one — someone who left the channel keeps reading what
   * was delivered to them, but is not told about new briefings.
   */
  private async grantBriefingToSubscribers(
    spaceId: string,
    input: { activityId: string; channelId: string; connectionId: string; grantedByUserId: string; at: string },
  ): Promise<void> {
    const eligible = `
      SELECT DISTINCT subscriber.user_id
        FROM source_channel_user_subscriptions subscriber
        JOIN space_memberships subscriber_membership
          ON subscriber_membership.space_id = subscriber.space_id
         AND subscriber_membership.user_id = subscriber.user_id
         AND subscriber_membership.status = 'active'
        JOIN source_connections briefing_connection
          ON briefing_connection.space_id = subscriber.space_id AND briefing_connection.id = $3
       WHERE subscriber.space_id = $1
         AND subscriber.source_channel_id = $2
         AND subscriber.status = 'subscribed'
         AND subscriber.digest_enabled = true
         AND ${sourceConnectionLiveSubscriberClause("briefing_connection", "subscriber.user_id")}`;
    await this.db.query(
      `INSERT INTO content_access_grants (
         id, space_id, resource_type, resource_id, grantee_user_id,
         granted_by_user_id, access_level, created_at, updated_at, revoked_at, revoked_by_user_id
       )
       SELECT gen_random_uuid()::varchar, $1, 'activity_record', $4, eligible.user_id, $5, 'full', $6, $6, NULL, NULL
         FROM (${eligible}) eligible
       ON CONFLICT (space_id, resource_type, resource_id, grantee_user_id)
       DO UPDATE SET revoked_at = NULL, revoked_by_user_id = NULL, updated_at = EXCLUDED.updated_at`,
      [spaceId, input.channelId, input.connectionId, input.activityId, input.grantedByUserId, input.at],
    );
    await this.db.query(
      `UPDATE content_access_grants
          SET revoked_at = $6, revoked_by_user_id = $5, updated_at = $6
        WHERE space_id = $1 AND resource_type = 'activity_record' AND resource_id = $4
          AND revoked_at IS NULL
          AND grantee_user_id NOT IN (${eligible})`,
      [spaceId, input.channelId, input.connectionId, input.activityId, input.grantedByUserId, input.at],
    );
  }

  private async dailyBriefingActivityId(spaceId: string, aggregateKey: string): Promise<string> {
    const result = await this.db.query<{ id: string }>(
      `SELECT id FROM activity_records WHERE space_id = $1 AND aggregate_key = $2 LIMIT 1`,
      [spaceId, aggregateKey],
    );
    return result.rows[0]!.id;
  }

  /**
   * Links the Agent Run, recording with it the retrieval context its
   * instruction was rendered from: Delivery rechecks the Project summary
   * versions that context bound before the instruction is sent.
   */
  async updateRunAgentRunId(
    spaceId: string, postProcessingRunId: string, agentRunId: string, retrievalContext: Record<string, unknown> | null = null,
  ): Promise<void> {
    await this.db.query(
      `UPDATE source_post_processing_runs
          SET agent_run_id = $3, retrieval_context_json = COALESCE($4::jsonb, retrieval_context_json)
        WHERE space_id = $1 AND id = $2`,
      [spaceId, postProcessingRunId, agentRunId, retrievalContext ? JSON.stringify(retrievalContext) : null],
    );
  }

  async persistItemDecisions(input: {
    spaceId: string;
    sourceChannelId: string;
    ruleId: string | null;
    runId: string;
    projectId: string | null;
    decisions: SourcePostProcessingItemDecision[];
  }): Promise<void> {
    if (!input.decisions.length) return;
    const ruleVersion = input.ruleId
      ? await this.db.query<{ research_question_version: string | null }>(
          `SELECT input_config_json->>'research_question_version' AS research_question_version
             FROM source_post_processing_rules WHERE space_id=$1 AND id=$2 LIMIT 1`,
          [input.spaceId, input.ruleId],
        )
      : { rows: [] };
    const parsedVersion = Number(ruleVersion.rows[0]?.research_question_version ?? 1);
    const researchQuestionVersion = Number.isInteger(parsedVersion) && parsedVersion >= 1 ? parsedVersion : 1;
    const now = new Date().toISOString();
    for (const decision of input.decisions) {
      await this.db.query(
        `INSERT INTO source_post_processing_item_decisions (
           id, space_id, source_channel_id, rule_id, run_id, project_id,
           source_item_id, research_question_version, relevance, confidence, reason, matched_context_refs_json,
           review_status, action_json, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $13,
           $8, $9, $10, $11::jsonb,
           'pending', '{}'::jsonb, $12, $12
         )
         ON CONFLICT (space_id, run_id, source_item_id)
         DO UPDATE SET relevance = EXCLUDED.relevance,
                       confidence = EXCLUDED.confidence,
                       reason = EXCLUDED.reason,
                       matched_context_refs_json = EXCLUDED.matched_context_refs_json,
                       review_status = EXCLUDED.review_status,
                       research_question_version = EXCLUDED.research_question_version,
                       updated_at = EXCLUDED.updated_at`,
        [
          randomUUID(),
          input.spaceId,
          input.sourceChannelId,
          input.ruleId,
          input.runId,
          input.projectId,
          decision.source_item_id,
          decision.relevance,
          decision.confidence,
          decision.reason,
          JSON.stringify(decision.matched_context_refs),
          now,
          researchQuestionVersion,
        ],
      );
    }
  }

  async updateDecisionReview(input: {
    spaceId: string;
    /** The reviewer; the response carries their level, not a default. */
    userId: string;
    decisionId: string;
    reviewStatus: SourcePostProcessingDecisionReviewStatus;
    action: Record<string, unknown>;
  }): Promise<SourcePostProcessingItemDecisionOut> {
    const now = new Date().toISOString();
    const result = await this.db.query<WithAccessLevel<SourcePostProcessingItemDecisionRow>>(
      `WITH updated AS (
         UPDATE source_post_processing_item_decisions
            SET review_status = $3,
                action_json = action_json || $4::jsonb,
                updated_at = $5
          WHERE space_id = $1 AND id = $2
          RETURNING *
       )
       SELECT ${decisionColumnsWithAccess("$6")}
         FROM updated d
         JOIN source_items ii
           ON ii.space_id = d.space_id
          AND ii.id = d.source_item_id
         LEFT JOIN source_post_processing_rules r
           ON r.space_id = d.space_id
          AND r.id = d.rule_id
         LEFT JOIN source_post_processing_runs pr
           ON pr.space_id = d.space_id
          AND pr.id = d.run_id`,
      [
        input.spaceId,
        input.decisionId,
        input.reviewStatus,
        JSON.stringify(input.action),
        now,
        input.userId,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new HttpError(404, "Post-processing decision not found");
    return (await this.readDecisionContext(input.spaceId, input.userId, [row]))[0]!;
  }

  async advanceRuleCursor(input: {
    spaceId: string;
    ruleId: string;
    cursor: SourceWatermark | null;
  }): Promise<void> {
    const now = new Date().toISOString();
    // A run over an empty batch has no last item to advance to; it keeps the
    // watermark instead of sending the next run back to the oldest item.
    await this.db.query(
      `UPDATE source_post_processing_rules
          SET cursor_json = COALESCE($3::jsonb, cursor_json),
              last_fired_at = $4,
              updated_at = $4
        WHERE space_id = $1 AND id = $2`,
      [
        input.spaceId,
        input.ruleId,
        input.cursor ? JSON.stringify({ source_watermark: input.cursor }) : null,
        now,
      ],
    );
  }

  /**
   * The scheduler's advance after it queued a slot's fire (`claimDueRule` holds the rule and task locks): the next slot
   * of the rule from now, or nothing due after a single run's slot.
   */
  async recordRuleFire(spaceId: string, ruleId: string, firedSlot?: string | Date | null): Promise<void> {
    const rule = await this.getRule(spaceId, ruleId);
    if (!rule) return;
    const now = new Date().toISOString();
    // The slot after the one fired (never that one again, nor one before now).
    const slot = firedSlot ? new Date(firedSlot).toISOString() : null;
    await this.upsertRuleSchedule(rule, now, true, slot && slot > now ? slot : now);
  }

  /**
   * A run finished (manual, new items, or the scheduled fire's own execution): only when it last ran. The due slot is
   * the scheduler's and a reschedule's alone, so a manual run never takes a scheduled or single-run slot and a late
   * execution never overwrites a rule changed meanwhile.
   */
  async recordRuleRun(spaceId: string, ruleId: string): Promise<void> {
    await this.db.query(
      `UPDATE scheduler_tasks SET last_run_at=now(),updated_at=now() WHERE task_type=$1 AND task_key=$2 AND space_id=$3`,
      [SOURCE_POST_PROCESSING_TASK_TYPE, ruleId, spaceId],
    );
  }

  /**
   * Claim one due slot for the scheduler, in its transaction: the rule row and its task row locked (the order a rule
   * update takes them), the task still due at exactly the slot the sweep read, and the rule still active and
   * scheduled. Null when another sweep, a reschedule, a pause or an archive got there first; nothing is fired then.
   */
  async claimDueRule(spaceId: string, ruleId: string, slot: string | Date, nowIso: string): Promise<SourcePostProcessingRuleRow | null> {
    const locked = await this.db.query(`SELECT id FROM source_post_processing_rules WHERE space_id=$1 AND id=$2 FOR UPDATE`, [spaceId, ruleId]);
    if (!locked.rows[0]) return null;
    const task = (await this.db.query<{ status: string; next_run_at: Date | string | null }>(
      `SELECT status,next_run_at FROM scheduler_tasks WHERE task_type=$1 AND task_key=$2 AND space_id=$3 FOR UPDATE`,
      [SOURCE_POST_PROCESSING_TASK_TYPE, ruleId, spaceId])).rows[0];
    if (!task || task.status !== "active" || !task.next_run_at) return null;
    const due = new Date(task.next_run_at).getTime();
    if (due !== new Date(slot).getTime() || due > Date.parse(nowIso)) return null;
    const rule = await this.getRule(spaceId, ruleId);
    return rule && rule.status === "active" && rule.trigger_type === "schedule" ? rule : null;
  }

  async collectInputBatch(input: {
    spaceId: string;
    sourceChannelId: string;
    inputConfig: SourcePostProcessingInputConfig;
    cursor: SourceWatermark | null;
    viewerUserId: string;
    explicitItemIds?: string[];
    explicitEvidenceIds?: string[];
  }): Promise<SourcePostProcessingInputBatch> {
    const itemIds = input.explicitItemIds ?? [];
    const evidenceIds = input.explicitEvidenceIds ?? [];
    let items: SourceItemRow[];
    let cursorAfter: SourceWatermark | null = null;

    if (input.inputConfig.window === "explicit") {
      items = itemIds.length
        ? await this.findItemsByIds(input.spaceId, input.sourceChannelId, itemIds, input.viewerUserId)
        : [];
    } else {
      const result = await this.findItemsForWindow(input);
      items = result.items;
      cursorAfter = result.cursorAfter;
    }

    const evidence = evidenceIds.length
      ? await this.findEvidenceByIds(input.spaceId, input.sourceChannelId, evidenceIds, input.viewerUserId)
      : input.inputConfig.include_evidence && items.length
        ? await this.findEvidenceForItems(input.spaceId, items.map((item) => item.id), input.viewerUserId)
        : [];

    return {
      items,
      evidence,
      cursorBefore: input.cursor,
      cursorAfter,
    };
  }

  async insertArtifact(input: {
    spaceId: string;
    runId: string | null;
    ownerUserId: string | null;
    projectId: string | null;
    artifactType: string;
    title: string;
    content: string;
    metadata: Record<string, unknown>;
  }): Promise<string> {
    const id = randomUUID();
    const now = new Date().toISOString();
    await this.db.query(
      `INSERT INTO artifacts (
         id, space_id, run_id, proposal_id, artifact_type, title, content,
         storage_ref, storage_path, mime_type, exportable, export_formats_json,
         canonical_format, preview, relevant_period_start, relevant_period_end,
         created_at, updated_at, metadata_json, visibility, owner_user_id,
         access_level, trust_level, project_id, project_folder_id
       ) VALUES (
         $1, $2::varchar, $3::varchar, NULL, $4, $5, $6,
         NULL, NULL, 'text/markdown; charset=utf-8', true, $7::jsonb,
         'markdown', false, NULL, NULL,
         $8, $8, $9::jsonb,
         COALESCE((SELECT visibility FROM runs WHERE space_id = $2::varchar AND id = $3::varchar), 'private'),
         COALESCE((SELECT owner_user_id FROM runs WHERE space_id = $2::varchar AND id = $3::varchar), $10),
         COALESCE((SELECT access_level FROM runs WHERE space_id = $2::varchar AND id = $3::varchar), 'full'),
         'medium', $11, NULL
       )`,
      [
        id,
        input.spaceId,
        input.runId,
        input.artifactType,
        input.title,
        input.content,
        JSON.stringify(["markdown", "txt"]),
        now,
        JSON.stringify(input.metadata),
        input.ownerUserId,
        input.projectId,
      ],
    );
    if (input.runId) {
      await inheritContentAccessGrants(this.db, {
        spaceId: input.spaceId,
        sourceResourceType: "run",
        sourceResourceId: input.runId,
        targetResourceType: "artifact",
        targetResourceId: id,
        inheritedAt: now,
      });
    }
    return id;
  }

  async insertEvidence(input: {
    spaceId: string;
    item: SourceItemRow;
    artifactId: string | null;
    title: string;
    content: string;
    createdByUserId: string | null;
    createdByAgentId: string | null;
    createdByRunId: string | null;
    metadata: Record<string, unknown>;
  }): Promise<string> {
    const now = new Date().toISOString();
    const evidenceId = await upsertCanonicalEvidence(this.db, {
      spaceId: input.spaceId,
      projectId: input.item.project_id,
      ownerUserId: input.item.owner_user_id,
      visibility: input.item.visibility,
      accessLevel: input.item.access_level,
      sourceItemId: input.item.id,
      sourceObjectType: input.item.source_object_type,
      sourceObjectId: input.item.source_object_id,
      evidenceType: "summary",
      title: input.title,
      contentExcerpt: excerptHead(input.content, 4000),
      contentHash: sha256(input.content),
      artifactId: input.artifactId,
      sourceUri: input.item.source_uri,
      sourceTitle: input.item.title,
      sourceAuthor: input.item.author,
      occurredAt: timestampString(input.item.occurred_at),
      trustLevel: "normal",
      extractionMethod: "source_post_processing",
      confidence: 0.7,
      status: "candidate",
      metadata: input.metadata,
      createdByUserId: input.createdByUserId,
      createdByAgentId: input.createdByAgentId,
      createdByRunId: input.createdByRunId,
      observedAt: now,
    });
    if (input.item.visibility === "selected_users") {
      await inheritContentAccessGrants(this.db, {
        spaceId: input.spaceId,
        sourceResourceType: "source_item",
        sourceResourceId: input.item.id,
        targetResourceType: "extracted_evidence",
        targetResourceId: evidenceId,
        inheritedAt: now,
      });
    }
    await bestEffortStep(this.db, "source_evidence_reindex", () => reindexExtractedEvidenceAndParentForRetrieval(this.db, {
      spaceId: input.spaceId,
      evidenceId,
      trigger: "source_post_processing_evidence",
    }), (error) => {
      process.stderr.write(
        `[source.retrieval] evidence reindex failed (${evidenceId}): ${String((error as Error)?.message ?? error)}\n`,
      );
    });
    return evidenceId;
  }

  async insertProposal(input: {
    spaceId: string;
    runId: string | null;
    agentId: string | null;
    userId: string | null;
    projectId: string | null;
    title: string;
    summary: string;
    payload: Record<string, unknown>;
    /**
     * The visibility of the material this Proposal quotes. A Proposal that
     * republishes an item's title and excerpt must not be wider than the item:
     * a hard-coded `space_shared` turned a review click on a restricted
     * candidate into a Space-wide copy of it.
     */
    visibility: string;
  }): Promise<string> {
    const row = await insertProposalRow(this.db, {
      spaceId: input.spaceId,
      proposalType: "knowledge_create",
      title: input.title,
      summary: excerptHead(input.summary, 1000),
      payload: input.payload,
      rationale: "Source post-processing created a proposal without directly mutating durable knowledge.",
      createdByUserId: input.userId,
      createdByAgentId: input.agentId,
      createdByRunId: input.runId,
      visibility: input.visibility,
      riskLevel: "low",
      urgency: "normal",
      projectId: input.projectId,
    });
    return row.id;
  }

  async updateItemSummary(spaceId: string, itemId: string, artifactId: string): Promise<void> {
    await this.db.query(
      `UPDATE source_items
          SET summary_artifact_id = $3,
              updated_at = $4
        WHERE space_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [spaceId, itemId, artifactId, new Date().toISOString()],
    );
  }

  async markItemsReviewed(spaceId: string, itemIds: string[]): Promise<void> {
    void spaceId;
    void itemIds;
  }

  async lockBatchContentStates(spaceId: string, itemIds: string[]): Promise<Map<string, string>> {
    if (!itemIds.length) return new Map();
    const result = await this.db.query<{ id: string; content_state: string }>(
      `SELECT id, content_state FROM source_items
        WHERE space_id = $1 AND id = ANY($2::varchar[]) AND deleted_at IS NULL
        ORDER BY id FOR NO KEY UPDATE`,
      [spaceId, itemIds],
    );
    return new Map(result.rows.map((row) => [row.id, row.content_state]));
  }

  async loadExtractedTextSnippets(spaceId: string, itemIds: string[], maxChars: number, viewerUserId?: string): Promise<Map<string, string>> {
    return (await this.loadExtractedTextInputs(spaceId, itemIds, maxChars, viewerUserId)).snippets;
  }

  /**
   * The extracted text of each item, with the Artifact it was read from and that content's digest (`sha256` of its
   * UTF-8 text) read in the same statement: what a post-processing Run is given, as its contract freezes it. Text older
   * than a PDF saved since is not the item's text: such an item has none until that PDF's text is prepared. For
   * `viewerUserId` it is only text that person may read in full: the Artifact, every version it is the body of, and the
   * saved PDF it was taken from.
   */
  async loadExtractedTextInputs(spaceId: string, itemIds: string[], maxChars: number, viewerUserId?: string): Promise<{
    snippets: Map<string, string>;
    sources: Array<{ item: string; artifact: string; sha256: string }>;
  }> {
    if (!itemIds.length) return { snippets: new Map(), sources: [] };
    const result = await this.db.query<{ id: string; artifact_id: string; sha256: string; content: string; canonical_format: string | null }>(
      `SELECT ii.id, a.id AS artifact_id, encode(sha256(convert_to(a.content, 'UTF8')), 'hex') AS sha256,
              a.content, a.canonical_format
         FROM source_items ii
         JOIN artifacts a
           ON a.space_id = ii.space_id
          AND a.id = ii.extracted_artifact_id
        WHERE ii.space_id = $1
          AND ii.id::text = ANY($2::text[])
          AND ii.deleted_at IS NULL
          AND ii.extracted_artifact_id IS NOT NULL
          AND NOT ${supersededByPdfSql("ii.space_id", "ii.id", "ii.extracted_artifact_id")}
          AND a.content IS NOT NULL${viewerUserId ? `
          AND ${readInFull("artifact", "a", "$3")} AND ${sourceDerivedArtifactReadableClause("a", "$3", true)}
          AND NOT EXISTS (SELECT 1 FROM source_snapshots body_of WHERE body_of.space_id = ii.space_id AND body_of.source_item_id = ii.id AND body_of.artifact_id = a.id
            AND NOT COALESCE(${readInFull("source_snapshot", "body_of", "$3")} AND ${rawOfTextReadableSql("body_of", "$3")}, false))` : ""}`,
      viewerUserId ? [spaceId, itemIds, viewerUserId] : [spaceId, itemIds],
    );
    const snippets = new Map<string, string>();
    const sources: Array<{ item: string; artifact: string; sha256: string }> = [];
    for (const row of result.rows) {
      const content = row.canonical_format === "reader_document_json"
        ? parseStructuredReaderContent(row.content)?.plain_text
        : row.content;
      const text = content?.trim();
      if (text) {
        snippets.set(row.id, excerptHead(text, maxChars));
        sources.push({ item: row.id, artifact: row.artifact_id, sha256: row.sha256 });
      }
    }
    return { snippets, sources };
  }

  /** Of these items, those that currently are a saved PDF. */
  async itemsOfSavedPdf(spaceId: string, itemIds: string[]): Promise<Set<string>> {
    const pdfs = new Set<string>();
    for (const id of new Set(itemIds)) if (await currentPdfOriginal(this.db, spaceId, id)) pdfs.add(id);
    return pdfs;
  }

  /** `itemsOfSavedPdf` and the items not saved yet that declare themselves a PDF: a fetch brings none of them any text. */
  async itemsKnownPdf(spaceId: string, itemIds: string[]): Promise<Set<string>> {
    if (!itemIds.length) return new Set();
    const declared = await this.db.query<{ id: string }>(
      `SELECT ii.id FROM source_items ii WHERE ii.space_id = $1 AND ii.id = ANY($2::varchar[]) AND ii.deleted_at IS NULL AND ${declaredPdfSql("ii")}`,
      [spaceId, itemIds],
    );
    return new Set([...declared.rows.map((row) => row.id), ...await this.itemsOfSavedPdf(spaceId, itemIds)]);
  }

  /** Of this evidence, what was taken from text a PDF saved since has replaced: it is not evidence of what the item now is. */
  async replacedTextEvidence(spaceId: string, evidenceIds: string[]): Promise<Set<string>> {
    if (!evidenceIds.length) return new Set();
    const result = await this.db.query<{ id: string }>(
      `SELECT ee.id FROM extracted_evidence ee WHERE ee.space_id = $1 AND ee.id = ANY($2::varchar[]) AND ee.evidence_type = 'document'
          AND ee.source_item_id IS NOT NULL AND ee.artifact_id IS NOT NULL AND ${supersededByPdfSql("ee.space_id", "ee.source_item_id", "ee.artifact_id")}`,
      [spaceId, evidenceIds],
    );
    return new Set(result.rows.map((row) => row.id));
  }

  /** Of these items, those whose text is older than a PDF saved since: that PDF still has a text to prepare. */
  async itemsWithReplacedText(spaceId: string, itemIds: string[]): Promise<Set<string>> {
    if (!itemIds.length) return new Set();
    const result = await this.db.query<{ id: string }>(
      `SELECT ii.id FROM source_items ii WHERE ii.space_id = $1 AND ii.id = ANY($2::varchar[]) AND ii.extracted_artifact_id IS NOT NULL
          AND ${supersededByPdfSql("ii.space_id", "ii.id", "ii.extracted_artifact_id")}`,
      [spaceId, itemIds],
    );
    return new Set(result.rows.map((row) => row.id));
  }

  async queueFullTextExtractionForItems(
    input: Parameters<PgSourcePostProcessingRepository["queueFullTextExtractionWithCoverage"]>[0],
  ): Promise<string[]> {
    return (await this.queueFullTextExtractionWithCoverage(input)).jobIds;
  }

  /**
   * One body fetch per item, joining the one already under way. With `metadata.text_requested` the text itself is wanted
   * for `requesterUserId`: an item that is a saved PDF then gets its text from the stored file, with no fetch, and only
   * when that person may read that version. Without it a fetched PDF is saved and nothing takes its text.
   */
  async queueFullTextExtractionWithCoverage(input: {
    spaceId: string;
    connection: SourceConnectionRow;
    itemIds: string[];
    requesterUserId?: string;
    /** The person who asked for these fetches now, and pays for what a new one saves. Absent for a rule's own work. */
    requestedByUserId?: string;
    metadata: Record<string, unknown>;
    requireAll?: boolean;
  }): Promise<{ jobIds: string[]; unqueuedItemCount: number }> {
    if (!input.itemIds.length) return { jobIds: [], unqueuedItemCount: 0 };
    const governance = normalizeSourceConnectionReadGovernance(input.connection);
    enforceSourceRetentionPolicy(governance.policy, "full_text");
    const now = new Date().toISOString();
    const requester = textRequested(input.metadata) ? input.requesterUserId ?? null : null;
    if (textRequested(input.metadata) && !requester) throw new Error("A text request names who asks for it");
    const stored = requester ? await this.queueSavedPdfTexts({ spaceId: input.spaceId, userId: requester }, input.itemIds, input.metadata) : { pdfs: new Set<string>(), jobs: [] };
    const fetchIds = input.itemIds.filter((id) => !stored.pdfs.has(id));
    const asked = input.requestedByUserId ? ` || jsonb_build_object('requested_by_user_id', $${requester ? 7 : 6}::text)` : "";
    const result = await this.db.query<{ id: string; source_item_id: string }>(
      `WITH existing AS (
         UPDATE extraction_jobs
            SET metadata_json = ${requester ? joinedTextRequestSql("false", "$6") : "COALESCE(extraction_jobs.metadata_json, '{}'::jsonb)"} || CASE
              WHEN $5::jsonb ? 'source_post_processing_followups' THEN
                ($5::jsonb - 'source_post_processing_followups')
                || jsonb_build_object(
                  'source_post_processing_followups',
                  COALESCE(
                    CASE
                      WHEN jsonb_typeof(extraction_jobs.metadata_json->'source_post_processing_followups') = 'array'
                      THEN extraction_jobs.metadata_json->'source_post_processing_followups'
                    END,
                    '[]'::jsonb
                  )
                  || COALESCE(
                    CASE
                      WHEN jsonb_typeof($5::jsonb->'source_post_processing_followups') = 'array'
                      THEN $5::jsonb->'source_post_processing_followups'
                    END,
                    '[]'::jsonb
                  )
                )
              ELSE $5::jsonb
            END
          WHERE extraction_jobs.space_id = $1
            AND extraction_jobs.source_item_id::text = ANY($2::text[])
            AND extraction_jobs.job_type IN ${JOINABLE_FETCH_TYPES_SQL}
            AND extraction_jobs.status IN ('pending', 'running')
            AND ${ITEM_FETCH_JOB_SQL}
            AND NOT EXISTS (
              -- One job carries the follow-up: the text job when the item also has another fetch under way.
              SELECT 1 FROM extraction_jobs text_job
               WHERE extraction_jobs.job_type <> 'extract_text' AND text_job.space_id = extraction_jobs.space_id
                 AND text_job.source_item_id = extraction_jobs.source_item_id AND text_job.job_type = 'extract_text'
                 AND text_job.status IN ('pending', 'running') AND NOT COALESCE(text_job.metadata_json->>'material_processing' = 'true', false)
                 AND NOT COALESCE(text_job.metadata_json->'stored_original' = 'true'::jsonb, false)
            )
          RETURNING extraction_jobs.id, extraction_jobs.source_item_id
       ), eligible AS (
         SELECT ii.id
           FROM source_items ii
          WHERE ii.space_id = $1
            AND ii.id::text = ANY($2::text[])
            AND ii.deleted_at IS NULL
            AND (ii.content_state <> 'content_saved' OR ${supersededByPdfSql("ii.space_id", "ii.id", "ii.extracted_artifact_id")})
            AND NOT EXISTS (
              SELECT 1 FROM existing ex WHERE ex.source_item_id = ii.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM extraction_jobs material_job
               WHERE material_job.space_id = ii.space_id
                 AND material_job.source_item_id = ii.id
                 AND material_job.job_type = 'extract_text'
                 AND material_job.status IN ('pending', 'running')
                 AND material_job.metadata_json->>'material_processing' = 'true'
                 AND NOT (material_job.metadata_json ? 'deep_project')
            )
       ), updated AS (
         UPDATE source_items ii
            SET content_state = 'content_queued',
                retention_policy = 'full_text',
                updated_at = $4
           FROM eligible e
          WHERE ii.space_id = $1 AND ii.id = e.id
          RETURNING ii.id
       ), inserted AS (
         INSERT INTO extraction_jobs (
           id, space_id, connection_id, source_item_id, job_type, status,
           metadata_json, created_at
         )
         SELECT gen_random_uuid()::text, $1, $3, id, 'extract_text', 'pending', $5::jsonb${requester ? " || jsonb_build_object('text_requesters', jsonb_build_array($6::text))" : ""}${asked}, $4
           FROM updated
         RETURNING id, source_item_id
       )
       SELECT id, source_item_id FROM inserted
       UNION ALL
       SELECT id, source_item_id FROM existing`,
      [
        input.spaceId,
        fetchIds,
        input.connection.id,
        now,
        JSON.stringify(input.metadata),
        ...(requester ? [requester] : []),
        ...(input.requestedByUserId ? [input.requestedByUserId] : []),
      ],
    );
    const queued = [...result.rows, ...stored.jobs];
    const queuedItems = new Set(queued.map((row) => row.source_item_id));
    const missing = [...new Set(input.itemIds)].filter((id) => !queuedItems.has(id));
    if (input.requireAll && missing.length) {
      throw new HttpError(409, `Deep analysis could not queue extracted text for source items: ${missing.join(", ")}.`);
    }
    return { jobIds: queued.map((row) => row.id), unqueuedItemCount: missing.length };
  }

  /** The saved PDFs among these items, and the jobs taking their text; one this person may not read, or whose text exists, has none. */
  private async queueSavedPdfTexts(
    identity: SpaceUserIdentity, itemIds: string[], metadata: Record<string, unknown>,
  ): Promise<{ pdfs: Set<string>; jobs: Array<{ id: string; source_item_id: string }> }> {
    const pdfs = new Set<string>(), jobs: Array<{ id: string; source_item_id: string }> = [];
    const followups = Array.isArray(metadata.source_post_processing_followups) ? metadata.source_post_processing_followups : [];
    for (const itemId of [...new Set(itemIds)].sort()) {
      const saved = await currentPdfOriginal(this.db, identity.spaceId, itemId);
      if (!saved) continue;
      pdfs.add(itemId);
      if (await pdfTextOfRaw(this.db, identity.spaceId, itemId, saved.snapshot_id)) continue;
      try {
        jobs.push({ source_item_id: itemId, id: await queueStoredPdfText(this.db, {
          identity, itemId, snapshotId: saved.snapshot_id, source: typeof metadata.source === "string" ? metadata.source : "source_post_processing", followups,
        }) });
      } catch (error) {
        if (!(error instanceof HttpError) || ![403, 404].includes(error.statusCode)) throw error;
      }
    }
    return { pdfs, jobs };
  }

  async appendRunOutputJobIds(spaceId: string, runId: string, jobIds: string[]): Promise<void> {
    const ids = [...new Set(jobIds.filter((id) => typeof id === "string" && id.trim().length > 0))];
    if (!ids.length) return;
    await this.db.query(
      `UPDATE source_post_processing_runs
          SET output_job_ids_json = COALESCE((
                SELECT jsonb_agg(value ORDER BY value)
                  FROM (
                    SELECT DISTINCT value
                      FROM (
                        SELECT jsonb_array_elements_text(COALESCE(output_job_ids_json, '[]'::jsonb)) AS value
                        UNION ALL
                        SELECT unnest($3::text[]) AS value
                      ) merged
                     WHERE value <> ''
                  ) deduped
              ), '[]'::jsonb)
        WHERE space_id = $1 AND id = $2`,
      [spaceId, runId, ids],
    );
  }

  async linkEvidenceToProject(input: {
    spaceId: string;
    evidenceId: string;
    projectId: string;
    createdByUserId: string | null;
    createdByAgentId: string | null;
    createdByRunId: string | null;
    reason: string;
  }): Promise<void> {
    const now = new Date().toISOString();
    await this.db.query(
      `INSERT INTO evidence_links (
         id, space_id, evidence_id, target_type, target_id, link_type,
         status, confidence, reason, created_by_user_id, created_by_agent_id,
         created_by_run_id, created_at, updated_at
       ) VALUES (
         $1, $2, $3, 'project', $4, 'context_candidate',
         'active', 0.7, $5, $6, $7,
         $8, $9, $9
       )
       ON CONFLICT (space_id, evidence_id, target_type, target_id, link_type)
         WHERE status = 'active'
       DO NOTHING`,
      [
        randomUUID(),
        input.spaceId,
        input.evidenceId,
        input.projectId,
        input.reason,
        input.createdByUserId,
        input.createdByAgentId,
        input.createdByRunId,
        now,
      ],
    );
  }

  async listDueRules(nowIso: string, limit = 25): Promise<SourcePostProcessingRuleRow[]> {
    const tasks = await this.scheduler.listDue(SOURCE_POST_PROCESSING_TASK_TYPE, nowIso, limit);
    const rules: SourcePostProcessingRuleRow[] = [];
    for (const task of tasks) {
      if (!task.space_id) continue;
      const row = await this.getRule(task.space_id, task.task_key);
      if (row && row.status === "active" && row.trigger_type === "schedule") {
        // The slot read, so the fire can claim exactly it under lock (`claimDueRule`).
        rules.push({ ...row, next_run_at: task.next_run_at });
        continue;
      }
      // A rule paused, archived, or moved off its schedule without going
      // through this repository (archiving a Project does so) leaves a due
      // task behind. Settle it, or it holds a place in every batch.
      if (row) {
        await this.upsertRuleSchedule(row, nowIso);
      } else {
        await this.scheduler.upsert({
          taskType: SOURCE_POST_PROCESSING_TASK_TYPE,
          taskKey: task.task_key,
          scopeType: task.scope_type,
          scopeId: task.scope_id,
          spaceId: task.space_id,
          userId: task.user_id,
          status: "archived",
          nextRunAt: null,
          stateJson: task.state_json,
          metadataJson: task.metadata_json,
          updatedAt: nowIso,
        });
      }
    }
    return rules;
  }

  private async upsertRuleSchedule(
    rule: SourcePostProcessingRuleRow,
    now: string,
    fired = false,
    after: string = now,
  ): Promise<SchedulerTaskRow | null> {
    const status = schedulerStatus(rule);
    let nextRunAt: string | null = null;
    if (status === "active" && rule.trigger_type === "schedule") {
      try {
        nextRunAt = computeNextRunAt(rule.trigger_config_json, new Date(after)).toISOString();
      } catch (error) {
        if (error instanceof InvalidScheduleError) nextRunAt = null;
        else throw error;
      }
    }
    return this.scheduler.upsert({
      taskType: SOURCE_POST_PROCESSING_TASK_TYPE,
      taskKey: rule.id,
      scopeType: "space",
      scopeId: rule.space_id,
      spaceId: rule.space_id,
      userId: rule.responsible_user_id,
      status,
      nextRunAt,
      lastRunAt: fired ? now : null,
      stateJson: {},
      updatedAt: now,
    });
  }

  private async withSchedule(row: SourcePostProcessingRuleRow): Promise<SourcePostProcessingRuleRow> {
    const task = await this.scheduler.get(SOURCE_POST_PROCESSING_TASK_TYPE, row.id);
    return { ...row, next_run_at: task?.next_run_at ?? null };
  }

  private async recentRunsForRule(spaceId: string, ruleId: string, userId: string): Promise<SourcePostProcessingRunOut[]> {
    const result = await this.db.query<RunStatusRow>(
      `SELECT ${RUN_STATUS_COLUMNS}
         FROM source_post_processing_runs
        WHERE space_id = $1 AND rule_id = $2
          AND ${channelAdmitsReader("source_post_processing_runs", "$3")}
          AND ${processingProjectReadable("source_post_processing_runs", "$3")}
        ORDER BY created_at DESC, id DESC
        LIMIT 20`,
      [spaceId, ruleId, userId],
    );
    return result.rows.map(runStatusOut);
  }

  private async countPendingItemsForRule(rule: SourcePostProcessingRuleRow, userId: string): Promise<number> {
    const inputConfig = normalizeInputConfig(rule.input_config_json);
    if (inputConfig.window === "explicit") return 0;
    const { clauses, params } = itemWindowWhere({
      spaceId: rule.space_id,
      sourceChannelId: rule.source_channel_id,
      inputConfig,
      cursor: cursorWatermark(rule.cursor_json),
    });
    params.push(userId);
    clauses.push(sourceItemFullContentReadClause("source_items", `$${params.length}`));
    const result = await this.db.query<{ total: string }>(
      `SELECT count(*)::text AS total
         FROM source_items
        WHERE ${clauses.join(" AND ")}`,
      params,
    );
    return countFromRow(result.rows[0]);
  }

  private async findItemsForWindow(input: {
    spaceId: string;
    sourceChannelId: string;
    inputConfig: SourcePostProcessingInputConfig;
    cursor: SourceWatermark | null;
    viewerUserId: string;
  }): Promise<{ items: SourceItemRow[]; cursorAfter: SourceWatermark | null }> {
    const { clauses, params } = itemWindowWhere(input);
    params.push(input.viewerUserId);
    clauses.push(sourceItemFullContentReadClause("source_items", `$${params.length}`));
    params.push(input.inputConfig.item_limit);
    const result = await this.db.query<SourceItemRow>(
      `SELECT ${ITEM_COLUMNS}
         FROM source_items
        WHERE ${clauses.join(" AND ")}
        ORDER BY date_trunc('milliseconds', created_at), id
        LIMIT $${params.length}`,
      params,
    );
    const last = result.rows[result.rows.length - 1];
    return {
      items: result.rows,
      cursorAfter: last ? { created_at: timestampString(last.created_at) ?? new Date().toISOString(), id: last.id } : null,
    };
  }

  private async findItemsByIds(
    spaceId: string,
    sourceChannelId: string,
    itemIds: string[],
    viewerUserId: string,
  ): Promise<SourceItemRow[]> {
    const result = await this.db.query<SourceItemRow>(
      `SELECT ${ITEM_COLUMNS}
         FROM source_items
        WHERE space_id = $1
          AND id::text = ANY($3::text[])
          AND deleted_at IS NULL
          AND ${channelItemLinkExistsSql("source_items.space_id", "source_items.id", "$2")}
          AND ${sourceItemFullContentReadClause("source_items", "$4")}
        ORDER BY created_at ASC, id ASC`,
      [spaceId, sourceChannelId, itemIds, viewerUserId],
    );
    if (result.rows.length !== itemIds.length) {
      throw new HttpError(404, "Post-processing input item not found in this source");
    }
    return result.rows;
  }

  private async findEvidenceByIds(
    spaceId: string,
    sourceChannelId: string,
    evidenceIds: string[],
    viewerUserId: string,
  ): Promise<EvidenceRow[]> {
    const result = await this.db.query<EvidenceRow>(
      `SELECT ${evidenceColumnsForAlias("ee")}
         FROM extracted_evidence ee
         LEFT JOIN source_items ii
           ON ii.space_id = ee.space_id
          AND ii.id = COALESCE(ee.source_item_id,ee.origin_source_item_id)
        WHERE ee.space_id = $1
          AND ee.id::text = ANY($2::text[])
          AND ee.deleted_at IS NULL
          AND (
            (
              COALESCE(ee.source_item_id,ee.origin_source_item_id) IS NOT NULL
              AND ${channelItemLinkExistsSql("ee.space_id", "COALESCE(ee.source_item_id,ee.origin_source_item_id)", "$3")}
            )
            OR (
              COALESCE(ee.source_item_id,ee.origin_source_item_id) IS NULL
              AND ee.source_snapshot_id IS NOT NULL
              AND EXISTS (
                SELECT 1
                  FROM source_snapshots evidence_snapshot
                  JOIN source_channels evidence_channel
                    ON evidence_channel.space_id=evidence_snapshot.space_id
                   AND evidence_channel.source_connection_id=evidence_snapshot.connection_id
                 WHERE evidence_snapshot.space_id=ee.space_id
                   AND evidence_snapshot.id=ee.source_snapshot_id
                   AND evidence_channel.id=$3
                   AND evidence_channel.status <> 'archived'
              )
            )
          )
          AND ${contentFullReadSql("extracted_evidence", "ee", "$4")}
          AND (ii.id IS NULL OR ${sourceItemReadableClause("ii", "$4", false)})
          AND (ii.id IS NULL OR ${contentAccessLevelSql({ definition: POST_PROCESSING_SOURCE_ACCESS, alias: "ii", userExpr: "$4" })} = 'full')
          AND ${evidenceProvenanceReadableClause("ee", "$4", true, { includeOversight: false })}
        ORDER BY ee.created_at ASC, ee.id ASC`,
      [spaceId, evidenceIds, sourceChannelId, viewerUserId],
    );
    if (result.rows.length !== evidenceIds.length) {
      throw new HttpError(404, "Post-processing input evidence not found in this source");
    }
    return result.rows;
  }

  private async findEvidenceForItems(spaceId: string, itemIds: string[], viewerUserId: string): Promise<EvidenceRow[]> {
    const result = await this.db.query<EvidenceRow>(
      `SELECT ${evidenceColumnsForAlias("ee")}
         FROM extracted_evidence ee
         LEFT JOIN source_items ii
           ON ii.space_id=ee.space_id
          AND ii.id=COALESCE(ee.source_item_id,ee.origin_source_item_id)
          AND ii.deleted_at IS NULL
        WHERE ee.space_id = $1
          AND COALESCE(ee.source_item_id,ee.origin_source_item_id)::text = ANY($2::text[])
          AND ee.deleted_at IS NULL
          AND ${contentFullReadSql("extracted_evidence", "ee", "$3")}
          AND ii.id IS NOT NULL
          AND ${sourceItemReadableClause("ii", "$3", false)}
          AND ${contentAccessLevelSql({ definition: POST_PROCESSING_SOURCE_ACCESS, alias: "ii", userExpr: "$3" })} = 'full'
          AND ${evidenceProvenanceReadableClause("ee", "$3", true, { includeOversight: false })}
        ORDER BY ee.created_at ASC, ee.id ASC`,
      [spaceId, itemIds, viewerUserId],
    );
    return result.rows;
  }
}

function ruleOut(row: SourcePostProcessingRuleRow): SourcePostProcessingRuleOut {
  return {
    id: row.id,
    space_id: row.space_id,
    source_channel_id: row.source_channel_id,
    agent_id: row.agent_id,
    project_id: row.project_id,
    name: row.name,
    status: row.status,
    trigger_type: row.trigger_type,
    trigger_config_json: normalizeTriggerConfig(row.trigger_config_json, row.trigger_type),
    input_config_json: normalizeInputConfig(row.input_config_json),
    actions_json: normalizeActions(row.actions_json),
    cursor_json: recordValue(row.cursor_json),
    last_fired_at: timestampString(row.last_fired_at),
    next_run_at: timestampString(row.next_run_at),
    created_by_user_id: row.created_by_user_id,
    responsible_user_id: row.responsible_user_id,
    created_at: timestampString(row.created_at) ?? "",
    updated_at: timestampString(row.updated_at) ?? "",
  };
}

export function runOut(row: SourcePostProcessingRunRow): SourcePostProcessingRunOut {
  return {
    id: row.id,
    space_id: row.space_id,
    rule_id: row.rule_id,
    source_channel_id: row.source_channel_id,
    agent_id: row.agent_id,
    project_id: row.project_id,
    agent_run_id: row.agent_run_id,
    triggered_by_user_id: row.triggered_by_user_id,
    trigger_type: row.trigger_type,
    status: row.status,
    input_item_ids: stringArray(row.input_item_ids_json),
    input_evidence_ids: stringArray(row.input_evidence_ids_json),
    output_artifact_ids: stringArray(row.output_artifact_ids_json),
    output_proposal_ids: stringArray(row.output_proposal_ids_json),
    output_job_ids: stringArray(row.output_job_ids_json),
    cursor_before_json: recordValue(row.cursor_before_json),
    cursor_after_json: recordValue(row.cursor_after_json),
    retrieval_context_json: recordValue(row.retrieval_context_json) ?? {},
    item_decisions_json: recordArray(row.item_decisions_json),
    summary: row.summary,
    error_json: recordValue(row.error_json),
    started_at: timestampString(row.started_at),
    completed_at: timestampString(row.completed_at),
    created_at: timestampString(row.created_at) ?? "",
  };
}

/** Reader-facing operational status. Derived content is served by the owning reader. */
function runStatusOut(row: RunStatusRow): SourcePostProcessingRunOut {
  return {
    ...row,
    started_at: timestampString(row.started_at),
    completed_at: timestampString(row.completed_at),
    created_at: timestampString(row.created_at) ?? "",
    agent_run_id: null,
    input_item_ids: [],
    input_evidence_ids: [],
    output_artifact_ids: [],
    output_proposal_ids: [],
    output_job_ids: [],
    cursor_before_json: null,
    cursor_after_json: null,
    retrieval_context_json: {},
    item_decisions_json: [],
    summary: null,
    error_json: null,
  };
}

function decisionOut(row: WithAccessLevel<SourcePostProcessingItemDecisionRow>): SourcePostProcessingItemDecisionOut {
  const summaryOnly = bodyWithheld(row.effective_access_level);
  return {
    id: row.id,
    space_id: row.space_id,
    source_channel_id: row.source_channel_id,
    rule_id: row.rule_id,
    run_id: row.run_id,
    project_id: row.project_id,
    source_item_id: row.source_item_id,
    research_question_version: row.research_question_version,
    relevance: row.relevance,
    confidence: row.confidence,
    reason: summaryOnly ? null : row.reason,
    matched_context_refs: recordArray(row.matched_context_refs_json),
    review_status: row.review_status,
    action_json: recordValue(row.action_json) ?? {},
    item: {
      title: row.item_title ?? null,
      source_uri: summaryOnly ? null : row.item_source_uri ?? null,
      source_domain: row.item_source_domain ?? null,
      author: row.item_author ?? null,
      read_status: row.item_read_status ?? "unread",
      content_state: row.item_content_state ?? null,
    },
    rule_name: row.rule_name ?? null,
    run_status: row.run_status ?? null,
    run_created_at: timestampString(row.run_created_at),
    created_at: timestampString(row.created_at) ?? "",
    updated_at: timestampString(row.updated_at) ?? "",
  };
}

export function isRelevanceScreeningEnabled(
  actions: SourcePostProcessingActions,
  inputConfig: SourcePostProcessingInputConfig,
): boolean {
  return actions.mark_items || inputConfig.relevance_profile?.enabled === true;
}

export function normalizeActions(value: unknown): SourcePostProcessingActions {
  const defaults: SourcePostProcessingActions = {
    batch_digest: true,
    per_item_summary: false,
    extract_evidence: false,
    create_proposals: false,
    mark_items: false,
  };
  const record = recordValue(value) ?? {};
  return {
    batch_digest: booleanValue(record.batch_digest, defaults.batch_digest),
    per_item_summary: booleanValue(record.per_item_summary, defaults.per_item_summary),
    extract_evidence: booleanValue(record.extract_evidence, defaults.extract_evidence),
    create_proposals: booleanValue(record.create_proposals, defaults.create_proposals),
    mark_items: booleanValue(record.mark_items, defaults.mark_items),
  };
}

export function normalizeInputConfig(value: unknown): SourcePostProcessingInputConfig {
  const record = recordValue(value) ?? {};
  const window = enumValue(
    record.window,
    ["new_since_last_success", "local_day", "last_24h", "explicit"],
    "input_config_json.window",
    "new_since_last_success",
  );
  const contentProfile = enumValue(
    record.content_profile,
    ["generic", "arxiv_new_papers"],
    "input_config_json.content_profile",
    "generic",
  );
  const config: SourcePostProcessingInputConfig = {
    window,
    item_limit: boundedInt(record.item_limit, "input_config_json.item_limit", 10, 1, 100),
    max_batches_per_event: boundedInt(
      record.max_batches_per_event,
      "input_config_json.max_batches_per_event",
      10,
      1,
      50,
    ),
    processing_strategy: enumValue(
      record.processing_strategy,
      ["batch_digest", "screen_then_digest", "screen_extract_digest"],
      "input_config_json.processing_strategy",
      "batch_digest",
    ),
    content_source: enumValue(
      record.content_source,
      ["excerpt_only", "prefer_extracted_text_for_candidates", "require_extracted_text_for_candidates"],
      "input_config_json.content_source",
      "excerpt_only",
    ),
    include_excerpts: booleanValue(record.include_excerpts, true),
    include_evidence: booleanValue(record.include_evidence, false),
    timezone: timeZoneValue(record.timezone, "input_config_json.timezone"),
    retrieval_context: normalizeRetrievalContext(record.retrieval_context),
    candidate_prefilter: normalizeCandidatePrefilter(record.candidate_prefilter),
    deep_analysis: normalizeDeepAnalysis(record.deep_analysis),
  };
  if (stringValue(record.content_profile)) config.content_profile = contentProfile;
  const runtimeProfileId = stringValue(record.runtime_profile_id);
  if (runtimeProfileId) config.runtime_profile_id = runtimeProfileId;
  const structuredOutputSchemaId = stringValue(record.structured_output_schema_id);
  if (structuredOutputSchemaId) {
    if (structuredOutputSchemaId !== "source_post_processing.result.v1") {
      throw new SourceProcessingInputError(422, "input_config_json.structured_output_schema_id is not supported");
    }
    config.structured_output_schema_id = "source_post_processing.result.v1";
  }
  const summaryGoal = boundedString(record.summary_goal, "input_config_json.summary_goal", 2000);
  if (summaryGoal) config.summary_goal = summaryGoal;
  const outputInstructions = boundedString(record.output_instructions, "input_config_json.output_instructions", 4000);
  if (outputInstructions) config.output_instructions = outputInstructions;
  const relevanceProfile = normalizeRelevanceProfile(record.relevance_profile);
  if (relevanceProfile) config.relevance_profile = relevanceProfile;
  return config;
}

function normalizeCandidatePrefilter(value: unknown): SourcePostProcessingCandidatePrefilterConfig {
  const record = recordValue(value) ?? {};
  const minScore = record.min_score === undefined || record.min_score === null
    ? null
    : numberValue(record.min_score, "input_config_json.candidate_prefilter.min_score");
  if (minScore !== null && minScore < 0) {
    throw new SourceProcessingInputError(422, "input_config_json.candidate_prefilter.min_score must be at least 0");
  }
  const config: SourcePostProcessingCandidatePrefilterConfig = {
    enabled: booleanValue(record.enabled, false),
    mode: enumValue(
      record.mode,
      ["exact", "lexical", "hybrid", "hybrid_rerank"],
      "input_config_json.candidate_prefilter.mode",
      "hybrid",
    ),
    max_candidates: boundedInt(
      record.max_candidates,
      "input_config_json.candidate_prefilter.max_candidates",
      20,
      1,
      SOURCE_POST_PROCESSING_LIMITS.candidatePrefilterMax,
    ),
  };
  if (minScore !== null) config.min_score = Math.min(1_000_000, minScore);
  return config;
}

function normalizeDeepAnalysis(value: unknown): SourcePostProcessingDeepAnalysisConfig {
  const record = recordValue(value) ?? {};
  const relevance: Array<"relevant" | "maybe"> = Array.isArray(record.trigger_relevance)
    ? uniqueStrings(record.trigger_relevance).filter((item): item is "relevant" | "maybe" =>
        item === "relevant" || item === "maybe")
    : ["relevant"];
  const minConfidence = record.min_confidence === undefined || record.min_confidence === null
    ? 0.7
    : numberValue(record.min_confidence, "input_config_json.deep_analysis.min_confidence");
  if (minConfidence < 0 || minConfidence > 1) {
    throw new SourceProcessingInputError(422, "input_config_json.deep_analysis.min_confidence must be between 0 and 1");
  }
  return {
    enabled: booleanValue(record.enabled, false),
    trigger_relevance: relevance.length ? relevance : ["relevant"],
    min_confidence: minConfidence,
    max_candidates_per_run: boundedInt(
      record.max_candidates_per_run,
      "input_config_json.deep_analysis.max_candidates_per_run",
      5,
      1,
      SOURCE_POST_PROCESSING_LIMITS.deepAnalysisMaxCandidatesPerRun,
    ),
    content_source: enumValue(
      record.content_source,
      ["prefer_extracted_text", "require_extracted_text"],
      "input_config_json.deep_analysis.content_source",
      "prefer_extracted_text",
    ),
    output: enumValue(
      record.output,
      ["deep_report", "per_item_deep_summary"],
      "input_config_json.deep_analysis.output",
      "deep_report",
    ),
  };
}

function normalizeRelevanceProfile(value: unknown): SourcePostProcessingRelevanceProfile | undefined {
  const record = recordValue(value);
  if (!record) return undefined;
  const enabled = booleanValue(record.enabled, false);
  const objective = boundedString(record.objective, "input_config_json.relevance_profile.objective", 2000);
  const includeCriteria = boundedStringArray(record.include_criteria, "input_config_json.relevance_profile.include_criteria");
  const excludeCriteria = boundedStringArray(record.exclude_criteria, "input_config_json.relevance_profile.exclude_criteria");
  const mustHave = boundedStringArray(record.must_have, "input_config_json.relevance_profile.must_have");
  const niceToHave = boundedStringArray(record.nice_to_have, "input_config_json.relevance_profile.nice_to_have");
  const decisionPolicy = normalizeDecisionPolicy(record.decision_policy);
  const projectCriteria = normalizeProjectCriteria(record.project_criteria);
  if (enabled && !objective && includeCriteria.length === 0) {
    throw new SourceProcessingInputError(
      422,
      "input_config_json.relevance_profile requires an objective or include_criteria when enabled",
    );
  }
  const profile: SourcePostProcessingRelevanceProfile = {
    enabled,
    include_criteria: includeCriteria,
    exclude_criteria: excludeCriteria,
    must_have: mustHave,
    nice_to_have: niceToHave,
  };
  if (objective) profile.objective = objective;
  if (decisionPolicy) profile.decision_policy = decisionPolicy;
  if (projectCriteria) profile.project_criteria = projectCriteria;
  return profile;
}

function normalizeProjectCriteria(value: unknown): SourcePostProcessingProjectCriteria | undefined {
  const record = recordValue(value);
  if (!record) return undefined;
  const rawDomain = recordValue(record.domain_criteria) ?? {};
  const domainCriteria: Record<string, string[]> = {};
  for (const [key, raw] of Object.entries(rawDomain)) {
    if (!/^[a-z][a-z0-9_]*$/.test(key)) {
      throw new SourceProcessingInputError(422, `input_config_json.relevance_profile.project_criteria.domain_criteria contains invalid key ${key}`);
    }
    domainCriteria[key] = boundedStringArray(
      raw,
      `input_config_json.relevance_profile.project_criteria.domain_criteria.${key}`,
    );
  }
  const dateRangeStart = boundedString(record.date_range_start, "input_config_json.relevance_profile.project_criteria.date_range_start", 10);
  const dateRangeEnd = boundedString(record.date_range_end, "input_config_json.relevance_profile.project_criteria.date_range_end", 10);
  for (const [field, date] of [["date_range_start", dateRangeStart], ["date_range_end", dateRangeEnd]] as const) {
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new SourceProcessingInputError(422, `input_config_json.relevance_profile.project_criteria.${field} must be YYYY-MM-DD`);
    }
  }
  if (dateRangeStart && dateRangeEnd && dateRangeStart > dateRangeEnd) {
    throw new SourceProcessingInputError(
      422,
      "input_config_json.relevance_profile.project_criteria.date_range_start must be before date_range_end",
    );
  }
  const criteria: SourcePostProcessingProjectCriteria = {
    include_keywords: boundedStringArray(record.include_keywords, "input_config_json.relevance_profile.project_criteria.include_keywords"),
    exclude_keywords: boundedStringArray(record.exclude_keywords, "input_config_json.relevance_profile.project_criteria.exclude_keywords"),
    domain_criteria: domainCriteria,
    date_range_start: dateRangeStart ?? null,
    date_range_end: dateRangeEnd ?? null,
    source_restrictions: boundedStringArray(record.source_restrictions, "input_config_json.relevance_profile.project_criteria.source_restrictions"),
    required_evidence_fields: boundedStringArray(record.required_evidence_fields, "input_config_json.relevance_profile.project_criteria.required_evidence_fields"),
  };
  const populated = criteria.include_keywords.length > 0 || criteria.exclude_keywords.length > 0
    || Object.values(criteria.domain_criteria).some((items) => items.length > 0)
    || criteria.date_range_start !== null || criteria.date_range_end !== null
    || criteria.source_restrictions.length > 0 || criteria.required_evidence_fields.length > 0;
  return populated ? criteria : undefined;
}

function normalizeDecisionPolicy(value: unknown): SourcePostProcessingRelevanceDecisionPolicy | undefined {
  const record = recordValue(value);
  if (!record) return undefined;
  const relevant = boundedString(record.relevant, "input_config_json.relevance_profile.decision_policy.relevant", 500);
  const maybe = boundedString(record.maybe, "input_config_json.relevance_profile.decision_policy.maybe", 500);
  const notRelevant = boundedString(
    record.not_relevant,
    "input_config_json.relevance_profile.decision_policy.not_relevant",
    500,
  );
  if (!relevant && !maybe && !notRelevant) return undefined;
  const policy: SourcePostProcessingRelevanceDecisionPolicy = {};
  if (relevant) policy.relevant = relevant;
  if (maybe) policy.maybe = maybe;
  if (notRelevant) policy.not_relevant = notRelevant;
  return policy;
}

function boundedStringArray(value: unknown, field: string, maxCount = 20, maxLength = 200): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new SourceProcessingInputError(422, `${field} must be an array of strings`);
  const items = uniqueStrings(value);
  for (const item of items) {
    if (item.length > maxLength) throw new SourceProcessingInputError(422, `${field} entries must be at most ${maxLength} characters`);
  }
  if (items.length > maxCount) throw new SourceProcessingInputError(422, `${field} must contain at most ${maxCount} entries`);
  return items;
}

function normalizeRetrievalContext(value: unknown): SourcePostProcessingRetrievalContextConfig {
  const record = recordValue(value) ?? {};
  const defaultDomains: SourcePostProcessingRetrievalDomain[] = ["project"];
  const domains: SourcePostProcessingRetrievalDomain[] = Array.isArray(record.domains)
    ? uniqueStrings(record.domains).filter((domain): domain is SourcePostProcessingRetrievalDomain =>
        domain === "knowledge" || domain === "project" || domain === "memory" || domain === "source")
    : defaultDomains;
  const query = boundedString(record.query, "input_config_json.retrieval_context.query", 1024);
  return {
    enabled: booleanValue(record.enabled, false),
    domains: domains.length > 0 ? domains.slice(0, 4) : defaultDomains,
    ...(query ? { query } : {}),
    max_results_per_domain: boundedInt(
      record.max_results_per_domain,
      "input_config_json.retrieval_context.max_results_per_domain",
      6,
      1,
      20,
    ),
    mode: enumValue(
      record.mode,
      ["exact", "lexical", "hybrid", "hybrid_rerank"],
      "input_config_json.retrieval_context.mode",
      "hybrid",
    ),
  };
}

export function normalizeTriggerConfig(
  value: unknown,
  triggerType: SourcePostProcessingTriggerType,
  previousConfig?: Record<string, unknown> | null,
): SourcePostProcessingTriggerConfig {
  const record = recordValue(value) ?? {};
  const config = {
    min_new_items: boundedInt(record.min_new_items, "trigger_config_json.min_new_items", 1, 1, 1000),
    cooldown_seconds: boundedInt(record.cooldown_seconds, "trigger_config_json.cooldown_seconds", 900, 0, 86_400),
    cron: stringValue(record.cron) ?? undefined,
    ...(record.schedule !== undefined && record.schedule !== null ? { schedule: record.schedule as ScheduleSpec } : {}),
    timezone: stringValue(record.timezone) ?? "UTC",
    skip_when_no_new_items: booleanValue(record.skip_when_no_new_items, true),
  };
  if (triggerType === "schedule") {
    try {
      if (config.schedule && previousConfig === undefined) {
        // A stored rule is read as stored (a single run that already ran stays readable).
        config.schedule = parseScheduleSpec(config.schedule);
      } else if (config.schedule) {
        // A written rule given as a ScheduleSpec is stored normalized; the legacy cron goes with it.
        const normalized = normalizeScheduleConfig({ schedule: config.schedule }, { previous: previousConfig ?? null });
        config.schedule = normalized.schedule as ScheduleSpec;
        delete config.cron;
        if ("timezone" in config.schedule && config.schedule.timezone) config.timezone = config.schedule.timezone;
      } else computeNextRunAt({ cron: config.cron, timezone: config.timezone });
    } catch (error) {
      if (error instanceof InvalidScheduleError) throw new SourceProcessingInputError(422, error.message);
      throw error;
    }
  }
  return config;
}

export function normalizeTriggerType(value: unknown): SourcePostProcessingTriggerType {
  return enumValue(
    value,
    ["items_materialized", "schedule", "manual"],
    "trigger_type",
    "items_materialized",
  );
}

export function normalizeRuleStatus(value: unknown): SourcePostProcessingRuleStatus {
  return enumValue(value, ["active", "paused", "archived"], "status", "active");
}

export function normalizeItemRelevance(value: unknown): SourcePostProcessingItemRelevance {
  return enumValue(value, ["relevant", "maybe", "not_relevant"], "relevance", "relevant");
}

export function normalizeDecisionReviewStatus(value: unknown): SourcePostProcessingDecisionReviewStatus {
  return enumValue(
    value,
    ["pending", "accepted", "ignored", "queued", "proposed", "rerun", "dismissed"],
    "review_status",
    "pending",
  );
}

export function cursorWatermark(cursorJson: unknown): SourceWatermark | null {
  const cursor = recordValue(cursorJson);
  const watermark = recordValue(cursor?.source_watermark);
  const createdAt = stringValue(watermark?.created_at);
  const id = stringValue(watermark?.id);
  return createdAt && id ? { created_at: createdAt, id } : null;
}

export function timestampString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const text = String(value);
  return text ? text : null;
}

function schedulerStatus(rule: SourcePostProcessingRuleRow): "active" | "paused" | "archived" {
  if (rule.status === "archived") return "archived";
  if (rule.status === "active" && rule.trigger_type === "schedule") return "active";
  return "paused";
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function recordArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === "object" && !Array.isArray(item))
    : [];
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}

function uniqueStrings(value: unknown[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    const text = stringValue(item);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
  }
  return result;
}

function stringValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * An IANA time zone the rule's local day and its briefing stream are read in.
 * Validated on write: the value goes straight into `AT TIME ZONE`, where an
 * unknown zone fails every Brief list and detail that scans the rule's runs.
 */
function timeZoneValue(value: unknown, field: string): string {
  const raw = stringValue(value);
  if (!raw) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: raw });
  } catch {
    throw new SourceProcessingInputError(422, `${field} must be a valid IANA time zone`);
  }
  return raw;
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function boundedInt(value: unknown, field: string, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new SourceProcessingInputError(422, `${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function numberValue(value: unknown, field: string): number {
  const parsed = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim()
      ? Number(value)
      : Number.NaN;
  if (!Number.isFinite(parsed)) throw new SourceProcessingInputError(422, `${field} must be a number`);
  return parsed;
}

function boundedString(value: unknown, field: string, maxLength: number): string | undefined {
  const text = stringValue(value);
  if (!text) return undefined;
  if (text.length > maxLength) {
    throw new SourceProcessingInputError(422, `${field} must be at most ${maxLength} characters`);
  }
  return text;
}

function enumValue<const Values extends readonly string[]>(
  value: unknown,
  allowed: Values,
  field: string,
  fallback: Values[number],
): Values[number] {
  const raw = stringValue(value);
  if (!raw) return fallback;
  if ((allowed as readonly string[]).includes(raw)) return raw as Values[number];
  throw new SourceProcessingInputError(422, `${field} must be one of: ${allowed.join(", ")}`);
}

function itemWindowWhere(input: {
  spaceId: string;
  sourceChannelId: string;
  inputConfig: SourcePostProcessingInputConfig;
  cursor: SourceWatermark | null;
}): { clauses: string[]; params: unknown[] } {
  const params: unknown[] = [input.spaceId, input.sourceChannelId];
  const clauses = [
    "source_items.space_id = $1",
    "source_items.deleted_at IS NULL",
    channelItemLinkExistsSql("source_items.space_id", "source_items.id", "$2"),
  ];
  if (input.inputConfig.window === "new_since_last_success" && input.cursor) {
    params.push(input.cursor.created_at, input.cursor.id);
    clauses.push(`(date_trunc('milliseconds', created_at), id) > ($${params.length - 1}::timestamptz, $${params.length})`);
  } else if (input.inputConfig.window === "last_24h") {
    params.push(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
    clauses.push(`created_at >= $${params.length}::timestamptz`);
  } else if (input.inputConfig.window === "local_day") {
    const range = localDayRange(input.inputConfig.timezone);
    params.push(range.start, range.end);
    clauses.push(`created_at >= $${params.length - 1}::timestamptz`);
    clauses.push(`created_at < $${params.length}::timestamptz`);
  }
  return { clauses, params };
}

function channelItemLinkExistsSql(spaceExpression: string, itemExpression: string, channelExpression: string): string {
  return `EXISTS (
    SELECT 1
      FROM source_channel_item_links channel_item_link
     WHERE channel_item_link.space_id = ${spaceExpression}
       AND channel_item_link.source_channel_id = ${channelExpression}
       AND channel_item_link.source_item_id = ${itemExpression}
       AND channel_item_link.status = 'active'
  )`;
}

function decisionListWhere(input: {
  spaceId: string;
  userId: string;
  connectionId?: string | null;
  projectId?: string | null;
  ruleId?: string | null;
  relevance?: SourcePostProcessingItemRelevance | null;
  excludeNotRelevant?: boolean;
  reviewStatus?: SourcePostProcessingDecisionReviewStatus | null;
}): { where: string; params: unknown[] } {
  const params: unknown[] = [input.spaceId, input.userId];
  const clauses = ["d.space_id = $1", sourceItemReadableClause("ii", "$2", false),
    processingProjectReadable("d", "$2"), channelAdmitsReader("d", "$2")];
  if (input.connectionId) {
    params.push(input.connectionId);
    clauses.push(`d.source_channel_id = $${params.length}`);
  }
  if (input.projectId) {
    params.push(input.projectId);
    clauses.push(`d.project_id = $${params.length}`);
  }
  if (input.ruleId) {
    params.push(input.ruleId);
    clauses.push(`d.rule_id = $${params.length}`);
  }
  if (input.excludeNotRelevant) clauses.push("d.relevance <> 'not_relevant'");
  if (input.relevance) {
    params.push(input.relevance);
    clauses.push(`d.relevance = $${params.length}`);
  }
  if (input.reviewStatus) {
    params.push(input.reviewStatus);
    clauses.push(`d.review_status = $${params.length}`);
  }
  return { where: clauses.join(" AND "), params };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * The local calendar day `now` falls in, as a half-open UTC interval.
 * Both dates begin at their first real instant, including midnight gaps.
 */
export function localDayRange(timezone: string, now = new Date()): { start: string; end: string } {
  const { startUtcIso, endUtcIso } = localDayUtcBounds(localDateNow(timezone, now), timezone);
  return { start: startUtcIso, end: endUtcIso };
}

/** Configuration admission excludes mutable cursor/fire progress. */
export function sourceProcessingRuleFingerprint(rule:SourcePostProcessingRuleRow):string{
 return createHash('sha256').update(JSON.stringify([rule.agent_id,rule.project_id,rule.status,rule.trigger_type,rule.trigger_config_json,rule.input_config_json,rule.actions_json])).digest('hex');
}

export function sourceRuleExecutionFingerprint(rule: SourcePostProcessingRuleRow): string {
  return JSON.stringify([sourceProcessingRuleFingerprint(rule), rule.project_id !== null && isAutoResearchRuleName(rule.name)]);
}

export function isAutoResearchRuleName(name: string): boolean {
  return name.startsWith("Auto Research:");
}

/** What actually started a processing run (`source_post_processing_runs.trigger_type`). */
function processingTrigger(type: string | null | undefined): "scheduled" | "manual" | "event" {
  return type === "schedule" ? "scheduled" : type === "manual" ? "manual" : "event";
}
