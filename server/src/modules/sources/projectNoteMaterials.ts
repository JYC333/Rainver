import type { Queryable } from '../routeUtils/common.js';
import { GOAL_MEMBERSHIP_SQL } from './goals/membership.js';
import { goalItemReadableSql } from './goals/itemVisibility.js';
import { projectMaterialRowsSql, projectReadingAudienceClause } from './readingMaterial.js';
import { projectReaderFromSql, projectReaderPredicateSql } from '../projects/access.js';
import { liveProjectSupplyGrantIds, projectSupplyRowsSql } from '../informationCenter/repository.js';

export type ProjectNoteReason = 'project_material' | 'project_topic' | 'project_digest' | 'supplied';
export interface ProjectNoteMaterialLabels { project_material: string; project_topic: string; project_digest: string; supplied: string }
export interface ProjectNoteCopy { source_item_id: string; title: string | null; url: string | null; at: string; reasons: ProjectNoteReason[]; supplied_by: string[] }

/** Raised when a chosen reference no longer resolves to a copy every current Project reader may see. */
export class ProjectNoteMaterialUnavailable extends Error {
  constructor(readonly unavailable: number[]) { super('Chosen material is no longer shareable in this Project'); }
}

/** Every current Project reader reads the copy through their own gates (at least its summary). */
function everyReaderReadsSql(item: string, project: string): string {
  return `NOT EXISTS(SELECT 1 ${projectReaderFromSql(`${item}.space_id`, 'note_reader', 'note_reader_member')}
    WHERE ${projectReaderPredicateSql(`${item}.space_id`, project, 'note_reader')} AND NOT COALESCE((${goalItemReadableSql(item, 'note_reader.id')}),false))`;
}

const ORDER: ProjectNoteReason[] = ['project_material', 'project_topic', 'project_digest', 'supplied'];

type CopyRow = { id: string; family: string; title: string | null; item_url: string | null; supply_url: string | null; seen_at: string;
  full_all: boolean; material: boolean; topic: boolean; digest: boolean; supplied_at: string | null; supplied_by: string[] | null };

/** Each copy's own Project reasons now (`reasons`), from its own rows only: non-private Project material, a Project
 * topic's membership, a Project recommendation, a live supply. `everyReader` additionally requires every current
 * Project reader to read the copy for the non-supply reasons (a shared note); `readerId` must read the copy. */
async function projectCopyRows(db: Queryable, input: { spaceId: string; projectId: string; readerId: string; ids: string[]; grants: string[]; everyReader: boolean }): Promise<CopyRow[]> {
  const shared = (reason: string) => input.everyReader ? `(${everyReaderReadsSql('c', '$2')} AND ${reason})` : `(${reason})`;
  return (await db.query<CopyRow>(`
    WITH candidates AS (
      SELECT i.* FROM source_items i WHERE i.space_id=$1 AND i.id=ANY($3::varchar[]) AND i.deleted_at IS NULL
        AND ${goalItemReadableSql('i', '$4')}
    ), material AS (${projectMaterialRowsSql('$1', '$2')}),
    supply AS (${projectSupplyRowsSql('$5', '$2')})
    SELECT c.id,COALESCE(NULLIF(c.canonical_uri,''),c.id) AS family,c.title,
      COALESCE(c.source_uri,CASE WHEN c.metadata_json ? 'page_change' THEN c.metadata_json->>'page_uri' END) AS item_url,
      COALESCE(c.canonical_uri,c.source_uri) AS supply_url,c.first_seen_at::text AS seen_at,
      ${projectReadingAudienceClause('c', '$2')} AS full_all,
      ${shared('EXISTS (SELECT 1 FROM material m WHERE m.source_item_id=c.id)')} AS material,
      ${shared(`EXISTS (SELECT 1 FROM ${GOAL_MEMBERSHIP_SQL} membership
        JOIN source_goals g ON g.id=membership.goal_id AND g.space_id=membership.space_id
        WHERE membership.space_id=c.space_id AND membership.source_item_id=c.id AND g.project_id=$2 AND g.status<>'deleted'
          AND g.project_id IS NOT DISTINCT FROM c.project_id)`)} AS topic,
      ${shared(`EXISTS (SELECT 1 FROM information_digests dg
        JOIN information_digest_items di ON di.space_id=dg.space_id AND di.digest_id=dg.id
        WHERE dg.space_id=c.space_id AND dg.project_id=$2 AND dg.digest_type='project' AND dg.status IN ('ready','empty') AND di.source_item_id=c.id)
        OR EXISTS (SELECT 1 FROM project_operations op
          CROSS JOIN LATERAL jsonb_array_elements(COALESCE(op.progress_json->'recommendations','[]')) saved(recommendation)
          WHERE op.space_id=c.space_id AND op.project_id=$2 AND op.status='completed' AND op.progress_json->>'purpose'='information_monitoring'
            AND COALESCE(op.progress_json->>'run_kind','initial')='initial' AND saved.recommendation->>'id'=c.id
            AND op.progress_json->'recommendation_ids' ? c.id)`)} AS digest,
      (SELECT max(s.collected_at)::text FROM supply s WHERE s.source_item_id=c.id) AS supplied_at,
      (SELECT array_agg(DISTINCT s.supplied_by ORDER BY s.supplied_by) FROM supply s WHERE s.source_item_id=c.id AND s.supplied_by IS NOT NULL) AS supplied_by
    FROM candidates c`, [input.spaceId, input.projectId, input.ids, input.readerId, input.grants])).rows;
}

const reasonsOf = (row: CopyRow): ProjectNoteReason[] =>
  ORDER.filter(reason => reason === 'supplied' ? row.supplied_at !== null : row[reason === 'project_material' ? 'material' : reason === 'project_topic' ? 'topic' : 'digest']);

/** The Project reasons of each copy on its own (no shared-note reader requirement): for a conversation's list, whose
 * audience and model release are checked per copy by the caller. */
export async function projectCopyReasons(db: Queryable, input: { spaceId: string; projectId: string; readerId: string; ids: string[] }): Promise<Map<string, ProjectNoteReason[]>> {
  if (!input.ids.length) return new Map();
  const grants = await liveProjectSupplyGrantIds(db, input.spaceId, input.projectId);
  return new Map((await projectCopyRows(db, { ...input, grants, everyReader: false })).map(row => [row.id, reasonsOf(row)]));
}

/**
 * Resolves each chosen reference (the copy ids of one Project Reading row) to one copy that may enter the shared
 * Project note now, and returns that same copy's title, address and reasons. Nothing the browser cached is trusted:
 *
 * - a copy counts only through a Project-wide reason — saved/linked/corpus Project material, a Project topic's
 *   membership or a Project recommendation, each needing every current Project reader to read the copy — or a live
 *   supply (re-checked by `projectSupplyRowsSql`: grant, owner, shareable Source, every reader reads it);
 * - the copy's own address is written only when every current reader reads it in full (as the Reading list shows
 *   addresses only at full access); a supply's address is one of its permitted fields;
 * - a reader's private link is never a reason, so a private copy never names the line;
 * - the writer must still read the copy; title and address come from that copy alone, never another member of
 *   the row's group.
 *
 * Call inside the note write transaction: live supply grants are share-locked so a concurrent stop waits for the
 * write or is seen by it. Any reference that resolves to nothing refuses the whole write.
 */
export async function resolveProjectNoteMaterials(db: Queryable, input: {
  spaceId: string; projectId: string; userId: string; refs: string[][];
}): Promise<ProjectNoteCopy[]> {
  const grants = await liveProjectSupplyGrantIds(db, input.spaceId, input.projectId);
  if (grants.length) await db.query('SELECT id FROM information_supply_grants WHERE id=ANY($1::varchar[]) AND status=\'active\' FOR SHARE', [grants]);
  const rows = await projectCopyRows(db, { spaceId: input.spaceId, projectId: input.projectId, readerId: input.userId, ids: [...new Set(input.refs.flat())], grants, everyReader: true });
  const byId = new Map(rows.map(row => [row.id, row]));
  const unavailable: number[] = [];
  const copies = input.refs.map((ref): ProjectNoteCopy | null => {
    const found = ref.map(id => byId.get(id)).filter(row => !!row);
    // One reference is one row of the list: copies of one address. Mixed addresses are not a selection.
    if (new Set(found.map(row => row.family)).size > 1) return null;
    const ranked = found.map(row => ({ row, reasons: reasonsOf(row) })).filter(candidate => candidate.reasons.length)
      .sort((a, b) => ORDER.indexOf(a.reasons[0]!) - ORDER.indexOf(b.reasons[0]!) || a.row.id.localeCompare(b.row.id));
    const chosen = ranked[0];
    if (!chosen) return null;
    // A supply's permitted fields are its address and collection time; other reasons use the copy's own address.
    const viaSupplyOnly = chosen.reasons.length === 1 && chosen.reasons[0] === 'supplied';
    return { source_item_id: chosen.row.id, title: chosen.row.title, url: viaSupplyOnly ? chosen.row.supply_url : chosen.row.full_all ? chosen.row.item_url : chosen.reasons.includes('supplied') ? chosen.row.supply_url : null,
      at: viaSupplyOnly ? chosen.row.supplied_at! : chosen.row.seen_at, reasons: chosen.reasons, supplied_by: chosen.reasons.includes('supplied') ? chosen.row.supplied_by ?? [] : [] };
  });
  copies.forEach((copy, index) => { if (!copy) unavailable.push(index); });
  if (unavailable.length) throw new ProjectNoteMaterialUnavailable(unavailable);
  return copies as ProjectNoteCopy[];
}

const utc = (at: string) => new Date(at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const clean = (text: string) => text.replace(/[[\]\n\r]/g, ' ').trim();

/** The note text: the person's heading, then one traceable line per copy — address, why and when; never a body or reason. */
export function projectNoteMaterialText(heading: string, copies: ProjectNoteCopy[], labels: ProjectNoteMaterialLabels): string {
  return [heading, ...copies.map(copy => {
    const why = copy.reasons.flatMap(reason => reason === 'supplied'
      ? (copy.supplied_by.length ? copy.supplied_by : ['—']).map(by => labels.supplied.replace('{by}', clean(by)))
      : [labels[reason]]).join(', ');
    const title = clean(copy.title ?? '') || copy.url || '—';
    return `- ${copy.url ? `[${title}](${copy.url.replace(/[()\s]/g, encodeURIComponent)})` : title} — ${why} · ${utc(copy.at)}`;
  })].join('\n');
}
