import {assertSourceConnectionReadable} from '../sourceConnectionAccess.js';
import {discoverMonitorParent,lockMonitorParent,lockMonitorCreation,SourceMonitorScopeConflict,type MonitorParent} from '../sourceMonitorParent.js';
import {assertLegacySourceOwner} from '../goals/compatibility.js';
import { createHash, randomUUID } from "node:crypto";
import { InterestProfileService } from "../../interestProfile/index.js";
import type { ServerConfig } from "../../../config.js";
import { HttpError, objectValue, optionalString, requiredString, type Queryable, type SpaceUserIdentity, withQueryableTransaction } from "../../routeUtils/common.js";
import { normalizeSourceConnectionCreateGovernance } from "../sourceConsent.js";
import { SourceProviderCatalogService, type ResolvedSourceProviderConnector } from "../catalog/sourceProviderCatalogService.js";
import { channelTopicSql, syncChannelCollectionSchedule } from "../sourceConnectionScheduler.js";
import { computeNextRunAtFromScheduleRule, parseSourceScheduleRule, sourceScheduleRuleFromSpec, type SourceScheduleRule } from "../sourceScheduleInput.js";
import { insertProposalRow } from "../../proposals/reviewPackets.js";
import { PgProposalApplyService } from "../../proposals/applyService.js";
import { CustomSourceCredentialService } from "../customSources/customSourceCredentialService.js";
import type { ResearchCompiledQuery, ResearchProviderKey } from "@rainver/protocol";
import { ResearchProviderCompiler } from "../../research/queryPlanning/providerCompiler.js";
import { PgSourcesRepository, SourceChannelScanInProgress } from "../repository.js";
import { closeSubscriptionWindow, openSubscriptionWindow } from "./subscriptionWindows.js";

interface SourceChannelProposalActor {
  forceReview?: boolean;
  agentId?: string | null;
  runId?: string | null;
  idempotencyKey?: string | null;
  projectId?: string | null;
}

interface SourceChannelRow {
  id: string;
  space_id: string;
  source_connection_id: string;
  source_name?: string;
  created_by_user_id: string;
  project_id?: string|null;
  source_owner_user_id?: string;
  goal_id?:string|null;
  name: string;
  channel_type: string;
  endpoint_url: string | null;
  query_json: unknown;
  provider_query_json: unknown;
  query_fingerprint: string | null;
  status: string;
  fetch_frequency: string;
  schedule_rule_json: unknown;
  created_at: unknown;
  updated_at: unknown;
  provider_key?: string;
  provider_display_name?: string;
  connector_key?: string;
  connector_mapping_id?: string;
  connection_status?: string;
  native_draft?: boolean;
  capture_policy?: string;
  scan_status?: string | null;
  scan_metadata_json?: unknown;
  scan_next_run_at?: unknown;
  scan_last_run_at?: unknown;
  search_spec_provider_query_json?: unknown;
  search_spec_query_fingerprint?: string | null;
  research_query_attempt_id?: string | null;
  subscription_status?: string;
  recommendation_message?: string | null;
  last_notified_at?: unknown;
  connection_visibility?: string;
}

interface SelectedResearchAttemptChannelInput {
  attemptId: string;
  providerKey: ResearchProviderKey;
  compiledQuery: ResearchCompiledQuery;
  credentialId?: string;
  name?: string;
}

export class SourceChannelCreateConflict extends HttpError {}
export class SourceChannelMutationError extends HttpError {}

export class SourceChannelService {
  private readonly catalog: SourceProviderCatalogService;
  private readonly researchCompiler = new ResearchProviderCompiler();

  constructor(private readonly db: Queryable, private readonly config: ServerConfig) {
    this.catalog = new SourceProviderCatalogService(db);
  }

  async list(identity: SpaceUserIdentity, filters: { status?: string | null; providerKey?: string | null; connectionId?: string | null }) {
    const params: unknown[] = [identity.spaceId, identity.userId];
    const clauses = ["ch.space_id = $1", "ch.created_by_user_id = $2"];
    if (filters.connectionId) {
      params.push(filters.connectionId);
      clauses.push(`ch.source_connection_id = $${params.length}`, "sc.deleted_at IS NULL");
    } else {
      clauses.push("NOT (sc.status IN ('paused','archived') AND COALESCE(sc.config_json @> '{\"native_draft\":true}'::jsonb, false))");
    }
    if (filters.status) { params.push(filters.status); clauses.push(`ch.status = $${params.length}`); }
    if (filters.providerKey) { params.push(filters.providerKey); clauses.push(`p.provider_key = $${params.length}`); }
    const result = await this.db.query<SourceChannelRow>(
      `${this.selectSql()} WHERE ${clauses.join(" AND ")} ORDER BY ch.updated_at DESC, ch.id DESC`,
      params,
    );
    return result.rows.map((row) => this.channelOut(row));
  }

  /**
   * Channels other members created that this person follows or has left —
   * the ones they can leave or rejoin. Their own channels are paused or
   * archived instead, from the channel itself.
   */
  async listFollowed(identity: SpaceUserIdentity) {
    const result = await this.db.query<SourceChannelRow>(
      `SELECT channel_row.*, sub.status AS subscription_status
         FROM (${this.selectSql()}) channel_row
         JOIN source_channel_user_subscriptions sub
           ON sub.space_id=channel_row.space_id AND sub.source_channel_id=channel_row.id
        WHERE sub.space_id=$1 AND sub.user_id=$2 AND sub.status IN ('subscribed','muted')
          AND channel_row.created_by_user_id <> $2
          AND channel_row.status <> 'archived'
          AND channel_row.connection_visibility='space_shared'
        ORDER BY sub.updated_at DESC, channel_row.id DESC`,
      [identity.spaceId, identity.userId],
    );
    return result.rows.map((row) => ({
      ...this.channelOut(row),
      goal_id:null,
      subscription_status: row.subscription_status as "subscribed" | "muted",
    }));
  }

  async listRecommendations(identity: SpaceUserIdentity) {
    const result = await this.db.query<SourceChannelRow>(
      `SELECT channel_row.*, sub.status AS subscription_status,
              sub.recommendation_message, sub.last_notified_at
         FROM (${this.selectSql()}) channel_row
         JOIN source_channel_user_subscriptions sub
           ON sub.space_id=channel_row.space_id AND sub.source_channel_id=channel_row.id
        WHERE sub.space_id=$1 AND sub.user_id=$2 AND sub.status='pending'
          AND channel_row.status='active'
          AND channel_row.connection_visibility='space_shared'
        ORDER BY sub.updated_at DESC, channel_row.id DESC`,
      [identity.spaceId, identity.userId],
    );
    return result.rows.map((row) => ({
      ...this.channelOut(row),
      goal_id:null,
      subscription_status: row.subscription_status ?? "pending",
      recommendation_message: row.recommendation_message ?? null,
      last_notified_at: row.last_notified_at ?? null,
    }));
  }

  async decideRecommendation(
    identity: SpaceUserIdentity,
    channelId: string,
    decision: "subscribed" | "dismissed" | "muted",
  ) {
    const now = new Date().toISOString();
    return withQueryableTransaction(this.db, async (db) => {
      const result = await db.query<{ status: string }>(
        `UPDATE source_channel_user_subscriptions sub
            SET status=$4::varchar(32), updated_at=$5::timestamptz
           FROM source_channels ch, source_connections sc
          WHERE sub.space_id=$1 AND sub.user_id=$2 AND sub.source_channel_id=$3
            AND sub.status='pending' AND ch.id=sub.source_channel_id AND ch.space_id=sub.space_id
            AND ch.status='active'
            AND sc.id=ch.source_connection_id AND sc.space_id=ch.space_id
            AND sc.visibility='space_shared' AND sc.deleted_at IS NULL
        RETURNING sub.status`,
        [identity.spaceId, identity.userId, channelId, decision, now],
      );
      if (!result.rows[0]) throw new HttpError(404, "Pending source recommendation not found");
      if (decision === "subscribed") {
        await openSubscriptionWindow(db, { spaceId: identity.spaceId, channelId, userId: identity.userId, at: now });
      }
      return { source_channel_id: channelId, status: result.rows[0].status, updated_at: now };
    });
  }

  /**
   * Leaves or rejoins a channel the person already has a subscription row
   * for. Unsubscribing (`muted`) stops new items and digest delivery and
   * ends this person's automatic interest facts from the channel — the
   * profile's derived facts are rebuilt on the next pass from what they still
   * subscribe to — while everything delivered inside the subscription window
   * stays readable (historical eligibility). Resubscribing opens a new
   * window; it grants nothing the connection would not grant today.
   */
  async setSubscription(
    identity: SpaceUserIdentity,
    channelId: string,
    status: "subscribed" | "muted",
  ): Promise<{ source_channel_id: string; status: string; updated_at: string }> {
    const now = new Date().toISOString();
    return withQueryableTransaction(this.db, async (db) => {
      const result = await db.query<{ status: string; previous: string }>(
        `UPDATE source_channel_user_subscriptions sub
            SET status = $4::varchar(32), updated_at = $5::timestamptz
           FROM (SELECT status AS previous FROM source_channel_user_subscriptions
                  WHERE space_id = $1 AND user_id = $2 AND source_channel_id = $3) prior,
                source_channels ch
          WHERE sub.space_id = $1 AND sub.user_id = $2 AND sub.source_channel_id = $3
            AND sub.status IN ('subscribed', 'muted')
            AND ch.id = sub.source_channel_id AND ch.space_id = sub.space_id
            AND ch.status <> 'archived'
        RETURNING sub.status, prior.previous`,
        [identity.spaceId, identity.userId, channelId, status, now],
      );
      const updated = result.rows[0];
      if (!updated) throw new HttpError(404, "Source channel subscription not found");
      const ref = { spaceId: identity.spaceId, channelId, userId: identity.userId, at: now };
      if (status === "subscribed") await openSubscriptionWindow(db, ref);
      else await closeSubscriptionWindow(db, ref);
      if (updated.previous === "subscribed" && status === "muted") {
        await new InterestProfileService(db).forgetAutomaticFacts(identity.spaceId, identity.userId);
      }
      return { source_channel_id: channelId, status: updated.status, updated_at: now };
    });
  }

  /**
   * Return canonical channel DTOs for a trusted project/workflow response.
   * Project bindings can reference channels created by another member, so this
   * intentionally scopes by space and exact ids rather than the user-owned
   * listing above.
   */
  async listForSpaceByIds(identity: SpaceUserIdentity, channelIds: string[]) {
    const ids = [...new Set(channelIds.filter((id) => id.trim().length > 0))];
    if (ids.length === 0) return [];
    const result = await this.db.query<SourceChannelRow>(
      `${this.selectSql()}
        WHERE ch.space_id=$1 AND ch.id=ANY($2::text[])
        ORDER BY array_position($2::text[], ch.id)`,
      [identity.spaceId, ids],
    );
    return result.rows.map((row) => ({...this.channelOut(row),goal_id:row.created_by_user_id===identity.userId?row.goal_id??null:null}));
  }

  async get(identity: SpaceUserIdentity, channelId: string) {
    const row=await this.getRaw(identity,channelId);
    return row?this.channelOut(row):null;
  }

  async create(identity: SpaceUserIdentity, body: Record<string, unknown>, nativeDraft=false) {
    requiredString(body.provider_key, "provider_key");
    return withQueryableTransaction(this.db, async db => {
      const root=typeof (this.db as {connect?:unknown}).connect==='function'&&typeof (this.db as {release?:unknown}).release!=='function';
      await lockMonitorCreation(db,identity,root);
      return new SourceChannelService(db, this.config).createLocked(identity, body, nativeDraft);
    });
  }

  async createActivationDraft(identity: SpaceUserIdentity, body: Record<string, unknown>) {
    return withQueryableTransaction(this.db, async (db) => {
      await lockMonitorCreation(db, identity);
      return new SourceChannelService(db, this.config).createActivationDraftLocked(identity, body);
    });
  }

  private createActivationDraftLocked(identity: SpaceUserIdentity, body: Record<string, unknown>) {
    return this.createLocked(identity, {
      ...body, source_connection_id: null, status: "paused", _initial_status: "paused", _force_create: true,
    }, false, true);
  }

  private async createLocked(identity: SpaceUserIdentity, body: Record<string, unknown>, nativeDraft=false, activationDraft=false) {
    const providerKey = requiredString(body.provider_key, "provider_key");
    const provider = await this.catalog.resolve(providerKey);
    const credentialId = optionalString(body.credential_id);
    if (credentialId) {
      await new CustomSourceCredentialService(this.db, this.config).requireOwnCredential(identity, credentialId);
    }
    const query = objectValue(body.query);
    const input = {
      ...query,
      endpoint_url: optionalString(body.endpoint_url) ?? optionalString(query.endpoint_url),
      query,
    };
    const researchProviderKey = researchProviderForConnector(provider.connector_key);
    const compiledResearch = researchProviderKey ? this.researchCompiler.compileNative(researchProviderKey, input) : null;
    const compiled = compiledResearch
      ? { query: compiledResearch.query, providerQuery: compiledResearch.query, endpointUrl: null }
      : normalizeNonSearchChannel(provider.connector_key, input);
    const fingerprint = provider.connector_key==='agent_native_search'?createHash('sha256').update(JSON.stringify(compiled.query)).digest('hex'):compiledResearch?.fingerprint ?? genericChannelFingerprint(providerKey, provider.connector_key, compiled.endpointUrl);
    const requestedSourceName = optionalString(body.source_name) ?? provider.provider_display_name;
    const sourceName = activationDraft || (nativeDraft && !body.source_connection_id)
      ? await this.availableConnectionName(identity, provider.mapping_id, optionalString(body.project_id), requestedSourceName)
      : requestedSourceName;
    const name = optionalString(body.name) ?? this.defaultName(providerKey, compiled.providerQuery);
    const frequency = optionalString(body.fetch_frequency) ?? "daily";
    if (!["manual", "hourly", "daily", "weekly"].includes(frequency)) {
      throw new SourceChannelMutationError(422, "fetch_frequency must be manual, hourly, daily, or weekly");
    }
    if(nativeDraft&&provider.connector_key!=='agent_native_search')throw new HttpError(403,'Native draft only');
    const status = nativeDraft||body.status === "paused" ? "paused" : "active";
    const schedule = resolveChannelSchedule(body, frequency, status);
    let projectId = optionalString(body.project_id);
    // A monitor added from a Source's own page names that Source. Do not
    // guess the connection from the provider. The monitor could land on
    // another Source of the same provider.
    const targetConnectionId = optionalString(body.source_connection_id);
    const targetConnection = targetConnectionId
      ? await this.requireOwnConnection(identity, targetConnectionId, provider.mapping_id, nativeDraft)
      : null;
    if(targetConnection){
      if(projectId&&projectId!==targetConnection.project_id)throw new SourceMonitorScopeConflict();
      projectId=targetConnection.project_id;
    }
    const existing = body._force_create === true
      ? { rows: [] as SourceChannelRow[] }
      : await this.db.query<SourceChannelRow>(
      `${this.selectSql()} WHERE ch.space_id = $1 AND ch.created_by_user_id = $2
         AND CASE WHEN ch.channel_type='search' THEN ss.query_fingerprint ELSE ch.query_fingerprint END = $3
         AND ${targetConnection ? "ch.source_connection_id = $4" : "sc.project_id IS NOT DISTINCT FROM $4"}
         AND ch.status <> 'archived' AND sc.deleted_at IS NULL
         AND (sc.status='active' OR ($5::boolean AND sc.status='paused' AND sc.config_json @> '{"native_draft":true}'::jsonb))
         LIMIT 1`,
      [identity.spaceId, identity.userId, fingerprint, targetConnection ? targetConnection.id : projectId, Boolean(targetConnection && nativeDraft)],
    );
    const reused = existing.rows[0];
    if (reused) {
      if (!nativeDraft || targetConnection?.status !== "paused" || reused.connection_status !== "paused") {
        return this.channelOut(reused);
      }
      const draftName = await this.availableConnectionName(identity, provider.mapping_id, projectId, requestedSourceName, targetConnection.id);
      const channelName = name.slice(0, 512);
      if (draftName === reused.source_name && channelName === reused.name) return this.channelOut(reused);
      const now = new Date().toISOString();
      await this.db.query("UPDATE source_connections SET name=$3,updated_at=$4 WHERE id=$1 AND space_id=$2", [
        targetConnection.id, identity.spaceId, draftName, now,
      ]);
      await this.db.query("UPDATE source_channels SET name=$3,updated_at=$4 WHERE id=$1 AND space_id=$2", [
        reused.id, identity.spaceId, channelName, now,
      ]);
      return this.channelOut({ ...reused, name: channelName, source_name: draftName, updated_at: now });
    }

    const now = new Date().toISOString();
    const governance = normalizeSourceConnectionCreateGovernance(identity, {
      ...body,
      connector_type: provider.connector_type,
      policy: body.policy ?? {},
      consent: body.consent ?? {},
      capture_policy: body.capture_policy ?? "reference_only",
    });
    const connection = targetConnection ?? await this.ensureConnection(identity, provider, sourceName, governance, nativeDraft?{...body,_initial_status:'paused'}:body);
    const channelResult = await this.db.query<SourceChannelRow>(
      `INSERT INTO source_channels (
         id, space_id, source_connection_id, created_by_user_id, name, channel_type,
         endpoint_url, query_json, provider_query_json, query_fingerprint, status,
         fetch_frequency, schedule_rule_json, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,$13::jsonb,$14,$14)
       RETURNING *`,
      [
        randomUUID(), identity.spaceId, connection.id, identity.userId, name.slice(0, 512),
        channelType(provider.connector_key), compiled.endpointUrl,
        compiledResearch ? null : JSON.stringify(compiled.query), compiledResearch ? null : JSON.stringify(compiled.providerQuery),
        compiledResearch ? null : fingerprint,
        status, frequency, JSON.stringify(schedule.rule), now,
      ],
    );
    const channel = channelResult.rows[0]!;
    if (compiledResearch) {
      await this.db.query(
        `INSERT INTO source_search_specs
          (id,space_id,source_channel_id,provider_key,research_query_attempt_id,
           compiled_provider_query_json,query_fingerprint,active_version,activated_at,created_at,updated_at)
         VALUES ($1,$2,$3,$4,NULL,$5::jsonb,$6,1,$7,$7,$7)`,
        [randomUUID(), identity.spaceId, channel.id, researchProviderKey, JSON.stringify(compiledResearch.query), compiledResearch.fingerprint, now],
      );
    }
    if(!nativeDraft){
    await this.db.query(
      `INSERT INTO source_channel_user_subscriptions (
         id, space_id, source_channel_id, user_id, status, library_enabled, digest_enabled, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,'subscribed',true,true,$5,$5)
       ON CONFLICT (space_id, source_channel_id, user_id) DO UPDATE SET status='subscribed', updated_at=EXCLUDED.updated_at`,
      [randomUUID(), identity.spaceId, channel.id, identity.userId, now],
    );
    await openSubscriptionWindow(this.db, { spaceId: identity.spaceId, channelId: channel.id, userId: identity.userId, at: now });
    }
    await syncChannelCollectionSchedule(this.db, channel.id, { nextRunAt: schedule.nextRunAt });
    // Read the actual parent metadata, not caller-supplied root defaults when
    // this is a child of an existing Source (name, Project and capture policy).
    const created=await this.getRaw(identity,channel.id);
    if(!created)throw new HttpError(404,'Source channel not found');
    return this.channelOut(created);
  }

  /** Materialize a selected research attempt without recompiling or rewriting its query. */
  async createFromSelectedResearchAttempt(identity: SpaceUserIdentity, input: SelectedResearchAttemptChannelInput) {
    return withQueryableTransaction(this.db, (db) =>
      new SourceChannelService(db, this.config).createFromSelectedResearchAttemptLocked(identity, input));
  }

  private async createFromSelectedResearchAttemptLocked(identity: SpaceUserIdentity, input: SelectedResearchAttemptChannelInput) {
    if (input.compiledQuery.provider_key !== input.providerKey) {
      throw new HttpError(422, "Selected attempt provider does not match its compiled query");
    }
    const existing = await this.db.query<SourceChannelRow>(
      `${this.selectSql()} WHERE ch.space_id=$1 AND ss.research_query_attempt_id=$2 LIMIT 1`,
      [identity.spaceId, input.attemptId],
    );
    if (existing.rows[0]) return this.channelOut(existing.rows[0]);

    const provider = await this.catalog.resolve(input.providerKey);
    if (input.credentialId) {
      await new CustomSourceCredentialService(this.db, this.config).requireOwnCredential(identity, input.credentialId);
    }
    const now = new Date().toISOString();
    const sourceName = provider.provider_display_name;
    const governance = normalizeSourceConnectionCreateGovernance(identity, {
      connector_type: provider.connector_type,
      policy: {},
      consent: {},
      capture_policy: "reference_only",
    });
    const connection = await this.ensureConnection(identity, provider, sourceName, governance, {
      credential_id: input.credentialId,
    });
    const channelId = randomUUID();
    const name = input.name ?? this.defaultName(input.providerKey, input.compiledQuery.query);
    const schedule = resolveChannelSchedule({}, "daily", "active");
    const channelResult = await this.db.query<SourceChannelRow>(
      `INSERT INTO source_channels (
         id,space_id,source_connection_id,created_by_user_id,name,channel_type,
         endpoint_url,query_json,provider_query_json,query_fingerprint,status,
         fetch_frequency,schedule_rule_json,created_at,updated_at
       ) VALUES ($1,$2,$3,$4,$5,'search',NULL,NULL,NULL,NULL,'active','daily',$6::jsonb,$7,$7)
       RETURNING *`,
      [channelId, identity.spaceId, connection.id, identity.userId, name.slice(0, 512), JSON.stringify(schedule.rule), now],
    );
    await this.db.query(
      `INSERT INTO source_search_specs (
         id,space_id,source_channel_id,provider_key,research_query_attempt_id,
         compiled_provider_query_json,query_fingerprint,active_version,activated_at,created_at,updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,1,$8,$8,$8)`,
      [randomUUID(), identity.spaceId, channelId, input.providerKey, input.attemptId, JSON.stringify(input.compiledQuery.query), input.compiledQuery.fingerprint, now],
    );
    await this.db.query(
      `INSERT INTO source_channel_user_subscriptions (
         id, space_id, source_channel_id, user_id, status, library_enabled, digest_enabled, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,'subscribed',true,true,$5,$5)
       ON CONFLICT (space_id, source_channel_id, user_id) DO UPDATE SET status='subscribed', updated_at=EXCLUDED.updated_at`,
      [randomUUID(), identity.spaceId, channelId, identity.userId, now],
    );
    await openSubscriptionWindow(this.db, { spaceId: identity.spaceId, channelId: channelId, userId: identity.userId, at: now });
    await syncChannelCollectionSchedule(this.db, channelId, { nextRunAt: schedule.nextRunAt });
    return this.channelOut({
      ...channelResult.rows[0]!,
      source_name: sourceName,
      provider_key: provider.provider_key,
      provider_display_name: provider.provider_display_name,
      connector_key: provider.connector_key,
      connector_mapping_id: provider.mapping_id,
      connection_status: connection.status,
      capture_policy: governance.capturePolicy,
      search_spec_provider_query_json: input.compiledQuery.query,
      search_spec_query_fingerprint: input.compiledQuery.fingerprint,
      research_query_attempt_id: input.attemptId,
    });
  }

  async proposeActivation(identity: SpaceUserIdentity, body: Record<string, unknown>, actor: SourceChannelProposalActor = {}) {
    const { channel, proposal, replay } = await withQueryableTransaction(this.db, async (db) => {
      const service = new SourceChannelService(db, this.config);
      const root = typeof (this.db as {connect?: unknown}).connect === "function"
        && typeof (this.db as {release?: unknown}).release !== "function";
      await lockMonitorCreation(db, identity, root);
      const existing = actor.runId && actor.idempotencyKey
        ? await db.query<{ id: string; status: string; payload_json: unknown }>(
          `SELECT id, status, payload_json FROM proposals
            WHERE space_id=$1 AND created_by_run_id=$2
              AND proposal_type='source_channel_activation'
              AND action_idempotency_key=$3`,
          [identity.spaceId, actor.runId, actor.idempotencyKey],
        )
        : { rows: [] as Array<{ id: string; status: string; payload_json: unknown }> };
      if (existing.rows[0]) {
        const { id, status, payload_json } = existing.rows[0];
        const channel = await service.get(identity, requiredString(objectValue(payload_json).source_channel_id, "source_channel_id"));
        if (!channel) throw new HttpError(404, "Source channel not found");
        return { channel, proposal: { id, status }, replay: true };
      }
      const channel = await service.createActivationDraftLocked(identity, body);
      const channelId = requiredString(channel.id, "source_channel_id");
      const proposal = await insertProposalRow(db, {
        spaceId: identity.spaceId,
        proposalType: "source_channel_activation",
        title: `Activate Source Channel: ${String(channel.name ?? "channel")}`,
        payload: {
          proposal_type: "source_channel_activation",
          action_id: "source.channel.propose_activation",
          source_channel_id: channelId,
          draft_updated_at: channel.updated_at instanceof Date ? channel.updated_at.toISOString() : requiredString(channel.updated_at, "draft_updated_at"),
          ...(actor.idempotencyKey ? { idempotency_key: actor.idempotencyKey } : {}),
        },
        rationale: "Activate a reviewed Source Channel and its underlying governed connection.",
        createdByUserId: actor.agentId ? null : identity.userId,
        createdByAgentId: actor.agentId ?? null,
        createdByRunId: actor.runId ?? null,
        actionIdempotencyKey: actor.idempotencyKey ?? null,
        projectId: actor.projectId ?? null,
        visibility: "space_shared",
        riskLevel: "medium",
        requiredApproverRole: "owner",
      });
      return { channel, proposal, replay: false };
    });
    if (replay) return { channel, proposal, auto_applied: proposal.status === "accepted" };
    const channelId = requiredString(channel.id, "source_channel_id");
    const autoApplied = actor.agentId && !actor.forceReview
      ? await PgProposalApplyService.fromConfig(this.config).acceptAgentProposalIfGranted(proposal.id, {
        actionId: "source.channel.propose_activation",
        resourceKind: "source_channel",
        resourceId: channelId,
      })
      : null;
    return { channel, proposal: autoApplied?.proposal ?? proposal, auto_applied: Boolean(autoApplied) };
  }

  async discoverCreator(identity:SpaceUserIdentity,channelId:string){
    const row=await this.getRaw(identity,channelId);if(!row)throw new HttpError(404,'Source channel not found');return row;
  }
  async requireCreator(identity: SpaceUserIdentity, channelId: string,expectedParent?:MonitorParent) {
    const current=await this.getRaw(identity,channelId);if(!current)throw new HttpError(404,'Source channel not found');
    if(expectedParent&&expectedParent.id!==current.source_connection_id)throw new SourceMonitorScopeConflict();
    await lockMonitorParent(this.db,identity,expectedParent??await discoverMonitorParent(this.db,identity,current.source_connection_id));
    const row=await this.db.query('SELECT id FROM source_channels WHERE id=$1 AND space_id=$2 AND created_by_user_id=$3 AND source_connection_id=$4 FOR UPDATE',[channelId,identity.spaceId,identity.userId,current.source_connection_id]);
    if(!row.rows.length)throw new SourceMonitorScopeConflict();
    return current;
  }

  async update(identity: SpaceUserIdentity, channelId: string, body: Record<string, unknown>) {
    return withQueryableTransaction(this.db,db=>new SourceChannelService(db,this.config).updateLocked(identity,channelId,body));
  }

  private async updateLocked(identity: SpaceUserIdentity, channelId: string, body: Record<string, unknown>) {
    await this.requireCreator(identity,channelId);
    const current = await this.getRaw(identity, channelId);
    if (!current) throw new HttpError(404, "Source channel not found");
    this.assertNotNativeDraft(current);
    if (current.connection_status === "paused" || current.connection_status === "archived") {
      throw new SourceChannelMutationError(409, "Source connection must be active to update its monitor");
    }
    await assertLegacySourceOwner(this.db,identity.spaceId,channelId);
    const frequency = optionalString(body.fetch_frequency) ?? current.fetch_frequency;
    if (!["manual", "hourly", "daily", "weekly"].includes(frequency)) throw new SourceChannelMutationError(422, "Invalid fetch_frequency");
    const status = optionalString(body.status) ?? current.status;
    if (!["active", "paused", "archived"].includes(status)) throw new SourceChannelMutationError(422, "Invalid channel status");
    const schedule = resolveChannelSchedule(body, frequency, status, current.schedule_rule_json);
    if (current.search_spec_query_fingerprint && (body.query !== undefined || body.endpoint_url !== undefined)) {
      throw new SourceChannelMutationError(409, "Search query configuration is versioned and cannot be edited in place; create a new monitor version");
    }
    let queryJson = current.query_json;
    let providerQueryJson = current.provider_query_json;
    let endpointUrl = current.endpoint_url;
    let fingerprint = current.query_fingerprint;
    if (body.query !== undefined || body.endpoint_url !== undefined) {
      if (!current.connector_key || !current.provider_key) throw new SourceChannelMutationError(409, "Source channel provider mapping is unavailable");
      const query = objectValue(body.query ?? current.query_json);
      const compiled = normalizeNonSearchChannel(current.connector_key, {
        ...query, endpoint_url: optionalString(body.endpoint_url) ?? current.endpoint_url ?? optionalString(query.endpoint_url), query,
      });
      queryJson = compiled.query;
      providerQueryJson = compiled.providerQuery;
      endpointUrl = compiled.endpointUrl;
      fingerprint = genericChannelFingerprint(current.provider_key, current.connector_key, compiled.endpointUrl);
    }
    const result = await this.db.query<SourceChannelRow>(
      `UPDATE source_channels SET name=COALESCE($3,name), endpoint_url=$4, query_json=$5::jsonb, provider_query_json=$6::jsonb, query_fingerprint=$7, status=$8, fetch_frequency=$9, schedule_rule_json=$10::jsonb, updated_at=$11
        WHERE space_id=$1 AND id=$2 RETURNING *`,
      [identity.spaceId, channelId, optionalString(body.name), endpointUrl, jsonbParameter(queryJson), jsonbParameter(providerQueryJson), fingerprint, status, frequency, JSON.stringify(schedule.rule), new Date().toISOString()],
    );
    const row = result.rows[0]!;
    const sourceName = optionalString(body.source_name);
    if (sourceName) {
      await this.db.query(
        `UPDATE source_connections SET name=$3, updated_at=$4
           WHERE space_id=$1 AND id=(SELECT source_connection_id FROM source_channels WHERE space_id=$1 AND id=$2)`,
        [identity.spaceId, channelId, sourceName, new Date().toISOString()],
      );
    }
    // Its owner setting the status to active resumes a topic held paused; other edits leave a hold in place.
    await syncChannelCollectionSchedule(this.db, row.id, { nextRunAt: schedule.nextRunAt, resume: optionalString(body.status) === "active" });
    return this.get(identity, channelId);
  }

  async scan(identity: SpaceUserIdentity, channelId: string) {
    return withQueryableTransaction(this.db,db=>new SourceChannelService(db,this.config).scanLocked(identity,channelId));
  }
  async ensureScan(identity: SpaceUserIdentity, channelId: string): Promise<void> {
    try {
      await withQueryableTransaction(this.db, db =>
        new SourceChannelService(db, this.config).scanLocked(identity, channelId, { regularScanOnly: true }),
      );
    } catch (error) {
      if (!(error instanceof SourceChannelScanInProgress)) throw error;
    }
  }

  private async scanLocked(identity: SpaceUserIdentity, channelId: string, options?: { regularScanOnly?: boolean }) {
    const current = await this.requireCreator(identity, channelId);
    this.assertNotNativeDraft(current);
    const job = await new PgSourcesRepository(this.db, this.config).scanChannel(identity, channelId, options);
    return {
      id: job.id,
      space_id: job.space_id,
      connection_id: job.connection_id,
      job_type: job.job_type,
      status: job.status,
      metadata_json: { source_channel_id: channelId, created_by: "manual_scan" },
      created_at: job.created_at,
    };
  }

  private assertNotNativeDraft(channel: SourceChannelRow) {
    if (channel.native_draft && (channel.connection_status === "paused" || channel.connection_status === "archived")) {
      throw new SourceChannelMutationError(409, "Manage this search draft from its Goal");
    }
  }

  private async requireOwnConnection(identity: SpaceUserIdentity, connectionId: string, providerMappingId: string, nativeDraft: boolean) {
    const result = await this.db.query<{ id: string; status: string; provider_connector_id: string }>(
      `SELECT id, status, provider_connector_id FROM source_connections
        WHERE id=$1 AND space_id=$2 AND owner_user_id=$3
          AND deleted_at IS NULL
          AND (status='active' OR ($4::boolean AND status='paused' AND config_json @> '{"native_draft":true}'::jsonb))`,
      [connectionId, identity.spaceId, identity.userId, nativeDraft],
    );
    const connection = result.rows[0];
    if (!connection) throw new HttpError(404, "Source not found");
    if (connection.provider_connector_id !== providerMappingId) {
      throw new SourceChannelMutationError(422, "The Source does not use this provider");
    }
    const parent=await discoverMonitorParent(this.db,identity,connection.id);
    await lockMonitorParent(this.db,identity,parent);
    return { id: connection.id, status: connection.status,project_id:parent.project_id };
  }

  private async availableConnectionName(identity: SpaceUserIdentity, mappingId: string, projectId: string | null, name: string, excludeId: string | null = null) {
    const { rows } = await this.db.query<{ name: string }>(
      `SELECT name FROM source_connections
        WHERE space_id=$1 AND owner_user_id=$2 AND provider_connector_id=$3
          AND project_id IS NOT DISTINCT FROM $4 AND deleted_at IS NULL AND status <> 'archived'
          AND id IS DISTINCT FROM $5`,
      [identity.spaceId, identity.userId, mappingId, projectId, excludeId],
    );
    const names = new Set(rows.map((row) => row.name));
    let candidate = name.slice(0, 512);
    for (let number = 2; names.has(candidate); number++) {
      const suffix = ` (${number})`;
      candidate = name.slice(0, 512 - suffix.length) + suffix;
    }
    return candidate;
  }

  private async ensureConnection(identity: SpaceUserIdentity, provider: ResolvedSourceProviderConnector, name: string, governance: ReturnType<typeof normalizeSourceConnectionCreateGovernance>, body: Record<string, unknown>) {
    const projectId = optionalString(body.project_id);
    const visibility = optionalString(body.visibility) ?? "private";
    const existing = body._force_create === true
      ? { rows: [] as Array<{ id: string; status: string }> }
      : await this.db.query<{ id: string; status: string }>(
      `SELECT id, status FROM source_connections
        WHERE space_id=$1 AND owner_user_id=$2 AND provider_connector_id=$3
          AND project_id IS NOT DISTINCT FROM $4
          AND deleted_at IS NULL AND status = 'active'
        ORDER BY updated_at DESC LIMIT 1`,
      [identity.spaceId, identity.userId, provider.mapping_id, projectId],
    );
    if (existing.rows[0]) return existing.rows[0];
    const connectionName = body._force_create === true
      ? name
      : await this.availableConnectionName(identity, provider.mapping_id, projectId, name);
    const now = new Date().toISOString();
    const result = await this.db.query<{ id: string; status: string }>(
      `INSERT INTO source_connections (
         id, space_id, project_id, provider_connector_id, owner_user_id, credential_id, visibility, access_level, name,
         status, capture_policy, trust_level, topic_hints_json, consent_json, policy_json, config_json,
         created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,'full',$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb,$16,$16)
       ON CONFLICT DO NOTHING
       RETURNING id, status`,
      [
        randomUUID(), identity.spaceId, projectId, provider.mapping_id, identity.userId, optionalString(body.credential_id), visibility, connectionName,
        body._initial_status === "paused" ? "paused" : "active", governance.capturePolicy, governance.trustLevel,
        JSON.stringify(Array.isArray(body.topic_hints) ? body.topic_hints : []), JSON.stringify(governance.consent), JSON.stringify(governance.policy), JSON.stringify(objectValue(body.transport_config ?? body.config)), now,
      ],
    );
    if (result.rows[0]) return result.rows[0];
    // A Source that owns its connection must never fall back to someone
    // else's: the only conflict left is its own name being taken.
    if (body._force_create === true) throw new SourceChannelCreateConflict(409, `A source named "${name}" already exists`);
    const concurrent = await this.db.query<{ id: string; status: string }>(
      `SELECT id, status FROM source_connections
        WHERE space_id=$1 AND owner_user_id=$2 AND provider_connector_id=$3
          AND project_id IS NOT DISTINCT FROM $4
          AND deleted_at IS NULL AND status = 'active'
        ORDER BY updated_at DESC LIMIT 1`,
      [identity.spaceId, identity.userId, provider.mapping_id, projectId],
    );
    if (!concurrent.rows[0]) throw new SourceChannelCreateConflict(409, "Source connection could not be created");
    return concurrent.rows[0];
  }

  private async getRaw(identity: SpaceUserIdentity, channelId: string) {
    const result = await this.db.query<SourceChannelRow>(`${this.selectSql()} WHERE ch.space_id=$1 AND ch.id=$2 AND ch.created_by_user_id=$3 AND sc.space_id=ch.space_id AND sc.deleted_at IS NULL LIMIT 1`, [identity.spaceId, channelId, identity.userId]);
    const row=result.rows[0]??null;
    if(row)await assertSourceConnectionReadable(this.db,identity,row.source_connection_id);
    return row;
  }

  private selectSql() {
    return `SELECT ch.*, p.provider_key, p.display_name AS provider_display_name, c.connector_key,
                   spc.id AS connector_mapping_id, sc.name AS source_name, sc.status AS connection_status,
                   sc.config_json @> '{"native_draft":true}'::jsonb AS native_draft,
                   COALESCE(
                     (SELECT g.id FROM source_goals g JOIN source_goal_bindings b ON b.goal_id=g.id AND b.space_id=g.space_id
                       WHERE g.space_id=ch.space_id AND b.spec_json->>'source_channel_id'=ch.id
                         AND g.active_version_id IS NOT NULL AND g.status<>'deleted' LIMIT 1),
                     (SELECT g.id FROM source_goals g
                       WHERE sc.status='paused' AND sc.config_json @> '{"native_draft":true}'::jsonb
                         AND c.connector_key='agent_native_search'
                         AND g.id=ch.query_json->>'goal_id' AND g.space_id=ch.space_id
                         AND g.owner_user_id=ch.created_by_user_id AND g.owner_user_id=sc.owner_user_id
                         AND g.project_id IS NOT DISTINCT FROM sc.project_id AND g.status<>'deleted'),
                     ct.id
                   ) AS goal_id, sc.capture_policy, sc.project_id, sc.owner_user_id AS source_owner_user_id, sc.visibility AS connection_visibility,
                   ctt.status AS scan_status, st.metadata_json AS scan_metadata_json,
                   ctt.next_run_at AS scan_next_run_at, COALESCE(st.last_run_at, ctt.last_run_at) AS scan_last_run_at,
                   ss.compiled_provider_query_json AS search_spec_provider_query_json,
                   ss.query_fingerprint AS search_spec_query_fingerprint,
                   ss.research_query_attempt_id
              FROM source_channels ch
              JOIN source_connections sc ON sc.id=ch.source_connection_id
              JOIN source_provider_connectors spc ON spc.id=sc.provider_connector_id
              JOIN source_providers p ON p.id=spc.provider_id
              JOIN source_connectors c ON c.id=spc.connector_id
              LEFT JOIN source_search_specs ss ON ss.source_channel_id=ch.id AND ss.space_id=ch.space_id
              LEFT JOIN scheduler_tasks st
                ON st.task_type='source_channel_scan' AND st.task_key=ch.id AND st.space_id=ch.space_id
              LEFT JOIN source_goals ct
                ON ct.space_id=ch.space_id AND ct.legacy_channel_id=ch.id AND ${channelTopicSql("ct")} AND ct.status<>'deleted'
              LEFT JOIN scheduler_tasks ctt
                ON ctt.task_type='source_goal_tick' AND ctt.task_key=ct.id AND ctt.space_id=ch.space_id`;
  }

  private channelOut(row: SourceChannelRow) {
    return {
      id: row.id,
      space_id: row.space_id,
      source_connection_id: row.source_connection_id,
      source_name: row.source_name ?? row.provider_display_name ?? "Source",
      name: row.name,
      channel_type: row.channel_type,
      endpoint_url: row.endpoint_url,
      query: row.channel_type === "search"
        ? objectValue(row.search_spec_provider_query_json)
        : objectValue(row.query_json),
      provider_query: row.channel_type === "search"
        ? objectValue(row.search_spec_provider_query_json)
        : objectValue(row.provider_query_json),
      query_fingerprint: row.channel_type === "search"
        ? row.search_spec_query_fingerprint
        : row.query_fingerprint,
      research_query_attempt_id: row.research_query_attempt_id ?? null,
      status: row.status,
      fetch_frequency: row.fetch_frequency,
      schedule_rule: row.schedule_rule_json ?? null,
      connector_key: row.connector_key,
      provider: { key: row.provider_key ?? null, display_name: row.provider_display_name ?? null },
      connection_status: row.connection_status ?? null,
      capture_policy: row.capture_policy ?? null,
      scan_state: {
        status: row.scan_status ?? null,
        cursor: objectValue(objectValue(row.scan_metadata_json).cursor),
        watermark: objectValue(objectValue(row.scan_metadata_json).watermark),
        next_run_at: row.scan_next_run_at instanceof Date?row.scan_next_run_at.toISOString():row.scan_next_run_at ?? null,
        last_run_at: row.scan_last_run_at instanceof Date?row.scan_last_run_at.toISOString():row.scan_last_run_at ?? null,
      },
      goal_id: row.goal_id ?? null,
      project_id: row.project_id ?? null,
      source_owner_user_id: row.source_owner_user_id,
      created_by_user_id: row.created_by_user_id,
      created_at: row.created_at instanceof Date?row.created_at.toISOString():row.created_at,
      updated_at: row.updated_at instanceof Date?row.updated_at.toISOString():row.updated_at,
    };
  }

  private defaultName(providerKey: string, query: Record<string, unknown>) {
    if (providerKey === "arxiv") {
      if (query.mode === "all") return "All arXiv papers";
      return String(query.search_query ?? query.categories ?? "search").slice(0, 180).trim();
    }
    if (providerKey === "openalex") return String(query.search ?? "OpenAlex search").slice(0, 180).trim();
    if (providerKey === "semantic_scholar") return String(query.query ?? "Semantic Scholar search").slice(0, 180).trim();
    if (providerKey === "web_search") return String(query.q ?? "Web search").slice(0, 180).trim();
    return "channel";
  }
}

function jsonbParameter(value: unknown): string | null {
  return value === null || value === undefined ? null : JSON.stringify(value);
}

function channelType(connectorKey: string): string {
  if (["arxiv_api", "openalex_api", "semantic_scholar_api", "brave_web_search_api"].includes(connectorKey)) return "search";
  if (connectorKey === "rss" || connectorKey === "atom") return "feed";
  if (connectorKey === "web_page") return "web_page";
  return "custom_source";
}

function researchProviderForConnector(connectorKey: string): ResearchProviderKey | null {
  if (connectorKey === "arxiv_api") return "arxiv";
  if (connectorKey === "openalex_api") return "openalex";
  if (connectorKey === "semantic_scholar_api") return "semantic_scholar";
  if (connectorKey === "brave_web_search_api") return "web_search";
  return null;
}

function normalizeNonSearchChannel(connectorKey: string, input: Record<string, unknown>) {
  if(connectorKey==='agent_native_search'){const q=objectValue(input.query);if(typeof q.native_query!=='string'||q.native_query.length>1000||typeof q.goal_id!=='string')throw new SourceChannelMutationError(422,'Native search needs a bounded goal query');return {query:q,providerQuery:q,endpointUrl:null};}
  const endpointUrl = optionalString(input.endpoint_url);
  if (!endpointUrl) throw new SourceChannelMutationError(422, `${connectorKey} channel requires endpoint_url`);
  try { new URL(endpointUrl); } catch { throw new SourceChannelMutationError(422, "endpoint_url must be a valid URL"); }
  return { query: {}, providerQuery: {}, endpointUrl };
}

function genericChannelFingerprint(providerKey: string, connectorKey: string, endpointUrl: string | null): string {
  return createHash("sha256")
    .update(JSON.stringify({ connector: connectorKey, endpoint: endpointUrl, provider: providerKey }))
    .digest("hex");
}

/**
 * Only a manual frequency drops the rule. A paused or archived channel keeps
 * its rule without a next run, so resuming it returns to the user's time.
 */
export function resolveChannelSchedule(body: Record<string, unknown>, frequency: string, status: string, existingRule?: unknown): { nextRunAt: string | null; rule: SourceScheduleRule | null } {
  if (frequency === "manual") return { nextRunAt: null, rule: null };
  const raw = body.schedule_rule && typeof body.schedule_rule === "object" ? body.schedule_rule as Record<string, unknown> : null;
  // The channel's own stored rule is read as stored (a one-time or ended rule stays itself, with nothing due), never
  // re-validated as a new request.
  const stored = !raw && objectValue(existingRule).frequency === frequency ? parseSourceScheduleRule(existingRule) : null;
  const rule: SourceScheduleRule = raw
    ? normalizeRule(raw, frequency)
    : stored ? stored
    : objectValue(existingRule).frequency === frequency
      ? normalizeRule(existingRule as Record<string, unknown>, frequency)
      : frequency === "hourly"
        ? { frequency: "hourly", minute: 0 }
        : frequency === "weekly"
          ? { frequency: "weekly", weekday: 1, hour: 3, minute: 0 }
          : { frequency: "daily", hour: 3, minute: 0 };
  return { nextRunAt: status === "active" ? computeNextRunAtFromScheduleRule(rule, new Date()) : null, rule };
}

function normalizeRule(raw: Record<string, unknown>, frequency: string): SourceScheduleRule {
  if (raw.schedule !== undefined && raw.schedule !== null) {
    let rule: ReturnType<typeof sourceScheduleRuleFromSpec>;
    try { rule = sourceScheduleRuleFromSpec(raw.schedule); } catch (error) { throw new SourceChannelMutationError(422, (error as Error).message); }
    if (rule.frequency !== frequency) throw new SourceChannelMutationError(422, `fetch_frequency must be ${rule.frequency} for this rule`);
    return rule;
  }
  if (raw.frequency !== frequency) throw new SourceChannelMutationError(422, "schedule_rule.frequency must match fetch_frequency");
  const number = (key: string, min: number, max: number) => {
    const value = Number(raw[key]);
    if (!Number.isInteger(value) || value < min || value > max) throw new SourceChannelMutationError(422, `schedule_rule.${key} is invalid`);
    return value;
  };
  if (frequency === "hourly") return { frequency: "hourly", minute: number("minute", 0, 59) };
  if (frequency === "daily") return { frequency: "daily", hour: number("hour", 0, 23), minute: number("minute", 0, 59) };
  return { frequency: "weekly", weekday: number("weekday", 1, 7), hour: number("hour", 0, 23), minute: number("minute", 0, 59) };
}
