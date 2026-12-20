import { configureMonitoringDigest } from '../../informationDigest/monitoringSchedule.js';
import { configureMonitoringSchedule } from '../../sources/monitoring/schedule.js';
import { monitoringDetailsOnly, monitoringScheduleOnly } from './details.js';
import type { ProposalApplierRegistry } from '../../proposals/applierRegistry.js';
import { HttpError, type Queryable, type SpaceUserIdentity } from '../../routeUtils/common.js';
import { SourceGrantRequired, ensureSourceWorkUse, sourceWorkAuthority } from '../../projectResources/sourceWork.js';
import { lockActivePerson } from '../../access/activePerson.js';
import { PROJECT_MONITORING_OUTPUTS } from '@rainver/protocol';
import { assertProjectWriter, canWriteProject, lockActiveProjectForMutation } from '../access.js';
import { getVersion, versionOut, monitoringRelevanceInstruction } from './repository.js';
import { requireMonitoringSource } from './service.js';
import { assertMonitoringOwnsSource } from './sourceOwnership.js';
import { assertProjectMonitoringClock, lockMonitoring } from './monitorings.js';
import { MonitoringControlError } from './operationErrors.js';
import { SourcePostProcessingService } from '../../sources/postProcessing/service.js';
/**
 * Who an approved monitoring's collections run as (ADR 0039 §1–2): always its proposer, rechecked now under the
 * Project's, the monitoring's and the offer's locks — still an active writer of the Project, and the Source theirs to
 * manage, or within its owner's live offer for Project monitoring (its purpose, members, outputs, collection, expiry and
 * task cap, where this monitoring takes one place), or on the owner's approval of their request for it (rechecked:
 * this person, this Source at its generation, and the offer it was an exception to still live). Nobody's access stands
 * in for theirs: the approver approves scope and budget and lends neither their own access nor the Source owner's, so
 * when the proposer's no longer holds the card stays pending and nothing is installed (409).
 */
async function monitoringRunner(db: Queryable, approver: SpaceUserIdentity, projectId: string, proposerUserId: string, monitoringId: string, channelId: string, approvedRequestId: string | null): Promise<SpaceUserIdentity> {
  const proposer = { spaceId: approver.spaceId, userId: proposerUserId };
  const unavailable = () => new HttpError(409, 'The person who proposed this monitoring no longer edits this Project, so it was not set up. Ask a current writer to propose it again.', { code: 'monitoring_proposer_unavailable' });
  try { await lockActivePerson(db, proposer.spaceId, proposerUserId); } catch { throw unavailable(); }
  if (!await canWriteProject(db, proposer.spaceId, projectId, proposerUserId)) throw unavailable();
  const refused = (exceeded: readonly string[]) => new HttpError(409, `This monitoring's proposer no longer has this Source to collect from (${exceeded.join(', ')}): it is another member's and their offer to the Project no longer covers it. Nothing was set up; the proposer can ask its owner again.`, { code: 'source_grant_required', exceeded });
  let authority;
  try {
    authority = await sourceWorkAuthority(db, proposer, { channelId, projectId, purpose: 'project_monitoring', subjectId: monitoringId, outputs: PROJECT_MONITORING_OUTPUTS, approvedRequestId });
  } catch (error) {
    if (error instanceof HttpError && [403, 404].includes(error.statusCode)) throw refused(['source_access']);
    throw error;
  }
  if (authority.basis === 'outside') throw refused(authority.exceeded);
  try {
    await ensureSourceWorkUse(db, authority, { spaceId: proposer.spaceId, purpose: 'project_monitoring', subjectId: monitoringId, responsibleUserId: proposerUserId, outputs: PROJECT_MONITORING_OUTPUTS });
  } catch (error) {
    if (error instanceof SourceGrantRequired) throw refused(error.exceeded);
    throw error;
  }
  return proposer;
}
export function registerMonitoringApplier(registry: ProposalApplierRegistry) {
  registry.register('project_information_monitoring_details', async ({
    db,
    proposal,
    userId
  }) => {
    if (!proposal.project_id) throw new HttpError(422, 'Project required');
    const projectId = proposal.project_id;
    const identity = {
      spaceId: proposal.space_id,
      userId
    };
    await assertProjectWriter(db, identity.spaceId, projectId, userId);
    await lockActiveProjectForMutation(db, identity.spaceId, projectId);
    const payload = proposal.payload_json ?? {};
    const next = await getVersion(db, identity.spaceId, projectId, String(payload.version_id));
    if (!next.monitoring_id) throw new HttpError(409, 'Monitoring version changed');
    // Only the monitoring this version belongs to changes (ADR 0039 §3).
    const monitoring = await lockMonitoring(db, identity.spaceId, projectId, next.monitoring_id);
    if (!monitoring.active_version_id || monitoring.active_version_id !== payload.expected_active_version_id || next.proposal_id !== proposal.id || next.config_hash !== payload.config_hash) throw new HttpError(409, 'Monitoring version changed');
    const previous = await getVersion(db, identity.spaceId, projectId, monitoring.active_version_id);
    if (!monitoringDetailsOnly(versionOut(previous).config, versionOut(next).config) || next.backfill_plan_id !== previous.backfill_plan_id || next.rule_id !== previous.rule_id || next.query_fingerprint !== previous.query_fingerprint) throw new HttpError(422, 'Details cannot change execution scope');
    await db.query(`UPDATE project_information_monitorings SET active_version_id=$2,updated_at=now() WHERE id=$1`, [monitoring.id, next.id]);
    return {
      result_type: 'project_operation',
      result: {
        monitoring_id: monitoring.id,
        version_id: next.id
      }
    };
  });
  registry.register('project_information_monitoring_activation', async ({
    db,
    config,
    proposal,
    userId
  }) => {
    const projectId = proposal.project_id;
    if (!projectId) throw new HttpError(422, 'Project required');
    const identity = {
      spaceId: proposal.space_id,
      userId
    };
    await assertProjectWriter(db, identity.spaceId, projectId, userId);
    await lockActiveProjectForMutation(db, identity.spaceId, projectId);
    const payload = proposal.payload_json ?? {};
    const version = await getVersion(db, identity.spaceId, projectId, String(payload.version_id));
    if (version.proposal_id !== proposal.id || version.config_hash !== payload.config_hash || !version.monitoring_id) throw new HttpError(409, 'Monitoring proposal stale');
    // The monitoring this proposal configures, under its own lock after the Project's; the others are untouched.
    const monitoring = await lockMonitoring(db, identity.spaceId, projectId, version.monitoring_id);
    if (monitoring.active_version_id !== payload.expected_active_version_id) throw new HttpError(409, 'Monitoring version changed');
    // Another monitoring confirmed meanwhile in another zone or digest time would split the Project's day.
    try { await assertProjectMonitoringClock(db, identity.spaceId, projectId, monitoring.id, versionOut(version).config); }
    catch (error) { if (error instanceof MonitoringControlError) throw new HttpError(409, error.message); throw error; }
    // Under the Project lock and the Source Channel lock, the same check as propose: a topic that took the Source
    // after this was proposed owns its schedule, so approval refuses without installing anything (it stays pending).
    await assertMonitoringOwnsSource(db, identity.spaceId, version.source_channel_id);
    const previous = monitoring.active_version_id ? await getVersion(db, identity.spaceId, projectId, monitoring.active_version_id) : null;
    // Exactly what already runs: keep its schedule, rule, results and paused state instead of installing a copy.
    if (previous && previous.config_hash === version.config_hash) return {
      result_type: 'project_operation',
      result: { monitoring_id: monitoring.id, version_id: previous.id, paused: !!monitoring.paused, reused: true }
    };
    // Who its collections run as (ADR 0039 §1–2): its proposer, rechecked now; never the approver in their place.
    const runner = await monitoringRunner(db, identity, projectId, version.created_by_user_id, monitoring.id, version.source_channel_id,
      typeof payload.resource_request_id === 'string' ? payload.resource_request_id : null);
    const source = await requireMonitoringSource(db, runner, projectId, version.source_channel_id, version.query_fingerprint, { kind: 'checked' });
    const dependency = await db.query(`SELECT 1 FROM proposals pr JOIN source_backfill_plans plan ON plan.proposal_id=pr.id AND plan.space_id=pr.space_id WHERE pr.id=$1 AND pr.space_id=$2 AND pr.status='accepted' AND plan.id=$3`, [payload.history_proposal_id, identity.spaceId, version.backfill_plan_id]);
    if (!dependency.rows[0]) throw new HttpError(409, 'Backfill approval required before configuration activation');
    const cfg = versionOut(version).config;
    if (source.connector_key === 'arxiv_api' && Date.parse(cfg.to) > Date.now()) throw new HttpError(422, 'History end must not be in the future');
    // A timing-only change keeps the scheduled monitoring's paused state and its relevance rule, so its existing
    // candidates, decisions and recent windows stay part of it; anything else is a new confirmation as before.
    const timingOnly = !!previous?.rule_id && !!previous.config_json && previous.source_channel_id === version.source_channel_id && previous.query_fingerprint === version.query_fingerprint
      && previous.backfill_plan_id === version.backfill_plan_id && monitoringScheduleOnly(versionOut(previous).config, cfg);
    // Only a timing change keeps a paused schedule paused; a new scope confirmation activates as before.
    const keepPaused = timingOnly && !!monitoring.paused && !!versionOut(previous!).config.schedule;
    await configureMonitoringDigest(db, identity, projectId, cfg);
    await configureMonitoringSchedule(db, runner, projectId, monitoring.id, version.id, cfg, { paused: keepPaused });
    // Its relevance rule is part of the monitoring and runs under the monitoring's own admission.
    const rule = timingOnly ? { id: previous!.rule_id! } : await new SourcePostProcessingService(db, config).createRule(runner, version.source_channel_id, {
      name: `Bounded Project relevance v${version.version}`,
      agent_id: cfg.agent_id,
      project_id: projectId,
      trigger_type: 'manual',
      actions_json: {
        batch_digest: false,
        per_item_summary: false,
        extract_evidence: false,
        create_proposals: false,
        mark_items: true
      },
      input_config_json: {
        window: 'explicit',
        item_limit: 10,
        include_evidence: false,
        include_excerpts: true,
        content_source: 'excerpt_only',
        timezone: cfg.timezone,
        structured_output_schema_id: 'source_post_processing.result.v1',
        deep_analysis: {
          enabled: false
        },
        candidate_prefilter: {
          enabled: false
        },
        retrieval_context: {
          enabled: false
        },
        relevance_profile: {
          enabled: true,
          objective: cfg.objective,
          include_criteria: cfg.include,
          exclude_criteria: cfg.exclude
        },
        summary_goal: cfg.objective,
        output_instructions: monitoringRelevanceInstruction(cfg)
      }
    }, { sourceAuthorized: true });
    if ('state' in rule) throw new HttpError(409, 'Monitoring relevance rule was not created');
    await db.query(`UPDATE project_information_monitoring_versions SET rule_id=$3 WHERE id=$1 AND space_id=$2`, [version.id, identity.spaceId, rule.id]);
    await db.query(`UPDATE project_information_monitorings SET active_version_id=$2,paused=$3,updated_at=now() WHERE id=$1`, [monitoring.id, version.id, cfg.schedule && !keepPaused ? 0 : 1]);
    return {
      result_type: 'project_operation',
      result: {
        monitoring_id: monitoring.id,
        version_id: version.id,
        paused: !cfg.schedule || keepPaused
      }
    };
  });
}
