import {phdSearchPreset} from '../../searchPreset.js';
import {isDeepStrictEqual} from 'node:util';
import {randomUUID} from 'node:crypto';
import {PluginOperationRefusal, type PluginOperationContext} from '@rainver/protocol';
import {type Candidate, type Opportunity, type SavedCandidate, type SearchBatch, opportunityKey, preparationBlock, rankOpportunities, verificationStatus} from '../../discovery.js';
import {checkSearchEvidence} from './opportunityEvidence.js';
import {IN_PROGRESS_STATUSES} from '../../domain.js';
import type {inputs} from '../../operationManifest.js';

const scope = "space_id=current_setting('rainver.space_id') AND project_id=$1";
const linkedApplication = `SELECT id FROM applications WHERE ${scope} AND opportunity_id=$2 AND project_shared`;
const evidenceFields = ['status', 'eligibility', 'funding', 'deadline'] as const;

function evidenceCoverage(candidate: Candidate): number {
  const verification = candidate.verification;
  if (!verification) return 0;
  const count = evidenceFields.filter(field => verification[field]).length;
  return count || (verification.conflicts.length ? 0.5 : 0);
}

function mergeObservation(current: SavedCandidate, incoming: SavedCandidate): SavedCandidate {
  const next = incoming.verification;
  if (!next || (!next.conflicts.length && !evidenceFields.some(field => next[field]))) return current;
  const previous = current.verification;
  const conflicted = next.conflicts.length > 0 || incoming.unconfirmed_conflict;
  if (!previous) {
    return current.fit === 'ineligible' && (!next.eligibility || conflicted)
      ? {...incoming, fit: current.fit, fit_reason: current.fit_reason}
      : incoming;
  }

  const nextTime = Date.parse(next.checked_at);
  const previousTime = Date.parse(previous.checked_at);
  const coversPrevious = evidenceFields.every(field => !previous[field] || next[field]);
  const merged = nextTime > previousTime && coversPrevious && (next.eligibility || next.funding || next.deadline)
    ? {...incoming, fit: current.fit, fit_reason: current.fit_reason}
    : {...current};
  const verification = {...previous};
  const times: NonNullable<SavedCandidate['evidence_times']> = {};
  let changed = false;
  for (const field of evidenceFields) {
    const checkedAt = current.evidence_times?.[field] ?? previous.checked_at;
    const incomingAt = incoming.evidence_times?.[field] ?? next.checked_at;
    const age = Date.parse(incomingAt) - Date.parse(checkedAt);
    // An equal-time closure wins. Reopening requires a later explicit and
    // unconflicted open observation, regardless of other fields' ages.
    const incomingClosure = field === 'status' && next.status?.state === 'closed';
    const existingClosure = field === 'status' && previous.status?.state === 'closed';
    const stricterEligibility = field === 'eligibility' && incoming.fit === 'ineligible'
      && current.fit !== 'ineligible' && !conflicted;
    const winsTie = (incomingClosure && !existingClosure) || stricterEligibility;
    const disputed = conflicted &&
      (field === 'deadline' || (existingClosure && !incomingClosure));
    const accept = next[field] && (!previous[field] || age > 0 || (age === 0 && winsTie)) && !disputed;
    if (accept) {
      Object.assign(verification, {[field]: next[field]});
      times[field] = incomingAt;
      changed = changed || winsTie || age !== 0 || !isDeepStrictEqual(previous[field], next[field]);
      if (field === 'eligibility' && !conflicted) {
        merged.fit = incoming.fit;
        merged.fit_reason = incoming.fit_reason;
      }
    } else if (previous[field]) {
      times[field] = checkedAt;
    }
  }
  if (nextTime > previousTime) {
    if (next.conflicts.length > 0 || (!incoming.unconfirmed_conflict && coversPrevious)) {
      verification.conflicts = next.conflicts;
      changed = changed || !isDeepStrictEqual(previous.conflicts, next.conflicts);
    }
    if (incoming.unconfirmed_conflict || (!conflicted && coversPrevious)) {
      if (incoming.unconfirmed_conflict) merged.unconfirmed_conflict = true;
      else delete merged.unconfirmed_conflict;
      changed = changed || merged.unconfirmed_conflict !== current.unconfirmed_conflict;
    } else if (current.unconfirmed_conflict) {
      merged.unconfirmed_conflict = true;
    }
  }
  // Keep an earlier evidenced warning separately from the accepted deadline.
  if (verification.conflicts.length || merged.unconfirmed_conflict) {
    const candidates = [current.review_by,previous.deadline?.kind==='fixed' ? previous.deadline.at : undefined,
      next.deadline?.kind==='fixed' && nextTime>=previousTime ? next.deadline.at : undefined]
      .filter((value): value is string=>!!value).sort((a,b)=>Date.parse(a)-Date.parse(b));
    merged.review_by = candidates[0];
  } else delete merged.review_by;
  if (!changed && merged.review_by===current.review_by) return current;
  if (nextTime > previousTime) verification.checked_at = next.checked_at;
  for (const field of evidenceFields) {
    if (times[field] === verification.checked_at) delete times[field];
  }
  merged.verification = verification;
  if (Object.keys(times).length) merged.evidence_times = times;
  else delete merged.evidence_times;
  return merged;
}

const owner = "current_setting('rainver.user_id')";
type Row<T> = {id: string; evidence: T; created_at: Date; updated_at: Date};
const unpack = <T extends object>(row: Row<T>) => ({...row.evidence, id: row.id, created_at: row.created_at.toISOString(), updated_at: row.updated_at.toISOString()});

function record(ctx: PluginOperationContext, ids: string[]) {
  if (!ctx.applicationRead) throw new Error('Project evidence read scope is unavailable');
  ctx.applicationRead.record(ids);
}

export const opportunityHandlers = {
  async 'opportunity.list'(input: {project_id: string; unstarted_only?: boolean}, ctx: PluginOperationContext) {
    const {rows} = await ctx.db.query<Row<SavedCandidate> & {application_id: string | null}>(
      `SELECT o.id,o.evidence,o.created_at,o.updated_at,a.id AS application_id FROM opportunities o
         LEFT JOIN applications a ON a.space_id=o.space_id AND a.project_id=o.project_id AND a.opportunity_id=o.id AND a.project_shared
         WHERE o.space_id=current_setting('rainver.space_id') AND o.project_id=$1 AND (NOT $2::boolean OR a.id IS NULL)
         ORDER BY CASE
           WHEN evidence->>'fit' = 'ineligible' THEN 4
           WHEN NOT (evidence ? 'verification') THEN 3
           WHEN evidence #>> '{verification,status,state}' = 'closed' THEN 4
           WHEN (evidence #>> '{verification,deadline,at}')::timestamptz <= now() THEN 4
           WHEN evidence ? 'unconfirmed_conflict'
             OR jsonb_array_length(evidence #> '{verification,conflicts}') > 0 THEN 2
           WHEN evidence #>> '{verification,status,state}' = 'open'
             AND evidence #>> '{verification,status,evidence,evidence_ref}' IS NOT NULL
             AND evidence #>> '{verification,eligibility,evidence_ref}' IS NOT NULL
             AND evidence #>> '{verification,funding,evidence_ref}' IS NOT NULL
             AND evidence #>> '{verification,deadline,evidence,evidence_ref}' IS NOT NULL THEN 0
           WHEN (evidence->'verification') ?& ARRAY['status','eligibility','funding','deadline']
             AND COALESCE(evidence #>> '{verification,status,evidence,evidence_ref}',
               evidence #>> '{verification,eligibility,evidence_ref}', evidence #>> '{verification,funding,evidence_ref}',
               evidence #>> '{verification,deadline,evidence,evidence_ref}') IS NULL THEN 1
           ELSE 2
         END, CASE evidence->>'fit' WHEN 'strong' THEN 0 WHEN 'possible' THEN 1 ELSE 2 END,
         o.updated_at DESC,o.id LIMIT 100`,
      [input.project_id, input.unstarted_only === true]);
    record(ctx, rows.map(row => row.id));
    ctx.applicationRead?.recordRelatedApplications?.(rows.flatMap(row => row.application_id ? [row.application_id] : []));
    return {items: rankOpportunities(rows.map(row => ({
      ...unpack(row), ...(row.application_id ? {application_id: row.application_id} : {}),
    })), Date.now())};
  },
  async 'opportunity_search.list'(input: {project_id: string; include_observations?: boolean}, ctx: PluginOperationContext) {
    const {rows} = await ctx.db.query<Omit<SearchBatch, 'results' | 'created_at' | 'scope_kind' | 'outcome'> & {scope_kind: SearchBatch['scope_kind'] | null; outcome: SearchBatch['outcome'] | null; result_count: number; observations: Array<Pick<Opportunity, 'id' | 'title'>> | null; created_at: Date}>(
      `SELECT id,created_at,evidence->'criteria' AS criteria,evidence->'sources' AS sources,
              evidence->>'scope_kind' AS scope_kind,evidence->>'outcome' AS outcome,
              evidence->'coverage_gaps' AS coverage_gaps,jsonb_array_length(evidence->'results') AS result_count,
              CASE WHEN $2 THEN ARRAY(SELECT jsonb_build_object('id', item->>'id', 'title', item->>'title')
                FROM jsonb_array_elements(evidence->'results') AS item) END AS observations
         FROM opportunity_searches WHERE ${scope} ORDER BY created_at DESC,id LIMIT 30`, [input.project_id, input.include_observations === true]);
    record(ctx, rows.map(row => row.id));
    return {items: rows.map(({scope_kind, outcome, observations, ...row}) => ({...row, ...(observations ? {observations} : {}), ...(scope_kind ? {scope_kind} : {}), ...(outcome ? {outcome} : {}), created_at: new Date(row.created_at).toISOString()}))};
  },
  async 'opportunity_search.get'(input: {project_id: string; batch_id: string}, ctx: PluginOperationContext) {
    const {rows: [row]} = await ctx.db.query<{id: string; created_at: Date; evidence: Omit<SearchBatch, 'id' | 'created_at'>}>(
      `SELECT id,created_at,evidence FROM opportunity_searches WHERE ${scope} AND id=$2`, [input.project_id, input.batch_id]);
    if (!row) throw new PluginOperationRefusal('invalid', 'search_not_found');
    const ids = row.evidence.results.map(item => item.id);
    const {rows: applications} = await ctx.db.query<{id: string; opportunity_id: string}>(
      `SELECT id,opportunity_id FROM applications WHERE ${scope} AND opportunity_id=ANY($2::text[]) AND project_shared`,
      [input.project_id, ids]);
    const links = new Map(applications.map(application => [application.opportunity_id, application.id]));
    const {rows: current} = await ctx.db.query<{id: string; evidence: Candidate}>(
      `SELECT id,evidence FROM opportunities WHERE ${scope} AND id=ANY($2::text[])`, [input.project_id, ids]);
    ctx.applicationRead?.recordRelatedOpportunities?.(current.map(row => row.id));
    const now = Date.now();
    const blocks = new Map(current.map(row => [row.id, preparationBlock(row.evidence, now)]));
    record(ctx, [row.id]);
    ctx.applicationRead?.recordRelatedApplications?.(applications.map(application => application.id));
    return {
      ...row.evidence, id: row.id, created_at: row.created_at.toISOString(),
      results: row.evidence.results.map(item => {
        const applicationId = links.get(item.id);
        const block = blocks.get(item.id) ?? null;
        return {...item, ...(applicationId ? {application_id: applicationId} : {}),
          ...(block !== (preparationBlock(item, now) ?? null) ? {current_preparation_block: block} : {})};
      }),
    };
  },
  async 'opportunity_schedule.draft'(input: typeof inputs['opportunity_schedule.draft']['_output'], ctx: PluginOperationContext) {
    const {project_id, ...direction} = input;
    const search = new URLSearchParams({search_plan: JSON.stringify(direction)});
    return {href: `/spaces/${encodeURIComponent(ctx.actor.space_id)}/projects/${encodeURIComponent(project_id)}/plugins/phd_application/opportunities?${search}`};
  },
  async 'opportunity_schedule.list'(_input: {project_id: string}, ctx: PluginOperationContext) {
    return {items: await ctx.phdSearchSchedule!.list()};
  },
  async 'opportunity_schedule.get'(input: {project_id: string; search_id?: string}, ctx: PluginOperationContext) {
    const schedule = await ctx.phdSearchSchedule!.read({search_id: input.search_id});
    const last = schedule?.last_success;
    // Older scheduler rows recorded only the batch ID. Keep the historical
    // timestamp and gaps available through the same Project-scoped batch query.
    if (last && last.at === null) {
      const {rows: [batch]} = await ctx.db.query<{created_at: Date; gaps: number}>(
        `SELECT created_at, jsonb_array_length(evidence->'coverage_gaps') AS gaps
           FROM opportunity_searches WHERE ${scope} AND id=$2 AND evidence->>'outcome' IS DISTINCT FROM 'search_limited'`, [input.project_id, last.batch_id]);
      return {...schedule, last_success: batch ? {...last, at: batch.created_at.toISOString(), coverage_gaps: batch.gaps} : null};
    }
    return schedule;
  },
  async 'opportunity_schedule.readiness'(_input: {project_id: string}, ctx: PluginOperationContext) {
    return ctx.phdSearchSchedule!.readiness();
  },
  async 'opportunity_schedule.preset'() {
    return phdSearchPreset;
  },
  async 'opportunity_schedule.confirm'(input: typeof inputs['opportunity_schedule.confirm']['_output'], ctx: PluginOperationContext) {
    const {project_id: _project, expected_revision, search_id, create_new, ...selection} = input;
    return ctx.phdSearchSchedule!.configure({...selection, batch_id: null, sources: [...phdSearchPreset.sources]}, expected_revision, {search_id, create_new});
  },
  async 'opportunity_schedule.control'(input: typeof inputs['opportunity_schedule.control']['_output'], ctx: PluginOperationContext) {
    return ctx.phdSearchSchedule!.control(input.action, input.expected_revision, {search_id: input.search_id});
  },
  async 'opportunity_schedule.configure'(input: typeof inputs['opportunity_schedule.configure']['_output'], ctx: PluginOperationContext) {
    const target = {search_id: input.search_id, create_new: input.create_new};
    if (!input.schedule) return ctx.phdSearchSchedule!.configure(null, undefined, target);
    const result = await ctx.db.query<{evidence: SearchBatch}>(
      `SELECT evidence FROM opportunity_searches WHERE ${scope} AND id=$2`, [input.project_id, input.schedule.batch_id]);
    const batch = result.rows[0]?.evidence;
    if (!batch) throw new PluginOperationRefusal('invalid', 'search_not_found');
    return ctx.phdSearchSchedule!.configure({...input.schedule, criteria: batch.criteria, sources: batch.sources}, undefined, target);
  },
  async 'opportunity_search.save'(input: typeof inputs['opportunity_search.save']['_output'], ctx: PluginOperationContext) {
    const {project_id, results, source_evidence_refs = [], ...search} = input;
    const {candidates, outcome, unconfirmedCoverage, checkedSources} = await checkSearchEvidence(ctx, results, search, source_evidence_refs);
    const now = Date.now();
    const batchId = randomUUID();
    const observations: Opportunity[] = [];
    const groups = new Map<string, SavedCandidate[]>();
    for (const candidate of candidates) {
      const identity = opportunityKey(candidate);
      const group = groups.get(identity);
      if (group) group.push(candidate);
      else groups.set(identity, [candidate]);
    }
    let created = 0;
    const newMatches: string[] = [];
    // A consistent lock order also covers concurrent overlapping batches.
    for (const identity of [...groups.keys()].sort()) {
      const originals = groups.get(identity)!;
      const ordered = [...originals].sort((left, right) =>
        evidenceCoverage(right) - evidenceCoverage(left)
        || Date.parse(right.verification?.checked_at ?? '') - Date.parse(left.verification?.checked_at ?? ''));
      const id = randomUUID();
      const {rows: [inserted]} = await ctx.db.query<Row<SavedCandidate>>(
        `INSERT INTO opportunities(space_id,user_id,project_id,id,identity,evidence)
         VALUES(current_setting('rainver.space_id'),${owner},$1,$2,$3,$4)
         ON CONFLICT (space_id,project_id,identity) DO NOTHING RETURNING id,evidence,created_at,updated_at`,
        [project_id, id, identity, JSON.stringify(ordered[0])]);
      const row = inserted ?? (await ctx.db.query<Row<SavedCandidate>>(
        `SELECT id,evidence,created_at,updated_at FROM opportunities WHERE ${scope} AND identity=$2 FOR UPDATE`,
        [project_id, identity])).rows[0];
      if (!row) throw new Error('Opportunity identity missing after conflict');
      if (inserted) created++;
      const evidence = ordered.reduce(mergeObservation, row.evidence);
      if (evidence !== row.evidence) {
        const {rows: [updated]} = await ctx.db.query<{updated_at: Date}>(
          `UPDATE opportunities SET evidence=$3,updated_at=clock_timestamp() WHERE ${scope} AND id=$2 RETURNING updated_at`,
          [project_id, row.id, JSON.stringify(evidence)]);
        row.updated_at = updated!.updated_at;
      }
      if (inserted && evidence.fit === 'strong' && verificationStatus(evidence, now) === 'verified') newMatches.push(evidence.title);
      if (outcome !== 'search_limited' && !inserted && evidence !== row.evidence && ctx.phdSearchNotices) {
        const previous = row.evidence.verification;
        const current = evidence.verification;
        const oldAt = previous?.deadline?.kind === 'fixed' ? previous.deadline.at : null;
        const newAt = current?.deadline?.kind === 'fixed' ? current.deadline.at : null;
        const closure = current?.status?.state === 'closed' && previous?.status?.state !== 'closed' ? current.status.evidence : null;
        const moved = oldAt && newAt && Date.parse(oldAt) !== Date.parse(newAt) && !current?.conflicts.length ? current?.deadline?.evidence : null;
        const change = closure ?? moved;
        const conflict = current && ((current.conflicts.length && !isDeepStrictEqual(current.conflicts,previous?.conflicts))
          || (evidence.review_by && evidence.review_by!==row.evidence.review_by)
          || (evidence.unconfirmed_conflict && !row.evidence.unconfirmed_conflict));
        if ((change || conflict) && current) {
          const linked = await ctx.db.query<{id: string; user_id: string; item_id:string|null}>(
            `SELECT id,user_id,(SELECT i.id FROM application_items i WHERE i.space_id=applications.space_id
              AND i.project_id=applications.project_id AND i.application_id=applications.id
              AND i.identity_key='submission' AND i.duplicate_of IS NULL) AS item_id
              FROM applications WHERE ${scope} AND opportunity_id=$2
              AND project_shared AND archived_at IS NULL AND status=ANY($3::text[])`,
            [project_id, row.id, IN_PROGRESS_STATUSES]);
          for (const application of linked.rows) {
            ctx.phdSearchNotices.investigate?.(application.id,application.item_id);
            if (!change) continue;
            await ctx.phdSearchNotices.changed({application_id: application.id, recipient: application.user_id, opportunity_id: row.id,
              title: evidence.title, old_at: oldAt, new_at: newAt, source: change.url, closed: !!closure,
              checked_at: evidence.evidence_times?.[closure ? 'status' : 'deadline'] ?? current.checked_at});
          }
        }
      }
      observations.push(...originals.map(original => unpack({...row, evidence: original})));
    }
    await ctx.db.query(
      `INSERT INTO opportunity_searches(space_id,user_id,project_id,id,evidence)
       VALUES(current_setting('rainver.space_id'),${owner},$1,$2,$3)`,
      [project_id, batchId, JSON.stringify({...search, outcome, checked_sources: checkedSources, ...(unconfirmedCoverage ? {unconfirmed_coverage: true} : {}), results: rankOpportunities(observations, now)})]);
    if (outcome !== 'search_limited' && newMatches.length) await ctx.phdSearchNotices?.newMatches(batchId, newMatches);
    return {
      batch_id: batchId,
      href: `/spaces/${encodeURIComponent(ctx.actor.space_id)}/projects/${encodeURIComponent(project_id)}/plugins/phd_application/opportunities?batch=${batchId}`,
      created, existing: groups.size - created, outcome, coverage_gaps: search.coverage_gaps.length + Number(unconfirmedCoverage),
    };
  },
};

/** Serialize conversion with both other clicks and discovery writes for this opportunity. */
export async function lockOutreachOpportunity(input: typeof inputs['opportunity.prepare_outreach']['_output'], ctx: PluginOperationContext) {
  const {project_id, opportunity_id, batch_id, batch_result_index} = input;
  if (batch_result_index !== undefined && !batch_id) throw new PluginOperationRefusal('invalid', 'opportunity_not_found');
  const {rows: [row]} = await ctx.db.query<Row<SavedCandidate>>(
    `SELECT id,evidence,created_at,updated_at FROM opportunities WHERE ${scope} AND id=$2 FOR UPDATE`, [project_id, opportunity_id]);
  if (!row) throw new PluginOperationRefusal('invalid', 'opportunity_not_found');
  const opportunity = unpack(row);
  if (batch_id) {
    const {rows: [batch]} = await ctx.db.query<{evidence: SearchBatch}>(
      `SELECT evidence FROM opportunity_searches WHERE ${scope} AND id=$2`, [project_id, batch_id]);
    const observed = batch_result_index === undefined ? batch?.evidence.results.find(item => item.id === opportunity_id)
      : batch?.evidence.results[batch_result_index];
    if (observed?.id !== opportunity_id) throw new PluginOperationRefusal('invalid', 'opportunity_not_found');
  }
  const {rows: [application]} = await ctx.db.query<{id: string}>(linkedApplication, [project_id, opportunity_id]);
  const block = preparationBlock(opportunity, Date.now());
  if (!application && block) throw new PluginOperationRefusal('invalid', `opportunity_${block}`);
  return {opportunity, application};
}
