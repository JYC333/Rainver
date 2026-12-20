import {MonitoringControlError} from './operationErrors.js';
import {lockProposalTransitions} from '../../systemActions/operations/proposalTransitions.js';
import { SourceBackfillExecutionService } from '../../sources/sourceBackfillExecutionService.js';
import { localMonitoringDate } from './budget.js';
import { PgSchedulerTaskStore } from '../../scheduler/taskStore.js';
import { reviewPlacement } from './reviewPlacement.js';
import { assertMonitoringOwnsSource } from './sourceOwnership.js';
import { MONITORING_TASK, configureMonitoringSchedule, describeMonitoringSchedule, monitoringDispatchUntil, monitoringRule } from '../../sources/monitoring/schedule.js';
import { prepareMonitoringRecent } from '../../sources/monitoring/recent.js';
import { reconcileStoppedMonitoring, setMonitoringPausedLocked, stoppedMonitoringJob } from './lifecycle.js';
import { contentDecisionFromDb } from '../../access/contentAccessQuery.js';
import { inheritContentAccessGrants } from '../../access/contentAccessInheritance.js';
import { monitoringDetailsOnly, monitoringScheduleOnly } from './details.js';
import { InvalidScheduleError, normalizeScheduleSpec } from '../../scheduler/scheduleSpec.js';
import { SourceChannelService } from '../../sources/channels/sourceChannelService.js';
import { randomUUID } from 'node:crypto';
import { ProposeProjectMonitoringSchema, MonitoringDetailsSchema, ProjectMonitoringConfigSchema, MonitoringRunRequestSchema, MonitoringSourceSetupSchema, type ProjectMonitoringConfig, type ProjectMonitoringState } from '@rainver/protocol';
import type { ServerConfig } from '../../../config.js';
import { HttpError, parseBody, withQueryableTransaction, type Queryable, type SpaceUserIdentity } from '../../routeUtils/common.js';
import { assertProjectWriter, assertProjectWriterForMutation, assertProjectReadable, lockActiveProjectForMutation, canWriteProject } from '../access.js';
import { ProjectSourceProposalService } from '../projectSourceProposalService.js';
import { SourceBackfillPlanningService } from '../../sources/sourceBackfillService.js';
import { assertSourceConnectionManageable } from '../../sources/sourceConnectionAccess.js';
import { admitSourceWorkRun, ensureSourceWorkUse, requestSourceWork, sourceWorkAuthority } from '../../projectResources/sourceWork.js';
import { PROJECT_MONITORING_OUTPUTS } from '@rainver/protocol';
import { insertProposalRow } from '../../proposals/reviewPackets.js';
import { advisoryLock, findIdempotentOperation, fingerprintOf } from '../projectOperationIdempotency.js';
import { PgJobQueueRepository } from '../../jobs/repository.js';
import { appendVersion, getVersion, monitoringConfigIdentity, versionOut, type VersionRow } from './repository.js';
import { assertProjectMonitoringClock, insertMonitoring, liveMonitorings, lockMonitoring, MonitoringTargetChoice, monitoringOfVersion, monitoringSummaries, readMonitoring, resolveMonitoringTarget, type MonitoringRow } from './monitorings.js';
import { monitoringCandidates, monitoringFeedback } from '../../sources/monitoring/candidates.js';
import { goalVisibleSql } from '../../sources/goals/itemVisibility.js';
import { goalPresentationTitleSql } from '../../sources/goals/presentation.js';
import { projectSupply } from '../../informationCenter/repository.js';
const COVERAGE_TOPIC_LIMIT = 50;
export class ProjectMonitoringService {
  constructor(private readonly db: Queryable, private readonly config: ServerConfig) {}
  async setup(identity: SpaceUserIdentity, projectId: string, input: unknown) {
    const body = parseBody(MonitoringSourceSetupSchema, input);
    return new ProjectSourceProposalService(this.db, this.config).proposeSourceSetup(identity, projectId, {
      idempotency_key: `monitoring:${body.idempotency_key}`,
      source: {
        provider_key: ({rss:'generic_rss',atom:'generic_atom',web_page:'generic_web_page'} as Record<string,string>)[body.provider_key ?? ''] ?? 'arxiv',
        project_id: projectId,
        visibility: 'space_shared',
        name: `Monitoring ${body.idempotency_key}`,
        source_name: `Monitoring ${body.idempotency_key}`,
        query: {
          ...(!body.provider_key || body.provider_key === 'arxiv' ? {search_query: body.query} : {endpoint_url: body.query})
        },
        fetch_frequency: 'manual',
        capture_policy: 'reference_only',
        config: {
          daily_inbox_briefing: false
        },
        ...(body.provider_key === 'web_page' ? {policy:{retention_policy:'full_text'}} : {}),
        _force_create: true
      },
      binding: {
        project_id: projectId,
        standing_comparison_enabled: false,
        extraction_policy: {
          profile_key: 'generic_document_v1'
        }
      }
    });
  }
  async propose(identity: SpaceUserIdentity, projectId: string, input: unknown, actor: {
    agentId?: string | null;
    runId?: string | null;
    proposalKind?: 'scope' | 'details';
    visibility?: 'private' | 'selected_users' | 'space_shared';
    /** The Source owner just approved this person's request for it (ADR 0039 §2): drafted as theirs, within that approval. */
    approvedResourceRequestId?: string | null;
  } = {}) {
    const body = parseBody(ProposeProjectMonitoringSchema, input);
    // The request's identity is what was asked; the stored rule is normalized (validated zone/cron, interval anchor).
    const requestHash = fingerprintOf(body);
    if (body.config.schedule?.collection) {
      try {
        body.config.schedule.collection = normalizeScheduleSpec(body.config.schedule.collection);
      } catch (error) {
        if (error instanceof InvalidScheduleError) throw new MonitoringControlError(422, error.message);
        throw error;
      }
    }
    return withQueryableTransaction(this.db, async tx => {
      await assertProjectWriter(tx,identity.spaceId,projectId,identity.userId);
      await lockActiveProjectForMutation(tx, identity.spaceId, projectId);
      await assertProjectWriterForMutation(tx, identity.spaceId, projectId, identity.userId);
      await advisoryLock(tx, identity.spaceId, 'monitoring-config', `${projectId}:${body.idempotency_key}`);
      const previous = await tx.query<{
        id: string;
        payload_json: Record<string, unknown>;
      }>(`SELECT id,payload_json FROM proposals WHERE space_id=$1 AND project_id=$2 AND proposal_type IN ('project_information_monitoring_activation','project_information_monitoring_details') AND action_idempotency_key=$3`, [identity.spaceId, projectId, body.idempotency_key]);
      if (previous.rows[0]) {
        if (previous.rows[0].payload_json.request_hash !== requestHash) throw new MonitoringControlError(409, 'Idempotency key has different parameters');
        return {
          proposal: previous.rows[0],
          monitoring_id: typeof previous.rows[0].payload_json.monitoring_id === 'string' ? previous.rows[0].payload_json.monitoring_id : null
        };
      }
      // Which monitoring this changes (ADR 0039 §3): named, the only one, or a new one; several unnamed ask which.
      const target = await resolveMonitoringTarget(tx, identity.spaceId, projectId, body);
      if (target.mode === 'choose') throw new MonitoringTargetChoice(target);
      const existing: MonitoringRow | null = target.mode === 'change' ? target.row : null;
      // Exact coverage only, decided under the Project row lock so retries and concurrent keys see one answer. An
      // explicit create always creates, also with the same configuration as another monitoring.
      if (existing) {
        const covered = await this.existingExactCoverage(tx, identity, projectId, body.config, existing);
        if (covered) return covered;
        if (existing.active_version_id !== body.expected_active_version_id) throw new MonitoringControlError(409, 'Monitoring version changed');
      } else {
        await assertMonitoringOwnsSource(tx, identity.spaceId, body.config.source_channel_id);
        if (body.expected_active_version_id) throw new MonitoringControlError(409, 'Monitoring version changed');
      }
      if (actor.proposalKind === 'details' && !body.expected_active_version_id) throw new MonitoringControlError(422, "An active version is required for details");
      // Another member's Source (ADR 0039 §2): without managing it, only within its owner's offer for Project monitoring
      // (or their approval of this person's request). Outside it nothing is drafted: the owner is asked, and their
      // approval drafts exactly this as this person's, for the Project owner's own approval of scope and budget.
      // A change within the approved Source and scope (details) reads nothing new and needs none of this.
      const detailsOnlyChange = !!body.expected_active_version_id && actor.proposalKind !== 'scope'
        && monitoringDetailsOnly(versionOut(await getVersion(tx, identity.spaceId, projectId, body.expected_active_version_id)).config, body.config);
      const sourceAuthority = detailsOnlyChange ? null : await sourceWorkAuthority(tx, identity, { channelId: body.config.source_channel_id, projectId, purpose: 'project_monitoring', subjectId: existing?.id ?? null,
        outputs: PROJECT_MONITORING_OUTPUTS, approvedRequestId: actor.approvedResourceRequestId ?? null });
      if (sourceAuthority?.basis === 'outside') {
        const requestId = await requestSourceWork(tx, sourceAuthority, { spaceId: identity.spaceId, requesterUserId: identity.userId, purpose: 'project_monitoring',
          operation: { kind: 'project_monitoring.propose', input: body as unknown as Record<string, unknown>, source_channel_id: body.config.source_channel_id },
          runId: actor.runId ?? null, agentId: actor.agentId ?? null, key: `monitoring:${projectId}:${body.idempotency_key}`.slice(0, 255) });
        return {
          monitoring_id: existing?.id ?? null, proposal: null, dependencies: [],
          resource_request: { request_id: requestId, exceeded: sourceAuthority.exceeded },
          explanation: 'Nothing was drafted: this Source is another member\'s and their offer to this Project does not cover this monitoring. The request went to them; once they approve it, it is drafted as yours for the Project owner\'s approval. Declined or unanswered within 7 days, nothing happens.',
        };
      }
      await assertProjectMonitoringClock(tx, identity.spaceId, projectId, existing?.id ?? null, body.config);
      const monitoring = existing ?? await insertMonitoring(tx, identity.spaceId, projectId, identity.userId);
      // Only this monitoring's own pending drafts are outdated by the new one; other monitorings' cards stay.
      const candidates=(await tx.query<{id:string}>(`SELECT pr.id FROM proposals pr JOIN project_information_monitoring_versions v ON v.proposal_id=pr.id AND v.space_id=pr.space_id WHERE pr.space_id=$1 AND pr.project_id=$2 AND v.monitoring_id=$3 AND pr.proposal_type IN ('project_information_monitoring_activation','project_information_monitoring_details') AND pr.status='pending' ORDER BY pr.id`,[identity.spaceId,projectId,monitoring.id])).rows.map(row=>row.id);
      const transitions=await lockProposalTransitions(tx,identity.spaceId,candidates);
      const supersedePrevious=async(proposalId:string)=>{
        const current=(await tx.query<{id:string}>(`SELECT pr.id FROM proposals pr JOIN project_information_monitoring_versions v ON v.proposal_id=pr.id AND v.space_id=pr.space_id WHERE pr.space_id=$1 AND pr.project_id=$2 AND v.monitoring_id=$4 AND pr.proposal_type IN ('project_information_monitoring_activation','project_information_monitoring_details') AND pr.status='pending' AND pr.id<>$3`,[identity.spaceId,projectId,proposalId,monitoring.id])).rows.map(row=>row.id);
        transitions.assertCovered(current);
        await tx.query(`UPDATE proposals SET status='superseded',updated_at=now() WHERE space_id=$1 AND id=ANY($2::varchar[]) AND status='pending'`,[identity.spaceId,current]);
        await transitions.finish();
      };
      if (body.expected_active_version_id && actor.proposalKind !== 'scope') {
        const current = await getVersion(tx, identity.spaceId, projectId, body.expected_active_version_id);
        if (monitoringDetailsOnly(versionOut(current).config, body.config)) {
          const placement = await reviewPlacement(tx, identity, projectId, 'reviewer', { visibility: actor.visibility, runId: actor.runId });
          const version = await appendVersion(tx, identity.spaceId, projectId, monitoring.id, identity.userId, body.config, current);
          const proposal = await insertProposalRow(tx, {
            spaceId: identity.spaceId,
            projectId,
            proposalType: 'project_information_monitoring_details',
            title: 'Update monitoring details within approved scope',
            rationale: 'Presentation changes and lower limits retain the approved source and history scope.',
            payload: {
              proposal_type: 'project_information_monitoring_details',
              monitoring_id: monitoring.id,
              version_id: version.id,
              config_hash: version.config_hash,
              expected_active_version_id: body.expected_active_version_id,
              request_hash: requestHash
            },
            createdByUserId: identity.userId,
            createdByAgentId: actor.agentId ?? null,
            createdByRunId: placement.runId,
            visibility: placement.visibility,
            ownerUserId: identity.userId,
            requiredApproverRole: 'reviewer',
            riskLevel: 'low',
            actionIdempotencyKey: body.idempotency_key
          });
          if (placement.visibility === 'selected_users' && placement.runId) await inheritContentAccessGrants(tx, {
            spaceId: identity.spaceId,
            sourceResourceType: 'run',
            sourceResourceId: placement.runId,
            targetResourceType: 'proposal',
            targetResourceId: proposal.id,
            inheritedAt: new Date().toISOString()
          });
          await tx.query(`UPDATE project_information_monitoring_versions SET proposal_id=$3 WHERE id=$1 AND space_id=$2`, [version.id, identity.spaceId, proposal.id]);
          await supersedePrevious(proposal.id);
          return {
            monitoring_id: monitoring.id,
            version: versionOut({
              ...version,
              proposal_id: String(proposal.id)
            }),
            proposal,
            dependencies: [],
            in_conversation: placement.inConversation
          };
        }
        if (actor.proposalKind === 'details') throw new MonitoringControlError(422, 'Details cannot change execution scope');
      }
      // Only the Project owner (or a Space owner/admin) approves an activation: place it where they can read it.
      const placement = await reviewPlacement(tx, identity, projectId, 'owner', { visibility: actor.visibility, runId: actor.runId });
      const source = await requireMonitoringSource(tx, identity, projectId, body.config.source_channel_id, undefined, { kind: 'checked' });
      if ((source.connector_key === 'web_page') !== (body.config.incremental_strategy === 'page_changes')) throw new MonitoringControlError(422, 'Fixed pages require page_changes; feeds and searches require new_items');
      if (source.connector_key === 'arxiv_api' && Date.parse(body.config.to) > Date.now()) throw new MonitoringControlError(422, 'History end must not be in the future');
      const version = await appendVersion(tx, identity.spaceId, projectId, monitoring.id, identity.userId, body.config);
      const priorVersion = body.expected_active_version_id ? await getVersion(tx, identity.spaceId, projectId, body.expected_active_version_id) : null;
      const previousConfig = priorVersion ? versionOut(priorVersion).config : null;
      // The Source's synchronization is shared (ADR 0039 §3): an approved history import of exactly this Source, query
      // and range, by this or another monitoring of the Project, is reused instead of fetching the same history again.
      const sameHistory = (row: VersionRow) => { const cfg = versionOut(row).config; return row.source_channel_id === body.config.source_channel_id && row.query_fingerprint === version.query_fingerprint && cfg.from === body.config.from && cfg.to === body.config.to && cfg.total_candidates === body.config.total_candidates; };
      const sibling = priorVersion && sameHistory(priorVersion) ? null : (await tx.query<VersionRow>(`SELECT v.* FROM project_information_monitoring_versions v JOIN source_backfill_plans p ON p.id=v.backfill_plan_id AND p.space_id=v.space_id JOIN proposals pr ON pr.id=p.proposal_id AND pr.space_id=p.space_id
         WHERE v.space_id=$1 AND v.project_id=$2 AND v.monitoring_id IS NOT NULL AND v.id<>$3 AND v.source_channel_id=$4 AND v.query_fingerprint=$5 AND pr.status='accepted' ORDER BY v.created_at DESC`, [identity.spaceId, projectId, version.id, body.config.source_channel_id, version.query_fingerprint])).rows.find(sameHistory) ?? null;
      const historyFrom = priorVersion && sameHistory(priorVersion) ? priorVersion : sibling;
      const reusePlan = !!historyFrom;
      let plan: {
        id: string;
      };
      let history: {
        proposal: {
          id: string;
        };
      };
      let dependencies: Record<string, unknown>[] = [];
      if (reusePlan) {
        const approved = await tx.query<{
          id: string;
          proposal_id: string;
        }>(`SELECT p.id,p.proposal_id FROM source_backfill_plans p JOIN proposals pr ON pr.id=p.proposal_id AND pr.space_id=p.space_id WHERE p.id=$1 AND p.space_id=$2 AND pr.status='accepted'`, [historyFrom!.backfill_plan_id, identity.spaceId]);
        if (!approved.rows[0]) throw new MonitoringControlError(409, 'Existing history approval is unavailable');
        plan = {
          id: approved.rows[0].id
        };
        history = {
          proposal: {
            id: approved.rows[0].proposal_id
          }
        };
        await tx.query(`UPDATE project_information_monitoring_versions SET backfill_plan_id=$3 WHERE id=$1 AND space_id=$2`, [version.id, identity.spaceId, plan.id]);
      } else {
        const planner = new SourceBackfillPlanningService(tx, this.config);
        const planned = await planner.create(identity, body.config.source_channel_id, {
          idempotency_key: `monitoring:${version.id}`,
          project_source_binding_id: source.binding_id,
          strategy: {
            window_unit: source.connector_key === 'arxiv_api' ? 'date_window' : 'page_cursor',
            history_mode: source.connector_key === 'arxiv_api' ? 'bounded_range' : 'current_snapshot',
            from: body.config.from,
            to: body.config.to,
            max_items: body.config.total_candidates,
            window_size: 365
          },
          quota_policy: {
            window: 'minute',
            limit_count: 10
          }
        }, { sourceAuthorized: true });
        plan = {
          id: String(planned.id)
        };
        await tx.query(`UPDATE project_information_monitoring_versions SET backfill_plan_id=$3 WHERE id=$1 AND space_id=$2`, [version.id, identity.spaceId, plan.id]);
        await tx.query(`UPDATE source_backfill_plans SET strategy_json=strategy_json||jsonb_build_object('information_monitoring_version_id',$3::text) WHERE id=$1 AND space_id=$2`, [plan.id, identity.spaceId, version.id]);
        // The version now owns the plan before start is proposed: its ordinary applier must defer execution.
        const proposedHistory = await planner.proposeStart(identity, body.config.source_channel_id, String(plan.id), {
          projectId, sourceAuthorized: true
        });
        history = {
          proposal: {
            id: String(proposedHistory.proposal.id)
          }
        };
        dependencies = [proposedHistory.proposal];
      }
      const timing = `New: ${describeMonitoringSchedule(body.config)}.${previousConfig ? ` Current, kept until this is accepted: ${describeMonitoringSchedule(previousConfig)}.` : ''}`.slice(0, 1000);
      const proposal = await insertProposalRow(tx, {
        spaceId: identity.spaceId,
        projectId,
        proposalType: 'project_information_monitoring_activation',
        rationale: 'Confirm the frozen scope and bounded manual execution; source approvals remain independent.',
        title: previousConfig && monitoringScheduleOnly(previousConfig, body.config) ? 'Change when Project monitoring collects' : 'Confirm bounded Project information monitoring',
        // What the owner approves, in plain words: the new timing and the one that keeps running until then.
        summary: timing,
        payload: {
          proposal_type: 'project_information_monitoring_activation',
          monitoring_id: monitoring.id,
          proposed_content: timing,
          action_id: 'project.monitoring.propose',
          version_id: version.id,
          config_hash: version.config_hash,
          expected_active_version_id: body.expected_active_version_id,
          request_hash: requestHash,
          history_proposal_id: history.proposal.id,
          // The Source owner's approval of this person's request, when that is what lets them use the Source.
          ...(actor.approvedResourceRequestId ? { resource_request_id: actor.approvedResourceRequestId } : {})
        },
        createdByUserId: identity.userId,
        createdByAgentId: actor.agentId ?? null,
        createdByRunId: placement.runId,
        visibility: placement.visibility,
        ownerUserId: identity.userId,
        requiredApproverRole: 'owner',
        riskLevel: 'medium',
        actionIdempotencyKey: body.idempotency_key
      });
      if (placement.visibility === 'selected_users' && placement.runId) await inheritContentAccessGrants(tx, {
        spaceId: identity.spaceId,
        sourceResourceType: 'run',
        sourceResourceId: placement.runId,
        targetResourceType: 'proposal',
        targetResourceId: proposal.id,
        inheritedAt: new Date().toISOString()
      });
      await tx.query(`UPDATE project_information_monitoring_versions SET proposal_id=$3 WHERE id=$1 AND space_id=$2`, [version.id, identity.spaceId, proposal.id]);
      await supersedePrevious(proposal.id);
      return {
        monitoring_id: monitoring.id,
        version: versionOut({
          ...version,
          backfill_plan_id: String(plan.id),
          proposal_id: String(proposal.id)
        }),
        proposal,
        dependencies,
        in_conversation: placement.inConversation
      };
    });
  }
  /**
   * What already covers exactly this request in the monitoring it targets, checked on the authoritative propose path
   * (callers hold the Project row lock): the active version with the same executable identity (whole config and the Source's query
   * fingerprint) is reused with its schedule and results — a paused one stays paused; a pending activation with that
   * identity is returned instead of superseding it; and a collection topic that already schedules this Source is
   * refused before any reuse, as approval, resume and `start` refuse it (`assertMonitoringOwnsSource`), without
   * naming the topic. Similar wording, a nearby range or another
   * frequency is never coverage: those still go through their own proposal and approval.
   */
  private async existingExactCoverage(tx: Queryable, identity: SpaceUserIdentity, projectId: string, config: ProjectMonitoringConfig, monitoring: MonitoringRow) {
    // Reuse only what can really run: a Source a collection topic schedules is refused first, whatever matches.
    await assertMonitoringOwnsSource(tx, identity.spaceId, config.source_channel_id);
    const { hash } = await monitoringConfigIdentity(tx, identity.spaceId, config);
    if (!hash) return null;
    const activeId = monitoring.active_version_id;
    if (activeId) {
      const active = await getVersion(tx, identity.spaceId, projectId, activeId);
      if (active.config_hash === hash && active.proposal_id) return { reused: 'active' as const, monitoring_id: monitoring.id, paused: !!monitoring.paused, proposal: { id: active.proposal_id, status: 'accepted' }, version: versionOut(active), dependencies: [] };
    }
    const pending = (await tx.query<VersionRow>(`SELECT v.* FROM project_information_monitoring_versions v JOIN proposals pr ON pr.id=v.proposal_id AND pr.space_id=v.space_id
       WHERE v.space_id=$1 AND v.monitoring_id=$2 AND v.config_hash=$3 AND pr.status='pending' AND pr.proposal_type='project_information_monitoring_activation'
         AND (pr.payload_json->>'expected_active_version_id') IS NOT DISTINCT FROM $4::text
       ORDER BY v.version DESC LIMIT 1`, [identity.spaceId, monitoring.id, hash, activeId])).rows[0];
    if (pending) {
      const history = (await tx.query<{ id: string; status: string }>(`SELECT pr.id,pr.status FROM source_backfill_plans p JOIN proposals pr ON pr.id=p.proposal_id AND pr.space_id=p.space_id WHERE p.id=$1 AND p.space_id=$2`, [pending.backfill_plan_id, identity.spaceId])).rows[0];
      return { reused: 'pending' as const, monitoring_id: monitoring.id, proposal: { id: pending.proposal_id!, status: 'pending' }, version: versionOut(pending), dependencies: history?.status === 'pending' ? [{ id: history.id, status: history.status }] : [] };
    }
    return null;
  }
  /**
   * Details within the approved scope, or a new timing of an already scheduled monitoring, changed in place. A retime
   * makes this person the one its collections run as (ADR 0039 §1); on another member's Source beyond their offer it is
   * not applied but asked of that owner, frozen at this active version (`requested`), and their approval applies it
   * once (`approvedResourceRequestId`, the request rechecked).
   */
  async details(identity: SpaceUserIdentity, projectId: string, input: unknown, actor: { approvedResourceRequestId?: string | null; runId?: string | null; agentId?: string | null } = {}): Promise<ReturnType<typeof versionOut> | MonitoringOwnerRequest> {
    const body = parseBody(MonitoringDetailsSchema, input);
    return withQueryableTransaction(this.db, async tx => {
      await assertProjectWriter(tx, identity.spaceId, projectId, identity.userId);
      await lockActiveProjectForMutation(tx, identity.spaceId, projectId);
      // The version names its monitoring: only that one changes (ADR 0039 §3).
      const monitoring = await lockMonitoring(tx, identity.spaceId, projectId, await monitoringOfVersion(tx, identity.spaceId, projectId, body.expected_version_id));
      if (monitoring.active_version_id !== body.expected_version_id) throw new MonitoringControlError(409, 'Monitoring version changed');
      const row = await getVersion(tx, identity.spaceId, projectId, body.expected_version_id);
      const cfg = versionOut(row).config;
      for (const dimension of ['batch', 'daily'] as const) if (body[dimension]) for (const key of ['candidates', 'pages', 'source_requests', 'model_runs'] as const) if (body[dimension]![key] > cfg[dimension][key]) throw new MonitoringControlError(422, 'Details cannot increase execution limits');
      const {
        expected_version_id: _,
        schedule,
        ...changes
      } = body;
      // A new timing of an already scheduled monitoring is the Project's to set (ADR 0039 §1): any writer changes it
      // in place, within the approved Source, scope, relevance rule and limits, and becomes its responsible person
      // (the scheduled collections run as them). The rule keeps its own zone (`schedule.collection`); the Project's day
      // boundary (`timezone`) is not part of it. Turning automatic collection on, or a new digest time, is a new
      // confirmation for the Project owner instead.
      const retimed = schedule !== undefined && fingerprintOf(schedule) !== fingerprintOf(cfg.schedule ?? null);
      if (retimed) {
        if (!cfg.schedule || !row.rule_id) throw new MonitoringControlError(409, 'Automatic collection is not confirmed for this monitoring; the Project owner approves turning it on');
        if (schedule.digest_time !== cfg.schedule.digest_time || schedule.recent_window_candidates > cfg.schedule.recent_window_candidates) {
          throw new MonitoringControlError(422, 'A new digest time or a larger recent window needs the Project owner\'s approval');
        }
        if (schedule.collection) {
          try { normalizeScheduleSpec(schedule.collection); } catch (error) {
            if (error instanceof InvalidScheduleError) throw new MonitoringControlError(422, error.message);
            throw error;
          }
        }
      }
      const parsed = ProjectMonitoringConfigSchema.safeParse({ ...cfg, ...changes, ...(retimed ? { schedule } : {}) });
      if (!parsed.success) throw new MonitoringControlError(422, 'Invalid monitoring details');
      if (retimed) {
        await assertMonitoringOwnsSource(tx, identity.spaceId, parsed.data.source_channel_id);
        // Its collections run as this person from now on: they manage the Source or are within its owner's offer (or
        // the owner approved exactly this). Otherwise nothing changes and the owner is asked.
        const outside = await this.takeSourceResponsibility(tx, identity, projectId, monitoring.id, parsed.data.source_channel_id, actor.approvedResourceRequestId ?? null);
        if (outside) return ownerRequest(await requestSourceWork(tx, outside, { spaceId: identity.spaceId, requesterUserId: identity.userId, purpose: 'project_monitoring',
          operation: { kind: 'project_monitoring.details', monitoring_id: monitoring.id, expected_version_id: row.id, input: body as unknown as Record<string, unknown>, source_channel_id: parsed.data.source_channel_id },
          runId: actor.runId ?? null, agentId: actor.agentId ?? null, key: `monitoring-details:${monitoring.id}:${row.id}:${fingerprintOf(body)}`.slice(0, 255) }), outside, monitoring.id, row.id, 'retime');
      }
      const next = await appendVersion(tx, identity.spaceId, projectId, monitoring.id, identity.userId, parsed.data, row);
      await tx.query(`UPDATE project_information_monitorings SET active_version_id=$2,updated_at=now() WHERE id=$1`, [monitoring.id, next.id]);
      if (retimed) {
        // The next slot of the new rule from now; a paused monitoring stays paused.
        await configureMonitoringSchedule(tx, identity, projectId, monitoring.id, next.id, parsed.data, { paused: !!monitoring.paused });
        // A timing draft still waiting for the owner is outdated by this change (and could no longer apply): superseded.
        const drafts = (await tx.query<{ id: string; config_json: unknown }>(
          `SELECT pr.id,v.config_json FROM proposals pr JOIN project_information_monitoring_versions v ON v.proposal_id=pr.id AND v.space_id=pr.space_id
            WHERE pr.space_id=$1 AND pr.project_id=$2 AND pr.proposal_type='project_information_monitoring_activation' AND pr.status='pending'
              AND v.monitoring_id=$4 AND pr.payload_json->>'expected_active_version_id'=$3 ORDER BY pr.id`, [identity.spaceId, projectId, row.id, monitoring.id])).rows
          .filter(draft => monitoringScheduleOnly(cfg, ProjectMonitoringConfigSchema.parse(draft.config_json))).map(draft => draft.id);
        if (drafts.length) {
          const transitions = await lockProposalTransitions(tx, identity.spaceId, drafts);
          await tx.query(`UPDATE proposals SET status='superseded',updated_at=now() WHERE space_id=$1 AND id=ANY($2::varchar[]) AND status='pending'`, [identity.spaceId, drafts]);
          await transitions.finish();
        }
      }
      return versionOut(next);
    });
  }
  /**
   * Agent tool output is deliberately content-free: reader ACL is not model egress consent. Every monitoring of the
   * Project is listed by its id (ADR 0039 §3), so a request names the one it changes or asks for another.
   */
  async agentStatus(identity: SpaceUserIdentity, projectId: string) {
    await assertProjectReadable(this.db, identity.spaceId, projectId, identity.userId);
    const version = (v: ProjectMonitoringState['active']) => v ? {
      id: v.id,
      version: v.version,
      config_hash: v.config_hash
    } : null;
    const monitorings = [];
    for (const summary of (await monitoringSummaries(this.db, identity.spaceId, projectId)).slice(0, 20)) {
      const state = await this.state(identity, projectId, { monitoringId: summary.id });
      monitorings.push({
        monitoring_id: summary.id,
        status: summary.status,
        next_run_at: summary.next_run_at,
        active: version(state.active),
        draft: version(state.draft),
        paused: state.paused,
        can_reconcile: state.can_reconcile,
        dependencies: state.dependencies,
        latest_run: state.latest_run,
      });
    }
    return {
      monitorings,
      can_write: await canWriteProject(this.db, identity.spaceId, projectId, identity.userId),
      targeting: 'To change one monitoring pass its monitoring_id (and its active version as expected_active_version_id) to project.monitoring.propose; pass create_new for another one, also an identical one. With several and neither, nothing is drafted and the candidates are returned.',
      existing_coverage: await this.existingCoverage(identity, projectId),
    };
  }
  /**
   * What already collects for this Project, so a conversation reuses it before proposing another schedule: the
   * Project's own topics (title, state, next check) and members' supplies (who, rule, live state, count). Content-free:
   * no items, reasons, Sources or the supplier's topic. A Project may still add its own follow when the person asks.
   */
  private async existingCoverage(identity: SpaceUserIdentity, projectId: string) {
    const topics = (await this.db.query<{ goal_id: string; title: string; status: string; next_check_at: string | null }>(
      `SELECT g.id AS goal_id,left(${goalPresentationTitleSql('g')},200) AS title,g.status,
              CASE WHEN g.status='running' AND t.status='active' THEN t.next_run_at::text END AS next_check_at
         FROM source_goals g LEFT JOIN scheduler_tasks t ON t.task_type='source_goal_tick' AND t.task_key=g.id
        WHERE g.space_id=$1 AND g.project_id=$2 AND ${goalVisibleSql('g', '$3')}
        ORDER BY g.created_at,g.id LIMIT ${COVERAGE_TOPIC_LIMIT + 1}`, [identity.spaceId, projectId, identity.userId])).rows;
    const supplies = (await projectSupply(this.db, identity.spaceId, projectId, identity.userId)).supplies
      .map(supply => ({ supplied_by: supply.supplied_by, selection: supply.selection, state: supply.state, supplied_count: supply.supplied_count }));
    // The oldest topics are listed; more than the limit says so instead of reading as the whole coverage.
    return { project_topics: topics.slice(0, COVERAGE_TOPIC_LIMIT), project_topics_truncated: topics.length > COVERAGE_TOPIC_LIMIT, member_supplies: supplies,
      checked_on_propose: 'project.monitoring.propose itself reuses an identical active or pending configuration of the monitoring it changes (never for create_new) and refuses a Source a collection topic already schedules' };
  }
  /**
   * One monitoring's state for Project readers, with the list of all of the Project's monitorings. `monitoringId`
   * selects it (default: the oldest live one); a run id selects that run's monitoring.
   */
  async state(identity: SpaceUserIdentity, projectId: string, options: { monitoringId?: string; operationId?: string; offset?: number } = {}): Promise<ProjectMonitoringState> {
    const { operationId, offset = 0 } = options;
    await assertProjectReadable(this.db, identity.spaceId, projectId, identity.userId);
    const monitorings = await monitoringSummaries(this.db, identity.spaceId, projectId);
    let monitoringId = options.monitoringId ?? null;
    if (!monitoringId && operationId) monitoringId = (await this.db.query<{ monitoring_id: string | null }>(`SELECT progress_json->>'monitoring_id' AS monitoring_id FROM project_operations WHERE id=$1 AND space_id=$2 AND project_id=$3 AND progress_json->>'purpose'='information_monitoring'`, [operationId, identity.spaceId, projectId])).rows[0]?.monitoring_id ?? null;
    if (!monitoringId && operationId) throw new HttpError(404, "Monitoring run not found");
    const monitoring = monitoringId ? await readMonitoring(this.db, identity.spaceId, projectId, monitoringId) : (monitorings[0] ? await readMonitoring(this.db, identity.spaceId, projectId, monitorings[0].id) : null);
    const rows = monitoring ? await this.db.query<VersionRow>(`SELECT * FROM project_information_monitoring_versions WHERE space_id=$1 AND monitoring_id=$2 ORDER BY version DESC LIMIT 1`, [identity.spaceId, monitoring.id]) : { rows: [] as VersionRow[] };
    let draft: VersionRow | null = rows.rows[0] ?? null;
    if (draft?.proposal_id && (await contentDecisionFromDb(this.db, identity, 'proposal', draft.proposal_id, {
      includeOversight: false
    })) === 'deny') draft = null;
    const active = monitoring?.active_version_id ? await getVersion(this.db, identity.spaceId, projectId, monitoring.active_version_id) : null;
    const depRows = await this.db.query<{
      id: string;
      type: string;
      status: string;
    }>(`SELECT p.id,p.proposal_type AS type,p.status FROM proposals p WHERE p.space_id=$1 AND p.project_id=$4 AND (p.id=$2::varchar OR p.payload_json->>'source_backfill_plan_id'=$3::varchar OR (p.status='pending' AND p.proposal_type IN ('source_channel_activation','project_source_bind') AND (p.action_idempotency_key LIKE 'monitoring:%' OR EXISTS(SELECT 1 FROM proposals activation WHERE activation.id=p.payload_json->>'depends_on_proposal_id' AND activation.space_id=p.space_id AND activation.project_id=p.project_id AND activation.proposal_type='source_channel_activation' AND activation.action_idempotency_key LIKE 'monitoring:%')))) ORDER BY p.created_at LIMIT 50`, [identity.spaceId, draft?.proposal_id ?? null, draft?.backfill_plan_id ?? null, projectId]);
    const dependencies = [];
    for (const dep of depRows.rows) if ((await contentDecisionFromDb(this.db, identity, 'proposal', dep.id, {
      includeOversight: false
    })) !== 'deny') dependencies.push(dep);
    const ops = await this.db.query<{
      id: string;
      status: string;
      progress_json: Record<string, unknown>;
    }>(`SELECT id,status,progress_json FROM project_operations WHERE space_id=$1 AND project_id=$2 AND progress_json->>'purpose'='information_monitoring' AND progress_json->>'monitoring_id'=$4 AND ($3::varchar IS NULL OR id=$3) ORDER BY created_at DESC LIMIT 1`, [identity.spaceId, projectId, operationId ?? null, monitoring?.id ?? '']);
    const ownChannels = await new SourceChannelService(this.db, this.config).list(identity, {
      status: 'active'
    });
    const bindings = await this.db.query<{
      source_channel_id: string;
    }>(`SELECT source_channel_id FROM project_source_bindings WHERE project_id=$1 AND space_id=$2 AND status='active'`, [projectId, identity.spaceId]);
    const bound = new Set(bindings.rows.map(r => r.source_channel_id));
    const available_sources = ownChannels.filter(c => bound.has(c.id) && c.fetch_frequency === 'manual' && ['arxiv_api','rss','atom','web_page'].includes(c.connector_key ?? '')).map(c => ({
      id: c.id,
      name: c.name,
      query: c.query,
      connector_key: c.connector_key,
      history_supported: c.connector_key === 'arxiv_api'
    }));
    const latest = ops.rows[0];
    if (operationId && !latest) throw new HttpError(404, "Monitoring run not found");
    const candidateVersion = latest ? await getVersion(this.db, identity.spaceId, projectId, String(latest.progress_json.version_id)) : active;
    // Never expose unfiltered candidate ids or source failures through a shared operation projection.
    const progress = latest ? {
      phase: latest.progress_json.phase,
      coverage: latest.progress_json.coverage,
      page_observation: latest.progress_json.page_observation,
      coverage_scope: latest.progress_json.coverage_scope,
      run_kind: latest.progress_json.run_kind,
      reason: latest.progress_json.reason,
      used: latest.progress_json.used,
      as_of: latest.progress_json.as_of
    } : {};
    const candidates = candidateVersion ? await monitoringCandidates(this.db, identity, projectId, candidateVersion, latest?.progress_json, {
      offset
    }) : [];
    const schedule = monitoring ? await new PgSchedulerTaskStore(this.db).get(MONITORING_TASK, monitoring.id) : null;
    const activeConfig = active ? versionOut(active).config : null;
    // A readable draft whose owner approval is still pending: shown beside the rule that keeps running until then.
    const pendingDraft = draft && draft.id !== active?.id && draft.proposal_id && dependencies.some(dep => dep.id === draft!.proposal_id && dep.status === 'pending') ? versionOut(draft) : null;
    return {
      monitoring_id: monitoring?.id ?? null,
      monitorings,
      schedule: {
        confirmed: !!activeConfig?.schedule,
        next_run_at: schedule?.next_run_at ? new Date(String(schedule.next_run_at)).toISOString() : null,
        blocked_reason: typeof schedule?.metadata_json.blocked_reason === 'string' ? schedule.metadata_json.blocked_reason : null,
        rule: activeConfig ? monitoringRule(activeConfig) : null,
        digest_time: activeConfig?.schedule?.digest_time ?? null,
        proposed: pendingDraft && (!activeConfig || JSON.stringify(monitoringRule(pendingDraft.config)) !== JSON.stringify(monitoringRule(activeConfig)) || pendingDraft.config.schedule?.digest_time !== activeConfig.schedule?.digest_time)
          ? { proposal_id: pendingDraft.proposal_id!, rule: monitoringRule(pendingDraft.config), digest_time: pendingDraft.config.schedule?.digest_time ?? null }
          : null
      },
      can_reconcile: latest?.status === 'active' ? await stoppedMonitoringJob(this.db, identity.spaceId, latest.id) : false,
      candidates_next_offset: candidates.length === 200 ? offset + 200 : null,
      available_sources,
      active: active ? versionOut(active) : null,
      draft: draft ? versionOut(draft) : null,
      paused: monitoring ? !!monitoring.paused : true,
      can_write: await canWriteProject(this.db, identity.spaceId, projectId, identity.userId),
      dependencies,
      latest_run: latest ? {
        id: latest.id,
        status: latest.status,
        progress
      } : null,
      owner_request: monitoring ? await pendingOwnerRequest(this.db, identity, projectId, monitoring.id) : null,
      candidates
    };
  }
  /** Repairs stopped work of one monitoring, or of every monitoring of the Project when none is named. */
  async reconcile(identity: SpaceUserIdentity, projectId: string, monitoringId: string | null = null) {
    await withQueryableTransaction(this.db, async tx => {
      await assertProjectWriter(tx, identity.spaceId, projectId, identity.userId);
      await lockActiveProjectForMutation(tx, identity.spaceId, projectId);
      if (monitoringId) await lockMonitoring(tx, identity.spaceId, projectId, monitoringId);
      await reconcileStoppedMonitoring(tx, identity.spaceId, projectId, monitoringId);
    });
    // Stopped work stays reconciled even when an active coordinator remains;
    // the caller reports that remaining work instead of rolling the repair back.
    const states = monitoringId ? [await this.state(identity, projectId, { monitoringId })]
      : await Promise.all((await liveMonitorings(this.db, identity.spaceId, projectId)).map(row => this.state(identity, projectId, { monitoringId: row.id })));
    return { state: states[0] ?? await this.state(identity, projectId), coordinatorActive: states.some(state => state.latest_run?.status === 'active' && state.can_reconcile === true) };
  }
  /** Pauses or resumes the monitoring whose active version is `expected`; the Project's other monitorings are untouched. */
  /**
   * Pauses or resumes one monitoring. Whoever turns it back on runs it from then on (ADR 0039 §1): beyond the offer of
   * its Source's owner it stays paused and the owner is asked (`requested`, frozen at this version); their approval
   * resumes it once, as this person, while it is still paused at that version (`requirePaused`).
   */
  async setPaused(identity: SpaceUserIdentity, projectId: string, expected: string, paused: boolean,
    actor: { approvedResourceRequestId?: string | null; requirePaused?: boolean; runId?: string | null; agentId?: string | null } = {}): Promise<{ monitoring_id: string; paused: boolean } | MonitoringOwnerRequest> {
    return withQueryableTransaction(this.db, async tx => {
      await assertProjectWriter(tx, identity.spaceId, projectId, identity.userId);
      await lockActiveProjectForMutation(tx, identity.spaceId, projectId);
      const monitoring = await lockMonitoring(tx, identity.spaceId, projectId, await monitoringOfVersion(tx, identity.spaceId, projectId, expected));
      if (actor.requirePaused && (!monitoring.paused || monitoring.active_version_id !== expected)) throw new MonitoringControlError(409, 'This monitoring changed since the resume was asked for (it is no longer paused at that version); nothing was applied.');
      // Whoever turns it back on runs it from then on (ADR 0039 §1), so they manage its Source or are within its
      // owner's offer (or the owner approved exactly this); a pause hands nothing over and needs neither.
      if (!paused && monitoring.active_version_id) {
        const channelId = (await getVersion(tx, identity.spaceId, projectId, monitoring.active_version_id)).source_channel_id;
        const outside = await this.takeSourceResponsibility(tx, identity, projectId, monitoring.id, channelId, actor.approvedResourceRequestId ?? null);
        if (outside) {
          if (monitoring.active_version_id !== expected) throw new MonitoringControlError(409, 'Monitoring version changed');
          return ownerRequest(await requestSourceWork(tx, outside, { spaceId: identity.spaceId, requesterUserId: identity.userId, purpose: 'project_monitoring',
            operation: { kind: 'project_monitoring.resume', monitoring_id: monitoring.id, expected_version_id: expected, source_channel_id: channelId },
            runId: actor.runId ?? null, agentId: actor.agentId ?? null, key: `monitoring-resume:${monitoring.id}:${expected}`.slice(0, 255) }), outside, monitoring.id, expected, 'resume');
        }
      }
      await setMonitoringPausedLocked(tx, identity.spaceId, projectId, { monitoringId: monitoring.id, paused, expectedVersionId: expected, ...(paused ? {} : { resumedBy: identity.userId }) });
      return {
        monitoring_id: monitoring.id,
        paused
      };
    });
  }
  async start(identity: SpaceUserIdentity, projectId: string, input: unknown, scheduledAt?: string) {
    const body = parseBody(MonitoringRunRequestSchema, input);
    return withQueryableTransaction(this.db, async tx => {
      await assertProjectWriter(tx, identity.spaceId, projectId, identity.userId);
      await lockActiveProjectForMutation(tx, identity.spaceId, projectId);
      // The version names the monitoring that runs; each monitoring collects one run at a time, independently.
      const monitoring = await lockMonitoring(tx, identity.spaceId, projectId, await monitoringOfVersion(tx, identity.spaceId, projectId, body.version_id));
      await advisoryLock(tx, identity.spaceId, 'monitoring-run', `${monitoring.id}:${body.idempotency_key}`);
      const monitored = monitoring.active_version_id ? (await tx.query<{ channel_id: string }>(`SELECT config_json->>'source_channel_id' AS channel_id FROM project_information_monitoring_versions WHERE id=$1 AND space_id=$2`, [monitoring.active_version_id, identity.spaceId])).rows[0] : undefined;
      if (monitored?.channel_id) await assertMonitoringOwnsSource(tx, identity.spaceId, monitored.channel_id);
      // Keys are the monitoring's own: two monitorings collecting at the same slot are two collections.
      const key = `information_monitoring:${monitoring.id}:${body.idempotency_key}`;
      await reconcileStoppedMonitoring(tx, identity.spaceId, projectId, monitoring.id);
      const reused = await findIdempotentOperation(tx, identity.spaceId, projectId, 'custom', key);
      if (reused) {
        if (reused.fingerprint !== fingerprintOf(body)) throw new MonitoringControlError(409, 'Idempotency key has different parameters');
        if (scheduledAt) {
          const recoverable = await tx.query<{
            progress_json: Record<string, unknown>;
          }>(`SELECT o.progress_json FROM project_operations o JOIN project_information_monitorings m ON m.id=o.progress_json->>'monitoring_id' AND m.space_id=o.space_id WHERE o.id=$1 AND o.space_id=$2 AND o.status='completed' AND o.progress_json->>'recovery_required'='true' AND m.paused=0 AND m.active_version_id=$3 AND (o.progress_json->>'dispatch_until')::timestamptz>now() AND NOT EXISTS(SELECT 1 FROM project_operations other WHERE other.space_id=o.space_id AND other.project_id=o.project_id AND other.status='active' AND other.progress_json->>'purpose'='information_monitoring' AND other.progress_json->>'monitoring_id'=m.id)`, [reused.id, identity.spaceId, body.version_id]);
          if (recoverable.rows.length) {
            const version = await getVersion(tx, identity.spaceId, projectId, body.version_id);
            await requireMonitoringSource(tx, identity, projectId, version.source_channel_id, version.query_fingerprint, { kind: 'run', monitoringId: monitoring.id });
            await tx.query(`UPDATE project_operations SET status='active',progress_json=progress_json||'{"recovery_required":false,"phase":"queued","reason":null}'::jsonb,updated_at=now() WHERE id=$1 AND space_id=$2`, [reused.id, identity.spaceId]);
            await new PgJobQueueRepository(tx).enqueue({
              job_type: 'project_information_monitoring',
              space_id: identity.spaceId,
              user_id: identity.userId,
              payload: {
                operation_id: reused.id
              },
              max_attempts: 1
            });
          }
        }
        return {
          id: reused.id
        };
      }
      if (monitoring.active_version_id !== body.version_id || monitoring.paused) throw new MonitoringControlError(409, 'Monitoring not confirmed or paused');
      const version = await getVersion(tx, identity.spaceId, projectId, body.version_id);
      if (version.config_hash !== body.config_hash) throw new MonitoringControlError(409, 'Monitoring hash changed');
      const source = await requireMonitoringSource(tx, identity, projectId, version.source_channel_id, version.query_fingerprint, { kind: 'run', monitoringId: monitoring.id });
      const plan = await tx.query(`SELECT 1 FROM source_backfill_plans p JOIN proposals pr ON pr.id=p.proposal_id AND pr.space_id=p.space_id WHERE p.id=$1 AND p.space_id=$2 AND pr.status='accepted' AND p.status IN ('approved','running','paused','completed','failed')`, [version.backfill_plan_id, identity.spaceId]);
      if (!plan.rows[0]) throw new MonitoringControlError(409, 'Backfill approval required');
      await reconcileStoppedMonitoring(tx, identity.spaceId, projectId, monitoring.id);
      const inflight = await tx.query(`SELECT id FROM project_operations WHERE space_id=$1 AND project_id=$2 AND status='active' AND progress_json->>'purpose'='information_monitoring' AND progress_json->>'monitoring_id'=$3`, [identity.spaceId, projectId, monitoring.id]);
      if (inflight.rows[0]) throw new MonitoringControlError(409, 'Monitoring run already active');
      // A daily window's collection is the local day's one 'daily' operation (unique per day); a rule's slot is a
      // 'slot' operation identified by its instant, so several collections can run on one local day.
      const runKind = scheduledAt ? (versionOut(version).config.schedule?.collection ? 'slot' : 'daily') : body.kind;
      if (scheduledAt && !versionOut(version).config.schedule) throw new MonitoringControlError(409, 'Monitoring schedule is not confirmed');
      const acquisitionCutoff = scheduledAt ?? new Date().toISOString();
      if (!scheduledAt) await new SourceBackfillExecutionService(tx).retryMonitoringRanges(identity.spaceId, version.source_channel_id, version.backfill_plan_id!);
      if (runKind !== 'initial' || source.connector_key !== 'arxiv_api' && (await tx.query(`SELECT 1 FROM source_backfill_plans WHERE id=$1 AND space_id=$2 AND status='completed'`,[version.backfill_plan_id, identity.spaceId])).rows.length) await prepareMonitoringRecent(tx, this.config, identity, projectId, version.id, versionOut(version).config, acquisitionCutoff, !!scheduledAt);
      const id = randomUUID();
      const progress = {
        run_kind: runKind,
        local_date: scheduledAt ? localMonitoringDate(versionOut(version).config.timezone, new Date(scheduledAt)) : null,
        slot: scheduledAt ?? null,
        acquisition_cutoff: runKind === 'initial' ? null : acquisitionCutoff,
        dispatch_until: scheduledAt ? monitoringDispatchUntil(versionOut(version).config, new Date(scheduledAt))?.toISOString() ?? null : null,
        projection_mode: 'managed',
        purpose: 'information_monitoring',
        monitoring_id: monitoring.id,
        phase: 'queued',
        version_id: version.id,
        config: versionOut(version).config,
        plan_id: version.backfill_plan_id,
        rule_id: version.rule_id,
        used: {},
        idempotency: {
          key,
          fingerprint: fingerprintOf(body)
        }
      };
      await tx.query(`INSERT INTO project_operations(id,space_id,project_id,kind,title,status,created_by_user_id,progress_json,created_at,updated_at) VALUES($1,$2,$3,'custom','Bounded initial recommendations','active',$4,$5::jsonb,now(),now())`, [id, identity.spaceId, projectId, identity.userId, JSON.stringify(progress)]);
      await new PgJobQueueRepository(tx).enqueue({
        job_type: 'project_information_monitoring',
        space_id: identity.spaceId,
        user_id: identity.userId,
        payload: {
          operation_id: id
        },
        max_attempts: 1
      });
      return {
        id
      };
    });
  }
  /**
   * `identity` becomes the person the monitoring's collections run as: a manager of its Source, within its owner's offer,
   * or on the owner's approval of exactly this (`approvedRequestId`). Returns the authority beyond the offer instead
   * (nothing taken over) when none of these holds; the caller asks the owner.
   */
  private async takeSourceResponsibility(tx: Queryable, identity: SpaceUserIdentity, projectId: string, monitoringId: string, channelId: string, approvedRequestId: string | null) {
    const authority = await sourceWorkAuthority(tx, identity, { channelId, projectId, purpose: 'project_monitoring', subjectId: monitoringId, outputs: PROJECT_MONITORING_OUTPUTS, approvedRequestId });
    if (authority.basis === 'outside') return authority;
    await ensureSourceWorkUse(tx, authority, { spaceId: identity.spaceId, purpose: 'project_monitoring', subjectId: monitoringId, responsibleUserId: identity.userId, outputs: PROJECT_MONITORING_OUTPUTS });
    return null;
  }
  async feedback(identity: SpaceUserIdentity, projectId: string, itemId: string, feedback: 'read' | 'relevant' | 'not_relevant') {
    return monitoringFeedback(this.db, identity, projectId, itemId, feedback);
  }
}
/** The reader's own request about this monitoring still waiting for the Source's owner (only they and that owner see it). */
async function pendingOwnerRequest(db: Queryable, identity: SpaceUserIdentity, projectId: string, monitoringId: string): Promise<ProjectMonitoringState['owner_request']> {
  const row = (await db.query<{ id: string; kind: string }>(`SELECT id,payload_json->'operation'->>'kind' AS kind FROM proposals
     WHERE space_id=$1 AND proposal_type='project_resource_request' AND status='pending' AND (expires_at IS NULL OR expires_at>now())
       AND payload_json->>'project_id'=$2 AND payload_json->>'requested_by_user_id'=$3
       AND (payload_json->'operation'->>'monitoring_id'=$4 OR payload_json->'operation'->'input'->>'monitoring_id'=$4)
     ORDER BY created_at DESC,id LIMIT 1`, [identity.spaceId, projectId, identity.userId, monitoringId])).rows[0];
  if (!row) return null;
  return { request_id: row.id, action: row.kind === 'project_monitoring.details' ? 'retime' : row.kind === 'project_monitoring.resume' ? 'resume' : 'configure' };
}
/** A change beyond the Source owner's offer, asked of them instead of applied (see `details` / `setPaused`). */
export interface MonitoringOwnerRequest {
  state: 'requested'; request_id: string; exceeded: string[]; monitoring_id: string; version_id: string; action: 'retime' | 'resume'; explanation: string;
}
function ownerRequest(requestId: string, outside: { exceeded: string[] }, monitoringId: string, versionId: string, action: 'retime' | 'resume'): MonitoringOwnerRequest {
  return { state: 'requested', request_id: requestId, exceeded: outside.exceeded, monitoring_id: monitoringId, version_id: versionId, action,
    explanation: `Nothing was changed: this monitoring's Source is another member's and their offer to this Project does not cover you ${action === 'retime' ? 'changing when it collects' : 'turning it back on'} (it would then run as you). The request went to them; once they approve it, exactly this is applied to the monitoring as it is now, as you. Declined, unanswered within 7 days, or the monitoring changed meanwhile, nothing happens.` };
}
/**
 * How the person's use of the Source is authorized: `checked` — the caller already did (`sourceWorkAuthority`);
 * `run` — a run of this monitoring as them (`admitSourceWorkRun`: a manager of the Source, or its use under the owner's
 * offer still admitted and covering them); `manage` — they manage the Source.
 */
export type MonitoringSourceAccess = { kind: 'checked' } | { kind: 'run'; monitoringId: string } | { kind: 'manage' };
export async function requireMonitoringSource(db: Queryable, identity: SpaceUserIdentity, projectId: string, channelId: string, expectedFingerprint: string | undefined, access: MonitoringSourceAccess) {
  const r = await db.query<{
    source_connection_id: string;
    binding_id: string;
    query_fingerprint: string;
    connector_key: string;
    retention_policy: string | null;
  }>(`SELECT ch.source_connection_id,b.id AS binding_id,COALESCE(ss.query_fingerprint,ch.query_fingerprint) AS query_fingerprint,connector.connector_key,sc.policy_json->>'retention_policy' AS retention_policy FROM source_channels ch JOIN source_connections sc ON sc.id=ch.source_connection_id AND sc.space_id=ch.space_id LEFT JOIN source_search_specs ss ON ss.source_channel_id=ch.id AND ss.space_id=ch.space_id JOIN source_provider_connectors mapping ON mapping.id=sc.provider_connector_id JOIN source_connectors connector ON connector.id=mapping.connector_id JOIN project_source_bindings b ON b.source_channel_id=ch.id AND b.space_id=ch.space_id AND b.project_id=$3 AND b.status='active' WHERE ch.id=$1 AND ch.space_id=$2 AND sc.project_id=$3 AND ch.status='active' AND sc.status='active' AND sc.capture_policy='reference_only' AND ch.fetch_frequency='manual' AND connector.connector_key IN ('arxiv_api','rss','atom','web_page') AND ss.research_query_attempt_id IS NULL AND b.standing_comparison_enabled=false AND NOT EXISTS(SELECT 1 FROM project_research_workflows workflow WHERE workflow.space_id=ch.space_id AND workflow.status='active' AND ((workflow.state_json->'channel_ids') ? ch.id OR (workflow.state_json->'source_channel_ids') ? ch.id)) AND NOT EXISTS(SELECT 1 FROM source_post_processing_rules rule WHERE rule.source_channel_id=ch.id AND rule.space_id=ch.space_id AND rule.status='active' AND NOT EXISTS(SELECT 1 FROM project_information_monitoring_versions mv WHERE mv.space_id=rule.space_id AND mv.rule_id=rule.id))`, [channelId, identity.spaceId, projectId]);
  if (!r.rows[0]) throw new MonitoringControlError(409, 'A bound, active, manual supported source without automatic processing is required');
  if (r.rows[0].connector_key === 'web_page' && !['full_text','full_snapshot'].includes(r.rows[0].retention_policy ?? '')) throw new MonitoringControlError(409,'Fixed page versions require owner-approved full-text retention');
  if (expectedFingerprint && r.rows[0].query_fingerprint !== expectedFingerprint) throw new MonitoringControlError(409, "Confirmed source query changed");
  if (access.kind === 'manage') await assertSourceConnectionManageable(db, identity, r.rows[0].source_connection_id);
  else if (access.kind === 'run') await admitSourceWorkRun(db, identity, { channelId, projectId, purpose: 'project_monitoring', subjectId: access.monitoringId, outputs: PROJECT_MONITORING_OUTPUTS });
  return r.rows[0];
}
