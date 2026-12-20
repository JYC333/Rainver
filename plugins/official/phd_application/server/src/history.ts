import type {PluginOperationContext} from '@rainver/protocol';
import {randomUUID} from 'node:crypto';
import type {ApplicationsOperation} from '../../operationManifest.js';

const space = "current_setting('rainver.space_id')";
const person = "current_setting('rainver.user_id')";
const scope = (alias: string) => `${alias}.space_id=${space} AND ${alias}.project_id=$1`;

type Target = {project_id: string; application_id?: string; application_ids?: string[]; applies_to?: string[];
  funding_id?: string; item_id?: string; material_id?: string; source_id?: string; generation_id?: string; contact_id?: string};
type Scalar = string | boolean | null;
type State = {application_id: string; owner: string; shared: boolean; previous_values_private: boolean; area: string; item: string; private_to: string | null;
  fields: Record<string, Scalar>; redacted: Record<string, Scalar>; private_fields: Record<string, Scalar>};
type Change = {area: string; field: string; before: Scalar; after: Scalar};
const tracked = new Set<ApplicationsOperation>([
  'application.create', 'application.share', 'application.update', 'application.update_status', 'application.record_submission',
  'item.create', 'item.update', 'application.propose_status', 'item.confirm_attendance', 'material.add', 'material.update',
  'material.remove', 'material.link_note', 'material.add_source', 'material.remove_source', 'material.mark_reviewed',
  'material.apply_generation', 'funding.link', 'funding.unlink', 'contact.create', 'contact.update', 'contact.log_event',
  'opportunity.prepare_outreach', 'opportunity_search.save',
]);

async function targets({db}: PluginOperationContext, key: ApplicationsOperation, input: Target) {
  const rows = await db.query<{id: string}>(`
    SELECT application_id AS id FROM application_items d WHERE ${scope('d')} AND d.id=$2
    UNION SELECT application_id FROM application_materials m WHERE ${scope('m')} AND (
      m.id=$3 OR m.id IN (
        SELECT material_id FROM application_material_sources s WHERE ${scope('s')} AND s.id=$4
        UNION SELECT material_id FROM application_material_generations g WHERE ${scope('g')} AND g.id=$5 AND coalesce(g.requested_by_user_id,g.user_id)=${person}
      ))
    UNION SELECT l.application_id FROM application_contact_links l
      WHERE ${scope('l')} AND l.contact_id=$6
    UNION SELECT a.id FROM applications a WHERE ${scope('a')} AND $7 AND a.opportunity_id IS NOT NULL
  `, [input.project_id, input.item_id, input.material_id, input.source_id, input.generation_id,
    input.contact_id, key === 'opportunity_search.save']);
  return [...new Set([
    ...rows.rows.map(row => row.id), ...(input.application_ids ?? []), ...(input.applies_to ?? []),
    ...[input.application_id, input.funding_id].filter((id): id is string => !!id),
  ])];
}

async function snapshot({db}: PluginOperationContext, project: string, ids: string[]) {
  if (!ids.length) return [];
  // Only structured values enter history. Redacted values are compared in memory and
  // produce a field label with no old or new value. Private references are excluded.
  return (await db.query<State>(`
    WITH a AS (
      SELECT a.* FROM applications a WHERE ${scope('a')} AND a.id=ANY($2::text[])
        AND (a.project_shared OR a.user_id=${person})
    ), changes AS (
      SELECT a.id AS application_id,'application' AS area,a.id AS item,
        jsonb_build_object('status',a.status,'submission',a.submission,'archived',a.archived_at IS NOT NULL,
          'shared',a.project_shared,'submitted',a.submission_recorded_at IS NOT NULL) AS fields,
        NULL::text AS private_to, '{}'::jsonb AS private_fields, jsonb_build_object('details',jsonb_build_array(a.institution,a.program,a.department,a.intake,a.notes,a.source_label,a.source_url)::text,
          'result',a.result_note) AS redacted FROM a
      UNION ALL SELECT a.id,'deadline',d.id,jsonb_build_object('kind',d.kind,'due_on',d.due_on,'attended',d.attended,'state',d.state,'source',d.source_kind,'settled',d.settled_task_at IS NOT NULL),
        NULL,'{}'::jsonb,jsonb_build_object('label',d.label,'evidence',d.evidence,'reference',d.task_id) FROM a JOIN application_items d
        ON d.space_id=a.space_id AND d.project_id=a.project_id AND d.application_id=a.id AND d.user_id=a.user_id
      UNION ALL SELECT a.id,'material',m.id,jsonb_build_object('kind',m.kind,'status',m.status,'required',m.required),
        NULL,jsonb_build_object('reference',jsonb_build_array(m.ref_type,m.ref_id,m.note_id)::text,
          'sources',(SELECT jsonb_agg(jsonb_build_array(s.id,s.note_id,s.note_version) ORDER BY s.id)::text FROM application_material_sources s
            WHERE s.space_id=m.space_id AND s.project_id=m.project_id AND s.user_id=m.user_id AND s.material_id=m.id),
          'reviews',(SELECT count(*)::text FROM application_material_reviews r WHERE r.space_id=m.space_id AND r.project_id=m.project_id AND r.user_id=m.user_id AND r.material_id=m.id),
          'draft',(SELECT count(*)::text FROM application_material_generations g WHERE g.space_id=m.space_id AND g.project_id=m.project_id
            AND g.user_id=m.user_id AND g.material_id=m.id AND coalesce(g.requested_by_user_id,g.user_id)=${person} AND g.applied_at IS NOT NULL)),
        jsonb_build_object('label',m.label) FROM a JOIN application_materials m
        ON m.space_id=a.space_id AND m.project_id=a.project_id AND m.application_id=a.id AND m.user_id=a.user_id
      UNION ALL SELECT a.id,'contact',c.id,jsonb_build_object('role',c.role),
        CASE WHEN NOT c.project_shared THEN c.user_id END,'{}'::jsonb,
        jsonb_build_object('details',jsonb_build_array(c.name,c.email,c.affiliation,c.note)::text,
          'correspondence',(SELECT count(*)::text FROM application_contact_events e
            WHERE e.space_id=c.space_id AND e.project_id=c.project_id AND e.user_id=c.user_id AND e.contact_id=c.id))
        FROM a JOIN application_contact_links l ON l.space_id=a.space_id AND l.project_id=a.project_id AND l.application_id=a.id
        JOIN application_contacts c ON c.space_id=l.space_id AND c.project_id=l.project_id AND c.user_id=l.user_id AND c.id=l.contact_id
        WHERE c.project_shared OR c.user_id=${person}
      UNION ALL SELECT a.id,'funding',other.id,'{}'::jsonb,
        CASE WHEN NOT other.project_shared THEN other.user_id END,'{}'::jsonb,'{}'::jsonb
        FROM a JOIN application_funding_links l ON l.space_id=a.space_id AND l.project_id=a.project_id
          AND a.id IN (l.application_id,l.funding_id)
        JOIN applications other ON other.space_id=a.space_id AND other.project_id=a.project_id
          AND other.id IN (l.application_id,l.funding_id) AND other.id<>a.id
          AND (other.project_shared OR other.user_id=${person})
      UNION ALL SELECT a.id,'official_deadline',o.id,
        jsonb_build_object('due_on',o.evidence #>> '{verification,deadline,at}','status',o.evidence #>> '{verification,status,state}'),
        NULL,'{}'::jsonb,'{}'::jsonb FROM a JOIN opportunities o ON o.space_id=a.space_id AND o.project_id=a.project_id AND o.id=a.opportunity_id
    )
    SELECT changes.*,a.user_id AS owner,a.project_shared AS shared,a.history_previous_values_private AS previous_values_private
    FROM changes JOIN a ON a.id=changes.application_id ORDER BY area,item
  `, [project, ids])).rows;
}

function recordChanges(before: State | undefined, after: State | undefined): Change[] {
  const area = (after ?? before)!.area;
  if (!before || !after) {
    const [field, state] = after ? ['added', after] as const : ['removed', before!] as const;
    const value = state.fields.due_on ?? state.fields.kind ?? state.fields.role ?? state.fields.status ?? null;
    return [{area, field, before: after || state.previous_values_private ? null : value, after: after ? value : null}];
  }
  return [
    ...Object.entries(after.fields).flatMap(([field, value]) => before.fields[field] === value ? []
      : [{area, field, before: before.previous_values_private ? null : before.fields[field] ?? null, after: value}]),
    ...Object.entries(after.redacted).flatMap(([field, value]) => before.redacted[field] === value ? []
      : [{area, field, before: null, after: null}]),
  ];
}

/** The host serializes Project commands (including approval) on its Project row.
 * Both snapshots and the history append run inside the command's existing transaction.
 */
export async function withApplicationHistory(
  key: ApplicationsOperation, input: Target, ctx: PluginOperationContext, run: () => Promise<unknown>,
) {
  if (!tracked.has(key)) return run();
  const ids = await targets(ctx, key, input);
  const before = ctx.suppressApplicationHistory ? [] : await snapshot(ctx, input.project_id, ids);
  const result = await run();
  const receipt = result as {application_id?: string; created?: boolean; replayed?: boolean};
  if (receipt.replayed || (key === 'opportunity.prepare_outreach' && !receipt.created)) return result;
  if (receipt.application_id && !ids.includes(receipt.application_id)) ids.push(receipt.application_id);
  if (ctx.suppressApplicationHistory) {
    // Do not turn a subsequent ordinary edit into a record of the sensitive value it replaced.
    if (ids.length) await ctx.db.query(`UPDATE applications SET history_previous_values_private=true
      WHERE space_id=${space} AND project_id=$1 AND id=ANY($2::text[])
        AND (project_shared OR user_id=${person}) AND NOT history_previous_values_private`, [input.project_id, ids]);
    return result;
  }
  const after = await snapshot(ctx, input.project_id, ids);
  const slot = (row: State) => JSON.stringify([row.application_id, row.area, row.item]);
  const old = new Map(before.map(row => [slot(row), row]));
  const current = new Map(after.map(row => [slot(row), row]));
  const events = new Map<string, {applicationId: string; owner: string; shared: boolean; privateTo: string | null; changes: Change[]}>();
  const add = (row: State, shared: boolean, privateTo: string | null, changes: Change[]) => {
    if (!changes.length) return;
    const id = JSON.stringify([row.application_id, shared, privateTo]);
    const event = events.get(id) ?? {applicationId: row.application_id, owner: row.owner, shared, privateTo, changes: []};
    event.changes.push(...changes);
    events.set(id, event);
  };
  for (const id of new Set([...old.keys(), ...current.keys()])) {
    const previous = old.get(id), next = current.get(id);
    const row = (next ?? previous)!;
    const privateTo = previous?.private_to ?? next?.private_to ?? null;
    add(row, !privateTo && row.shared && (previous?.shared ?? true), privateTo, recordChanges(previous, next));
    if (previous && next) {
      add(row, false, ctx.actor.on_behalf_of_user_id, Object.entries(next.private_fields).flatMap(([field, value]) =>
        previous.private_fields[field] === value ? [] : [{area: row.area, field, before: null, after: null}]));
    }
  }
  const source = key === 'application.propose_status' ? 'proposal'
    : ctx.actor.origin === 'scheduled' || ctx.actor.effective_origin === 'automation'
      ? 'automatic' : ctx.actor.principal.kind === 'agent' ? 'assistant' : 'user';
  for (const event of events.values()) {
    await ctx.db.query(`INSERT INTO application_history
      (space_id,project_id,user_id,application_id,id,project_shared,actor_kind,actor_id,source,operation,changes,private_to)
      VALUES(${space},$1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)`,
    [input.project_id, event.owner, event.applicationId, randomUUID(), event.shared, ctx.approval ? 'user' : ctx.actor.principal.kind,
      ctx.approval?.approved_by_user_id ?? ctx.actor.principal.id, source, key, JSON.stringify(event.changes), event.privateTo]);
  }
  return result;
}

export async function applicationHistory(ctx: PluginOperationContext, project: string, applicationId?: string) {
  const projectOnly = ctx.applicationRead!.projectOnly;
  const result = await ctx.db.query<{
    id: string; application_id: string; track: string; institution: string; program: string; occurred_at: Date;
    actor_kind: string; actor_id: string; source: string; operation: string; changes: Change[];
    history_previous_values_private: boolean;
  }>(`SELECT h.id,h.application_id,a.track,a.institution,a.program,h.occurred_at,h.actor_kind,h.actor_id,h.source,h.operation,h.changes,a.history_previous_values_private
    FROM application_history h JOIN applications a ON a.space_id=h.space_id AND a.project_id=h.project_id
      AND a.user_id=h.user_id AND a.id=h.application_id
    WHERE ${scope('a')} AND ($2::text IS NULL OR a.id=$2) AND h.operation<>'mail_fact.apply'
      AND (a.project_shared OR ($3 AND a.user_id=${person}))
      AND (h.project_shared OR ($3 AND h.private_to IS NULL AND a.user_id=${person})
        OR ($5 AND h.private_to=${person}))
    ORDER BY h.occurred_at DESC,h.id DESC LIMIT $4`, [project, applicationId ?? null, !projectOnly, applicationId ? 50 : 8, !projectOnly && ctx.actor.principal.kind === 'user']);
  ctx.applicationRead!.record(result.rows.map(row => row.application_id));
  return result.rows.map(({history_previous_values_private, changes, ...row}) => ({
    ...row,
    occurred_at: row.occurred_at.toISOString(),
    changes: history_previous_values_private ? changes.map(change => ({...change, before: null})) : changes,
  }));
}
