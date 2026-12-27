import {mailProgress} from './mailProgress.js';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {PluginOperationRefusal, type PluginOperationContext, type PluginOperationExecutor, type PluginOperationId, type PluginProposalOptions, type Queryable, type RainverPlugin} from '@rainver/protocol';
import {type Opportunity} from '../../discovery.js';
import {checkSubmissionItem, createItem, initialItemState, itemIdentity, lockItem, readItems, seedOffer, seedSubmission, settleApplicationTasks, updateItem, type ApplicationItem} from './items.js';
import {applicationHistory, withApplicationHistory} from './history.js';
import {lockOutreachOpportunity, opportunityHandlers} from './opportunities.js';
import manifest, {inputs, PLUGIN_ID, STATUS_PROPOSAL_TYPE, type ApplicationsOperation} from '../../operationManifest.js';
import {CLOSED_STATUSES, CONTACT_LINKS_MAX, DECISION_STATUSES, EXTERNAL_RESULT_RANK, FUNDING_LINKS_MAX, isMeetingKind, MATERIAL_DONE, PERSON_DECIDED_STATUSES, TRACK_CONFIG, type ApplicationTrack} from '../../domain.js';

/**
 * Server runtime of the PhD Application package.
 *
 * The host authorizes Project writes. Shared records retain their storage
 * owner so the same child keys and creation attribution survive collaboration.
 */
type In<K extends ApplicationsOperation> = (typeof inputs)[K]['_output'];
type Ctx = PluginOperationContext;
const SPACE = "current_setting('rainver.space_id')";
const PERSON = "current_setting('rainver.user_id')";
const PROJECT = `space_id=${SPACE} AND project_id=$1`;
const OWN = `${PROJECT} AND user_id=${PERSON}`;
const EDITABLE = `${PROJECT} AND (project_shared OR user_id=${PERSON})`;
const PERSONAL_DRAFT = `${PROJECT} AND coalesce(requested_by_user_id,user_id)=${PERSON}`;

/** A deadline or material inherits access from its application. */
function applicationChildScope(table: 'application_items' | 'application_materials'): string {
  return `${table}.space_id=${SPACE} AND ${table}.project_id=$1
    AND EXISTS (SELECT 1 FROM applications a
      WHERE a.space_id=${table}.space_id AND a.project_id=${table}.project_id
        AND a.user_id=${table}.user_id AND a.id=${table}.application_id
        AND ${applicationAccess('a', false)})`;
}
const refuse = (kind: 'conflict' | 'invalid', reason: string) => new PluginOperationRefusal(kind, reason);
const day = (column: string) => `to_char(${column},'YYYY-MM-DD')`;
const iso = (value: unknown) => value instanceof Date ? value.toISOString() : String(value);
type UpcomingDeadline = {kind: string; label: string | null; due_on: string; official_at?: string; source_kind?: string};

interface ApplicationDbRow {
  user_id: string; owned_by_caller: boolean;
  id: string; track: string; institution: string; program: string; department: string | null; intake: string | null; submission: string | null; status: string;
  result_note: string | null; notes: string | null; source_label: string | null; source_url: string | null; archived: boolean; revision: number;
  outreach_task_id: string | null; opportunity_snapshot: Opportunity | null;
  current_opportunity: Opportunity | null;
  created_at: Date; updated_at: Date; next_deadline: UpcomingDeadline | null; deadline_count: number; materials_done: number; materials_total: number; pending_materials: number;
  funding_ids: string[]; applies_to: string[];
}
const APPLICATION_COLUMNS = (projectOnly: boolean) => `a.id,a.user_id,a.user_id=current_setting('rainver.user_id') AS owned_by_caller,
  a.track,a.institution,a.program,a.department,a.intake,a.submission,a.status,a.result_note,a.notes,a.source_label,a.source_url,
  a.outreach_task_id,a.opportunity_snapshot,
  CASE WHEN o.id IS NOT NULL THEN o.evidence || jsonb_build_object(
    'id',o.id,'created_at',o.created_at,'updated_at',o.updated_at) END AS current_opportunity,
  a.archived_at IS NOT NULL AS archived,a.revision,a.created_at,a.updated_at,
  ARRAY(SELECT l.funding_id FROM application_funding_links l JOIN applications linked
    ON linked.space_id=l.space_id AND linked.user_id=l.user_id AND linked.project_id=l.project_id AND linked.id=l.funding_id
    WHERE l.space_id=a.space_id AND l.project_id=a.project_id AND l.application_id=a.id AND ${applicationAccess('linked', projectOnly)}
    ORDER BY l.created_at,l.funding_id) AS funding_ids,
  ARRAY(SELECT l.application_id FROM application_funding_links l JOIN applications linked
    ON linked.space_id=l.space_id AND linked.project_id=l.project_id AND linked.id=l.application_id
    WHERE l.space_id=a.space_id AND l.user_id=a.user_id AND l.project_id=a.project_id AND l.funding_id=a.id AND ${applicationAccess('linked', projectOnly)}
    ORDER BY l.created_at,l.application_id) AS applies_to,
  NULL::json AS next_deadline,
  (SELECT count(*)::int FROM application_items d WHERE d.space_id=a.space_id AND d.user_id=a.user_id AND d.project_id=a.project_id
    AND d.application_id=a.id AND d.due_on IS NOT NULL AND d.duplicate_of IS NULL) AS deadline_count,
  (SELECT count(*)::int FROM application_materials m WHERE m.space_id=a.space_id AND m.user_id=a.user_id AND m.project_id=a.project_id AND m.application_id=a.id AND m.status=ANY($2::text[])) AS materials_done,
  (SELECT count(*)::int FROM application_materials m WHERE m.space_id=a.space_id AND m.user_id=a.user_id AND m.project_id=a.project_id AND m.application_id=a.id) AS materials_total,
  (SELECT count(*)::int FROM application_materials m WHERE m.space_id=a.space_id AND m.user_id=a.user_id AND m.project_id=a.project_id
    AND m.application_id=a.id AND m.required AND m.kind<>'reference' AND NOT (m.status=ANY($2::text[]))) AS pending_materials`;
/** Source Notes one material may record. */
const MATERIAL_SOURCES_MAX = 20;
const projectApplications = `a.space_id=current_setting('rainver.space_id') AND a.project_id=$1`;
const applicationChild = `space_id=current_setting('rainver.space_id') AND project_id=$1 AND user_id=$3`;

function applicationAccess(alias: 'a' | 'linked', projectOnly: boolean): string {
  return projectOnly ? `${alias}.project_shared` : `(${alias}.project_shared OR ${alias}.user_id=current_setting('rainver.user_id'))`;
}

const datedUpcoming = (item: ApplicationItem): item is ApplicationItem & {due_on: string} =>
  !!item.due_on && ['action','event','waiting','review'].includes(item.state) && (item.official_at ? Date.parse(item.official_at) >= Date.now() : item.due_on >= new Date().toISOString().slice(0, 10));
const asDeadline = ({kind, label, due_on, official_at, source_kind}: ApplicationItem & {due_on: string}): UpcomingDeadline =>
  ({kind, label, due_on, ...(official_at && {official_at, source_kind})});
const orderDates = (a: UpcomingDeadline, b: UpcomingDeadline) => a.due_on.localeCompare(b.due_on);

function applicationOut(r: ApplicationDbRow, includeOwnership: boolean) {
  return {
    id: r.id, track: r.track, institution: r.institution, program: r.program, department: r.department, intake: r.intake, submission: r.submission, status: r.status,
    result_note: r.result_note, source: r.source_label || r.source_url ? {label: r.source_label, url: r.source_url} : null, archived: r.archived,
    revision: r.revision, updated_at: iso(r.updated_at), next_deadline: r.next_deadline, deadline_count: r.deadline_count,
    materials: {done: r.materials_done, total: r.materials_total}, funding_ids: r.funding_ids, applies_to: r.applies_to,
    ...(includeOwnership ? {owned_by_caller: r.owned_by_caller} : {}),
  };
}
/** Applications first by state, then the next deadline, then name: the order every list uses. */
const listOrder = (r: ApplicationDbRow) => [r.archived ? 1 : 0, CLOSED_STATUSES.includes(r.status as never) ? 1 : 0, r.next_deadline?.due_on ?? '9999-12-31', r.institution.toLowerCase(), r.id].join('\u0000');
const sortRows = (rows: ApplicationDbRow[]) => rows.sort((a, b) => listOrder(a).localeCompare(listOrder(b)));

async function applicationRows(ctx: Ctx, project: string, where: string, params: unknown[]) {
  if (!ctx.applicationRead) throw new Error('Applications read scope is unavailable');
  const {projectOnly} = ctx.applicationRead;
  const rows = (await ctx.db.query<ApplicationDbRow>(
    `SELECT ${APPLICATION_COLUMNS(projectOnly)} FROM applications a
      LEFT JOIN opportunities o ON o.space_id=a.space_id AND o.project_id=a.project_id AND o.id=a.opportunity_id AND o.project_shared
      WHERE ${projectApplications} AND ${applicationAccess('a', projectOnly)} ${where}`,
    [project, MATERIAL_DONE, ...params],
  )).rows;
  ctx.applicationRead.record(rows.flatMap(row => [row.id, ...row.funding_ids, ...row.applies_to]));
  ctx.applicationRead.recordRelatedOpportunities?.(rows.flatMap(row => row.current_opportunity ? [row.current_opportunity.id] : []));
  const items = await readItems(ctx, project, rows.map(row => row.id));
  for (const row of rows) {
    row.next_deadline = (items.get(row.id) ?? []).filter(datedUpcoming).map(asDeadline).sort(orderDates)[0] ?? null;
  }
  return {rows, items};
}

/** The application row for a write, locked; refused when missing or (unless allowed) archived. */
interface GenerationDbRow {
  id: string; material_id: string; run_id: string; requirements: string; length_words: number | null; emphasis: string | null;
  base_note_id: string | null; base_version: number | null; applied_note_id: string | null; applied_version: number | null; applied_at: Date | null; created_at: Date;
}
const appliedOut = (g: GenerationDbRow) => g.applied_note_id && g.applied_version ? {note_id: g.applied_note_id, note_version: g.applied_version, applied_at: iso(g.applied_at)} : null;
/** Plain-English material names for generated Note titles and the drafting request. */
const MATERIAL_TITLE: Record<string, string> = {
  outreach_email: 'Supervisor outreach draft',
  cv: 'CV', statement: 'Statement of purpose', research_proposal: 'Research proposal', transcript: 'Transcript', reference: 'Reference', writing_sample: 'Writing sample', language_test: 'Language test',
};
/**
 * The drafting request the host freezes on the private Run: this application's facts and the
 * person's requirements, never Note text (the host reads the pinned revisions itself).
 */
function draftInstruction(app: {institution: string; program: string}, material: {kind: string; label: string | null}, input: {requirements: string; length_words?: number | null; emphasis?: string | null}, base: {note_id: string; version: number} | null) {
  return [
    `Material: ${material.label ?? MATERIAL_TITLE[material.kind] ?? material.kind} for ${app.program} at ${app.institution}.`,
    `Requirements from the institution or the person:\n${input.requirements}`,
    ...(input.length_words ? [`Target length: about ${input.length_words} words.`] : []),
    ...(input.emphasis ? [`Emphasis: ${input.emphasis}`] : []),
    base ? `Revise the current draft (note ${base.note_id}, version ${base.version}) using the other notes as facts.` : 'Write a new draft from the notes.',
  ].join('\n\n');
}

async function lockApplication(db: Queryable, project: string, applicationId: string, options: {allowArchived?: boolean} = {}) {
  const row = (await db.query<{id: string; user_id: string; project_shared: boolean; track: string; submission: string | null; institution: string; program: string; status: string; revision: number; archived: boolean; recorded: boolean}>(
    `SELECT id,user_id,project_shared,track,submission,institution,program,status,revision,submission_recorded_at IS NOT NULL AS recorded,archived_at IS NOT NULL AS archived
      FROM applications WHERE ${EDITABLE} AND id=$2 FOR UPDATE`, [project, applicationId])).rows[0];
  if (!row) throw refuse('invalid', 'application_not_found');
  if (row.archived && !options.allowArchived) throw refuse('conflict', 'application_archived');
  return row;
}

/** Lock the parent application before editing a material. */
async function lockMaterialApplication(db: Queryable, project: string, id: string, missing: string) {
  const row = (await db.query<{application_id: string}>(`SELECT application_id FROM application_materials WHERE ${applicationChildScope('application_materials')} AND id=$2`, [project, id])).rows[0];
  if (!row) throw refuse('invalid', missing);
  return lockApplication(db, project, row.application_id);
}

/** Locks applications in id order, the order every multi-application writer uses; `active` ids must not be archived. */
async function lockApplications(db: Queryable, project: string, ids: Iterable<string>, active: ReadonlySet<string>) {
  const locked = new Map<string, Awaited<ReturnType<typeof lockApplication>>>();
  for (const id of [...new Set(ids)].sort()) locked.set(id, await lockApplication(db, project, id, {allowArchived: !active.has(id)}));
  return locked;
}

const contactLinks = async (db: Queryable, project: string, contactId: string, owner: string) =>
  (await db.query<{application_id: string}>(`SELECT application_id FROM application_contact_links WHERE ${applicationChild} AND contact_id=$2 ORDER BY application_id`, [project, contactId, owner])).rows.map(r => r.application_id);

/**
 * A contact for a write, locked after the applications it is linked to and (when replacing
 * its links) the target ones, applications first and in id order like every other writer.
 * A newly linked application must be active; a kept archived link is allowed. `links` is
 * the current set and `archived` tells which of them are archived.
 */
async function lockContact(db: Queryable, project: string, contactId: string, target?: readonly string[]) {
  const seen = (await db.query<{user_id: string; project_shared: boolean}>(`SELECT user_id,project_shared FROM application_contacts WHERE ${EDITABLE} AND id=$2`, [project, contactId])).rows[0];
  if (!seen) throw refuse('invalid', 'contact_not_found');
  const links = await contactLinks(db, project, contactId, seen.user_id);
  const added = new Set((target ?? []).filter(id => !links.includes(id)));
  const locked = await lockApplications(db, project, [...links, ...(target ?? [])], added);
  if (seen.project_shared && [...added].some(id => !locked.get(id)?.project_shared)) throw refuse('invalid', 'application_not_found');
  const row = (await db.query(`SELECT 1 FROM application_contacts WHERE ${EDITABLE} AND id=$2 AND user_id=$3 FOR UPDATE`, [project, contactId, seen.user_id])).rows[0];
  if (!row) throw refuse('invalid', 'contact_not_found');
  // Relinked by a concurrent writer between the read and the locks: the caller retries on current state.
  if ((await contactLinks(db, project, contactId, seen.user_id)).join() !== links.join()) throw refuse('conflict', 'revision_conflict');
  return {links, owner: seen.user_id, archived: (id: string) => locked.get(id)?.archived === true};
}
/** A contact whose every application is archived belongs to closed work and is read-only; a Project-level contact never is. */
const contactFrozen = (links: readonly string[], archived: (id: string) => boolean) => links.length > 0 && links.every(archived);

async function insertContactLinks(db: Queryable, project: string, contactId: string, owner: string, ids: readonly string[]) {
  if (!ids.length) return;
  await db.query(`INSERT INTO application_contact_links(space_id,user_id,project_id,contact_id,application_id)
    SELECT ${SPACE},$4,$1,$2,unnest($3::text[]) ON CONFLICT DO NOTHING`, [project, contactId, [...ids], owner]);
}

async function mergeContacts(db: Queryable, {project_id: project, contact_id: sourceId, target_contact_id: targetId}: In<'contact.merge'>) {
  if (sourceId === targetId) throw refuse('invalid', 'contact_merge_same');
  type Card = {id: string; user_id: string; project_shared: boolean; note: string | null; email: string | null; affiliation: string | null};
  const ids = [sourceId, targetId];
  const pair = async (lock: boolean) => (await db.query<Card>(
    `SELECT id,user_id,project_shared,note,email,affiliation FROM application_contacts
      WHERE ${EDITABLE} AND id=ANY($2::text[]) ORDER BY id ${lock ? 'FOR UPDATE' : ''}`, [project, ids])).rows;
  const seen = await pair(false);
  if (seen.length !== 2) throw refuse('invalid', 'contact_not_found');
  const links = await Promise.all(seen.map(card => contactLinks(db, project, card.id, card.user_id)));
  const combined = [...new Set(links.flat())];
  // As in lockContact, lock the applications before the contacts to serialize relinking and correspondence.
  const applications = await lockApplications(db, project, combined, new Set());
  const locked = await pair(true);
  if (locked.length !== 2) throw refuse('invalid', 'contact_not_found');
  for (const [index, card] of locked.entries()) {
    const latest = await contactLinks(db, project, card.id, card.user_id);
    if (card.user_id !== seen[index].user_id || latest.join() !== links[index].join()) {
      throw refuse('conflict', 'revision_conflict');
    }
  }
  const source = locked.find(card => card.id === sourceId)!;
  const target = locked.find(card => card.id === targetId)!;
  if (source.project_shared !== target.project_shared ||
    (target.project_shared && [...applications.values()].some(app => !app.project_shared))) {
    throw refuse('conflict', 'contact_merge_visibility');
  }
  if (contactFrozen(combined, id => applications.get(id)?.archived === true)) throw refuse('conflict', 'application_archived');
  if (combined.length > CONTACT_LINKS_MAX) throw refuse('conflict', 'link_limit');
  const note = [...new Set([target.note, source.note].filter(Boolean))].join('\n\n');
  if (note.length > 2000) throw refuse('conflict', 'contact_merge_notes');

  await insertContactLinks(db, project, targetId, target.user_id, combined);
  await db.query(`UPDATE application_contact_events SET contact_id=$4,user_id=$5
    WHERE ${applicationChild} AND contact_id=$2`, [project, sourceId, source.user_id, targetId, target.user_id]);
  await db.query(`UPDATE application_contacts SET note=$4,email=coalesce(email,$5),affiliation=coalesce(affiliation,$6),
    updated_at=now() WHERE ${applicationChild} AND id=$2`, [project, targetId, target.user_id, note || null, source.email, source.affiliation]);
  await db.query(`DELETE FROM application_contacts WHERE ${applicationChild} AND id=$2`, [project, sourceId, source.user_id]);
  return {contact_id: targetId};
}

async function insertContact(db: Queryable, owner: string, input: In<'contact.create'>, targets: readonly string[], projectShared: boolean): Promise<string> {
  const id = randomUUID();
  await db.query(`INSERT INTO application_contacts(space_id,user_id,project_id,id,name,role,email,affiliation,note,project_shared)
    VALUES(${SPACE},${PERSON},$1,$2,$3,$4,$5,$6,$7,$8)`,
  [input.project_id, id, input.name, input.role, input.email ?? null, input.affiliation ?? null, input.note ?? null, projectShared]);
  await insertContactLinks(db, input.project_id, id, owner, targets);
  return id;
}

const AUTOMATIC_REPLY_SUMMARY = 'Automatic email reply received';
// Gmail-generated events already persist this marker. Keep recognizing historical events.
const automaticReplyEvent = `(e.direction='inbound' AND e.channel='email' AND e.response='none' AND e.summary='${AUTOMATIC_REPLY_SUMMARY}')`;

async function insertContactEvent(db: Queryable, owner: string, input: In<'contact.log_event'>): Promise<string> {
  const id = randomUUID();
  await db.query(`INSERT INTO application_contact_events(space_id,user_id,project_id,id,contact_id,occurred_on,channel,direction,summary,response,next_step)
    VALUES(${SPACE},$10,$1,$2,$3,$4::date,$5,$6,$7,$8,$9)`,
  [input.project_id, id, input.contact_id, input.occurred_on, input.channel, input.direction, input.summary, input.response, input.next_step ?? null, owner]);
  await db.query(`UPDATE application_contacts SET updated_at=now() WHERE ${applicationChild} AND id=$2`, [input.project_id, input.contact_id, owner]);
  return id;
}

/**
 * The records of a funding link write, locked in id order like every other multi-application
 * writer: the funding record (track `funding`; null while `application.create` is inserting it)
 * and the program applications (never track `funding`). Linking needs every record active;
 * unlinking only the funding record, so funding can be moved off an archived application.
 * `application.create` with `applies_to` and `funding.link` take these locks before the shared
 * capacity check below, so two concurrent writers cannot both pass it on the same application.
 */
async function lockFundingLink(db: Queryable, project: string, fundingId: string | null, applicationIds: readonly string[], link: boolean) {
  const ids = fundingId ? [fundingId, ...applicationIds] : [...applicationIds];
  const locked = await lockApplications(db, project, ids, new Set(link ? ids : fundingId ? [fundingId] : []));
  if (fundingId && locked.get(fundingId)!.track !== 'funding') throw refuse('invalid', 'not_funding');
  if (applicationIds.some(id => locked.get(id)!.track === 'funding')) throw refuse('invalid', 'not_program_application');
  if (fundingId) assertSharedLinkTargets(locked);
  return locked;
}

/** A private record may be linked only within its owner's own records. */
function assertSharedLinkTargets(locked: ReadonlyMap<string, {user_id: string; project_shared: boolean}>) {
  const owners = new Set([...locked.values()].map(row => row.user_id));
  if (owners.size > 1 && [...locked.values()].some(row => !row.project_shared)) throw refuse('invalid', 'application_not_found');
}

/**
 * Inserts funding links under the locks of `lockFundingLink` and checks both ends' capacity
 * (FUNDING_LINKS_MAX links per funding record and per program application) on the committed
 * result, then advances each newly linked program application's revision. Returns the ids
 * newly linked (an existing link is kept as it is).
 */
async function insertFundingLinks(db: Queryable, project: string, fundingId: string, owner: string, applicationIds: readonly string[]) {
  if (!applicationIds.length) return [];
  const added = (await db.query<{application_id: string}>(`INSERT INTO application_funding_links(space_id,user_id,project_id,funding_id,application_id)
    SELECT ${SPACE},$4,$1,$2,unnest($3::text[]) ON CONFLICT DO NOTHING RETURNING application_id`, [project, fundingId, [...applicationIds], owner])).rows.map(r => r.application_id);
  if (!added.length) return added;
  const n = (await db.query<{n: number}>(`SELECT greatest((SELECT count(*) FROM application_funding_links WHERE ${PROJECT} AND funding_id=$2),
    coalesce((SELECT max(c) FROM (SELECT count(*) AS c FROM application_funding_links WHERE ${PROJECT} AND application_id=ANY($3::text[]) GROUP BY application_id) x),0))::int AS n`, [project, fundingId, added])).rows[0]!.n;
  if (n > FUNDING_LINKS_MAX) throw refuse('conflict', 'link_limit');
  for (const id of added) await touch(db, project, id);
  return added;
}
const LIBRARY_MAX = 200;

async function assertLibraryItem(db: Queryable, core: NonNullable<Ctx['core']>, project: string, itemId: string) {
  const item = (await db.query<{own: boolean; note_id: string}>(
    `SELECT user_id=${PERSON} AS own,note_id FROM application_library_items WHERE ${EDITABLE} AND id=$2`,
    [project, itemId],
  )).rows[0];
  if (!item || (!item.own && !(await core.notes!.verify({note_id: item.note_id}))?.project_shared)) {
    throw refuse('invalid', 'library_item_not_found');
  }
}

/** The business fields of `application.update`, besides its revision and archive state. */
const APPLICATION_DETAIL_FIELDS = ['institution', 'program', 'department', 'intake', 'notes', 'source', 'submission'] as const;

async function touch(db: Queryable, project: string, applicationId: string) {
  return (await db.query<{revision: number}>(`UPDATE applications SET revision=revision+1,updated_at=now() WHERE ${EDITABLE} AND id=$2 RETURNING revision`, [project, applicationId])).rows[0]!.revision;
}

async function insertMaterial(db: Queryable, project: string, application: {id: string; user_id: string}, m: {kind: string; label?: string | null; required?: boolean}) {
  const materialId = randomUUID();
  await db.query(`INSERT INTO application_materials(space_id,user_id,project_id,id,application_id,kind,label,required,status,position)
    VALUES(${SPACE},$7,$1,$2,$3,$4,$5,$6,'todo',
      (SELECT coalesce(max(position),0)+1 FROM application_materials WHERE ${PROJECT} AND user_id=$7 AND application_id=$3))`,
    [project, materialId, application.id, m.kind, m.label ?? null, m.required ?? true, application.user_id]);
  return materialId;
}

/** Applies a patch: `undefined` keeps a column, `null` clears a nullable one. Column names are constants. */
function patchSet(patch: Record<string, unknown>, columns: Record<string, string>, first: number) {
  const sets: string[] = [], values: unknown[] = [];
  for (const [key, column] of Object.entries(columns)) {
    if (patch[key] === undefined) continue;
    values.push(patch[key]);
    sets.push(`${column}=$${first + values.length - 1}`);
  }
  return {sets, values};
}

// Keep the first signal across later progress. Existing rows without a reliable
// first signal use a conservative lower bound so a manual reopen wins.
const submissionTiming = (instant: 'now()' | '$4::timestamptz') => `
  submission_inferred_at=CASE
    WHEN $3 IN ('planning','preparing','ready') AND submission_recorded_at IS NULL AND status <> 'rejected' THEN NULL
    WHEN $3 IN ('submitted','under_review','waitlisted','interview','offer','accepted')
    THEN coalesce(submission_inferred_at,CASE WHEN status IN ('submitted','under_review','waitlisted','interview','offer','accepted')
      THEN created_at ELSE ${instant} END) ELSE submission_inferred_at END,
  submission_recorded_at=CASE WHEN $3='submitted' THEN coalesce(submission_recorded_at,${instant}) ELSE submission_recorded_at END`;

async function setStatus(ctx: Ctx, input: {project_id: string; application_id: string; status: string; result_note?: string | null; from_item?: {item_id:string; item_revision:number; application_revision:number}}, recordSubmission = false) {
  const app = await lockApplication(ctx.db, input.project_id, input.application_id);
  if (recordSubmission && input.from_item) {
    const expected = input.from_item;
    if (app.revision !== expected.application_revision || !['planning','preparing','ready'].includes(app.status))
      throw refuse('conflict', 'revision_conflict');
    await checkSubmissionItem(ctx,input.project_id,app,expected.item_id,expected.item_revision);
  }
  if (recordSubmission && !['planning', 'preparing', 'ready', 'submitted'].includes(app.status)) throw refuse('conflict', 'status_decided');
  if (input.status === 'submitted' && app.submission === 'automatic') throw refuse('conflict', 'no_submission');
  // A recorded decision is final for direct edits; changing it again is another approved decision.
  if (!DECISION_STATUSES.includes(input.status as typeof DECISION_STATUSES[number]) && ['accepted', 'declined', 'withdrawn'].includes(app.status)) throw refuse('conflict', 'status_decided');
  if (app.recorded && ['planning','preparing','ready'].includes(input.status)) throw refuse('conflict', 'submission_progress_locked');
  // An applied `submitted` decision is recorded once and outlives every later status: progress such as
  // `under_review` replaces the status, never this history (see `application.update`).
  const row = (await ctx.db.query<{revision: number}>(`UPDATE applications SET status=$3,result_note=CASE WHEN $4::boolean THEN $5 ELSE result_note END,revision=revision+1,updated_at=now(),
      status_changed_at=CASE WHEN status IS DISTINCT FROM $3 THEN now() ELSE status_changed_at END,
      ${submissionTiming('now()')}
    WHERE ${EDITABLE} AND id=$2 RETURNING revision`, [input.project_id, input.application_id, input.status, input.result_note !== undefined, input.result_note ?? null])).rows[0]!;
  if (input.status === 'offer') await seedOffer(ctx.db, input.project_id, app);
  await settleApplicationTasks(ctx, input.project_id, app, input.status);
  return {application_id: input.application_id, status: input.status, revision: row.revision};
}

interface MailFactRow {
  id: string; application_id: string; effect: string; outcome: 'recorded' | 'unchanged' | 'conflict'; reason: string | null; before_value: string | null;
  after_value: string | null; deadline_id: string | null; source_message_id: string; source_received_at: Date; created_at: Date;
}
const mailFactOut = (r: MailFactRow) => ({
  id: r.id, application_id: r.application_id, effect: r.effect, outcome: r.outcome, reason: r.reason as never, before: r.before_value, after: r.after_value,
  item_id: r.deadline_id, source_message_id: r.source_message_id, source_received_at: iso(r.source_received_at), recorded_at: iso(r.created_at),
});
type MailFactDecision = {outcome: MailFactRow['outcome']; reason: string | null; before: string | null; after: string | null; deadlineId: string | null};
const conflict = (reason: string, before: string | null = null): MailFactDecision => ({outcome: 'conflict', reason, before, after: null, deadlineId: null});

async function applyMailContact(ctx: Ctx, input: In<'mail_fact.apply'>, effect: Extract<In<'mail_fact.apply'>['effect'], {kind: 'contact'}>, sharedApplication: boolean): Promise<MailFactDecision> {
  const {db, actor} = ctx;
  const owner = actor.on_behalf_of_user_id!;
  const email = effect.email.toLowerCase();
  const {project_id, application_id} = input;
  const shareContact = sharedApplication && ctx.gmailProjectContacts === true;
  const linked = `EXISTS (SELECT 1 FROM application_contact_links l
    WHERE l.space_id=c.space_id AND l.user_id=c.user_id AND l.project_id=c.project_id
      AND l.contact_id=c.id AND l.application_id=$2)`;
  const matches = (await db.query<{id: string; user_id: string; linked: boolean; project_shared: boolean; name_key: string; role: string}>(
    `SELECT c.id,c.user_id,c.project_shared,lower(btrim(c.name)) AS name_key,c.role,${linked} AS linked
    FROM application_contacts c
    WHERE c.space_id=${SPACE} AND c.project_id=$1 AND lower(btrim(c.email))=$3
      AND ((c.project_shared AND $4 AND ${linked})
        OR (NOT c.project_shared AND NOT $5 AND c.user_id=${PERSON}))
    ORDER BY linked DESC,c.id LIMIT 3 FOR UPDATE OF c`, [project_id, application_id, email, sharedApplication, shareContact])).rows;
  const [first, second, third] = matches;
  let match = first;
  if (first && second && first.linked === second.linked) {
    // Older rules can reuse an already shared identity without sharing private card history.
    if (!first.linked || third?.linked || first.user_id !== second.user_id
      || first.project_shared === second.project_shared || first.name_key !== second.name_key || first.role !== second.role)
      return conflict('ambiguous_contact');
    match = first.project_shared ? first : second;
  }
  const contact = match ?? {
    // Use only details supplied for this message when creating the new card.
    id: await insertContact(db, owner, {project_id, name: effect.name || email, role: effect.role ?? 'other', email}, [application_id], shareContact),
    user_id: owner,
    linked: true,
  };
  if (!contact.linked) await insertContactLinks(db, project_id, contact.id, contact.user_id, [application_id]);
  const outbound = effect.direction === 'outbound';
  const progress = effect.progress === 'correspondence_only' ? undefined : effect.progress;
  const summary = outbound ? 'Email sent' : effect.automatic_reply ? AUTOMATIC_REPLY_SUMMARY : 'Email received';
  await insertContactEvent(db, contact.user_id, {
    project_id, contact_id: contact.id, occurred_on: new Date(input.source.received_at).toISOString().slice(0, 10),
    channel: 'email', direction: effect.direction,
    summary: progress ? [summary, ...new Set(progress.topics.map(topic => topic.replaceAll('_', ' '))),
      ...(progress.proposal_max_pages ? [`research proposal maximum: ${progress.proposal_max_pages} pages`] : [])].join(' · ') : summary,
    next_step: progress?.next_step?.replaceAll('_', ' '),
    response: outbound ? 'awaiting' : effect.automatic_reply ? 'none' : 'replied',
  });
  return {outcome: 'recorded', reason: null, before: null, after: effect.direction, deadlineId: null};
}

/**
 * One application fact from the owner's Gmail (ADR 0034). The host has already admitted the call
 * (the owner's automation Run, a message frozen for it and released to it at exactly this receipt
 * time, an effect the rule allows); this decides it against the application's current state:
 *
 * - replay: an earlier outcome for this message, effect and application is returned unchanged;
 * - archived application or a revision other than the one the Agent read: nothing is written
 *   (a revision conflict is not stored, so a later Run on the current revision can decide it);
 * - status: only forward along `EXTERNAL_RESULT_RANK`, never from a person's decision, never
 *   over a status that became true after the message was received;
 * - submission received: `submitted` from a preparation status; already later is unchanged;
 * - deadline: the one deadline of that kind is moved (or one added, without a Task), never one
 *   whose date was set after the message was received; several of that kind is a conflict;
 * - contact: one event for the uniquely matched correspondent of this application.
 *
 * Every write advances the revision and stamps the change with the message's receipt time.
 */
async function applyMailFact(ctx: Ctx, input: In<'mail_fact.apply'>) {
  const {db} = ctx;
  const effectKey = input.effect.kind === 'item_progress' ? 'progress:' + input.effect.subject
    : input.effect.kind === 'deadline' ? `deadline:${input.effect.deadline_kind}`
    : input.effect.kind === 'submission_received' ? 'submission' : input.effect.kind;
  const effect = input.effect.kind === 'status' ? input.effect.status : input.effect.kind;
  // The host names the stable mailbox this fact comes from; without it nothing is recorded.
  const mailbox = ctx.gmailMailboxId;
  if (!mailbox) throw refuse('invalid', 'mailbox_unknown');
  const app = await lockApplication(db, input.project_id, input.application_id, {allowArchived: true});
  // One outcome per Project, mailbox, message, effect and application, whichever rule, Run or operator asks again.
  const prior = (await db.query<MailFactRow>(`SELECT * FROM application_mail_facts WHERE ${PROJECT}
      AND source_mailbox_id=$5 AND source_message_id=$2 AND effect_key=$3 AND application_id=$4
    ORDER BY created_at,id LIMIT 1`,
    [input.project_id, input.source.message_id, effectKey, input.application_id, mailbox])).rows[0];
  const shared = {project_shared: app.project_shared, institution: app.institution, program: app.program,
    deadline_kind: input.effect.kind === 'deadline' ? input.effect.deadline_kind : null};
  if (prior) return {...mailFactOut(prior), revision: app.revision, replayed: true, ...shared};
  const receivedAt = new Date(input.source.received_at);
  let decision: MailFactDecision;
  let revision = app.revision;
  if (app.archived) decision = conflict('application_archived', app.status);
  else if (app.revision !== input.expected_revision) decision = conflict('revision_conflict', app.status);
  else if (input.effect.kind === 'item_progress') {
    decision = await mailProgress(ctx, input.project_id, app, input.effect, receivedAt);
    if (decision.outcome === 'recorded') revision = await touch(db, input.project_id, app.id);
  } else if (input.effect.kind === 'contact') {
    decision = await applyMailContact(ctx, input, input.effect, app.project_shared);
    if (decision.outcome === 'recorded') revision = await touch(db, input.project_id, app.id);
  } else if (input.effect.kind === 'deadline') {
    const {deadline_kind: incomingKind, due_on: dueOn, label} = input.effect;
    const kind = app.status === 'offer' && incomingKind === 'decision' ? 'offer_reply' : incomingKind;
    // The parent lock serializes all item writers. Check both the stored key
    // and the logical identity, including terminal and legacy unkeyed rows.
    const all = (await db.query<{id: string; due_on: string | null; date_changed_at: Date; date_chosen: boolean; state: string; attended: boolean;
      identity_key: string | null; task_id: string | null; label: string | null; material_id: string | null}>(
      `SELECT id,${day('due_on')} AS due_on,date_changed_at,(due_on IS NOT NULL OR date_changed_at<>created_at OR source_kind='official') AS date_chosen,state,attended,identity_key,task_id,label,material_id
       FROM application_items WHERE ${applicationChild} AND application_id=$2 AND kind=$4 AND duplicate_of IS NULL
       AND review_reason IS DISTINCT FROM 'dismissed_legacy_date' ORDER BY id FOR UPDATE`,
      [input.project_id, app.id, app.user_id, kind])).rows;
    const rows = all.filter(row => !['cancelled','done'].includes(row.state) && !row.attended);
    const existing = rows[0];
    const key = itemIdentity(app, {kind, label: label ?? existing?.label ?? null, due_on: dueOn, material_id: existing?.material_id ?? null});
    const occupied = all.some(row => row !== existing && (row.identity_key === key || itemIdentity(app, {...row, kind}) === key));
    const differentLabel = existing?.label && label && itemIdentity(app, {...existing, kind, due_on: dueOn}) !== key;
    if (rows.length > 1 || occupied || differentLabel || existing?.state === 'review'
      || (all.length > rows.length && !label)) decision = conflict('ambiguous_deadline');
    else if (rows.length === 0) {
      const deadlineId = randomUUID();
      await db.query(`INSERT INTO application_items(space_id,user_id,project_id,id,application_id,kind,label,due_on,task_id,date_changed_at,state,source_kind,identity_key)
        VALUES(${SPACE},$7,$1,$2,$3,$4,$5,$6::date,NULL,$8,$9,'mail',$10)`, [input.project_id, deadlineId, app.id, kind, label ?? null, dueOn, app.user_id, receivedAt.toISOString(), initialItemState(kind), key]);
      decision = {outcome: 'recorded', reason: null, before: null, after: dueOn, deadlineId};
    } else {
      const current = rows[0]!;
      if (current.due_on === dueOn) decision = {outcome: 'unchanged', reason: null, before: current.due_on, after: dueOn, deadlineId: current.id};
      else if (current.task_id || (current.date_chosen && current.date_changed_at.getTime() >= receivedAt.getTime())) decision = {...conflict('newer_deadline', current.due_on), deadlineId: current.id};
      else {
        await db.query(`UPDATE application_items SET due_on=$3::date,label=coalesce($4,label),identity_key=$6,date_changed_at=$5,source_kind='mail',revision=revision+1,updated_at=now() WHERE ${applicationChildScope('application_items')} AND id=$2`,
          [input.project_id, current.id, dueOn, label ?? null, receivedAt.toISOString(), key]);
        decision = {outcome: 'recorded', reason: null, before: current.due_on, after: dueOn, deadlineId: current.id};
      }
    }
    if (decision.outcome === 'recorded') revision = await touch(db, input.project_id, app.id);
  } else {
    const state = (await db.query<{status_changed_at: Date}>(
      `SELECT status_changed_at FROM applications WHERE ${EDITABLE} AND id=$2`, [input.project_id, app.id])).rows[0]!;
    const newerStatus = state.status_changed_at.getTime() > receivedAt.getTime();
    const target = input.effect.kind === 'status' ? input.effect.status : 'submitted';
    const rank = (status: string) => EXTERNAL_RESULT_RANK[status] ?? -1;
    if (PERSON_DECIDED_STATUSES.includes(app.status as never)) decision = conflict('status_decided', app.status);
    else if (input.effect.kind === 'submission_received' && app.submission === 'automatic') decision = conflict('no_submission', app.status);
    else if (app.status === target || (input.effect.kind === 'submission_received' && rank(app.status) > rank('submitted'))) {
      decision = {outcome: 'unchanged', reason: null, before: app.status, after: app.status, deadlineId: null};
    } else if (newerStatus) decision = conflict('newer_status', app.status);
    else if (rank(target) <= rank(app.status)) decision = conflict('status_regression', app.status);
    else {
      revision = (await db.query<{revision: number}>(`UPDATE applications SET status=$3,status_changed_at=$4,revision=revision+1,updated_at=now(),
          ${submissionTiming('$4::timestamptz')}
        WHERE ${EDITABLE} AND id=$2 RETURNING revision`, [input.project_id, app.id, target, receivedAt.toISOString()])).rows[0]!.revision;
      decision = {outcome: 'recorded', reason: null, before: app.status, after: target, deadlineId: null};
    }
  }
  if (decision.outcome === 'recorded') await db.query(
    `UPDATE applications SET history_previous_values_private=true
     WHERE ${EDITABLE} AND id=$2 AND NOT history_previous_values_private`, [input.project_id, app.id]);
  if (decision.outcome === 'recorded' && decision.after === 'offer' && input.effect.kind === 'status') {
    await seedOffer(db, input.project_id, app);
  }
  if (input.effect.kind === 'submission_received' && decision.outcome !== 'conflict') {
    const primary = (await db.query<{id: string}>(`SELECT id FROM application_items
      WHERE ${applicationChild} AND application_id=$2 AND identity_key='submission'`, [input.project_id, app.id, app.user_id])).rows[0];
    decision.deadlineId = primary?.id ?? null;
    if (primary && ctx.syncMailItem && app.project_shared) await ctx.syncMailItem(primary.id);
  }
  const row: MailFactRow = {
    id: randomUUID(), application_id: app.id, effect, outcome: decision.outcome, reason: decision.reason, before_value: decision.before, after_value: decision.after,
    deadline_id: decision.deadlineId, source_message_id: input.source.message_id, source_received_at: receivedAt, created_at: new Date(),
  };
  // A revision conflict describes this Run's stale read, not the message: a later Run decides it on the current revision.
  if (decision.reason !== 'revision_conflict') {
    row.created_at = (await db.query<{created_at: Date}>(`INSERT INTO application_mail_facts(space_id,user_id,project_id,id,application_id,source_mailbox_id,source_message_id,source_received_at,
        effect_key,effect,outcome,reason,before_value,after_value,deadline_id)
      VALUES(${SPACE},${PERSON},$1,$2,$3,$13,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING created_at`,
    [input.project_id, row.id, app.id, row.source_message_id, receivedAt.toISOString(), effectKey, effect, row.outcome, row.reason, row.before_value, row.after_value, row.deadline_id, mailbox])).rows[0]!.created_at;
  }
  return {...mailFactOut(row), revision, replayed: false, ...shared};
}

const handlers: {[K in ApplicationsOperation]: (input: In<K>, ctx: Ctx) => Promise<unknown>} = {
  ...opportunityHandlers,
  async 'reminder.get'({project_id}, {db}) {
    const row = (await db.query<{enabled:boolean; zone:string; snooze_until:Date|null}>(
      `SELECT enabled,zone,snooze_until FROM reminder_preferences WHERE ${OWN}`, [project_id])).rows[0];
    const snoozes = await db.query<{id:string;until:Date}>(`SELECT id,(p.item_snoozes->>id)::timestamptz AS until
      FROM application_items CROSS JOIN (SELECT item_snoozes FROM reminder_preferences WHERE ${OWN}) p
      WHERE ${applicationChildScope('application_items')} AND (p.item_snoozes->>id)::timestamptz>now()`,[project_id]);
    return {item_snoozes:Object.fromEntries(snoozes.rows.map(r=>[r.id,r.until.toISOString()])),enabled:row?.enabled ?? true, zone:row?.zone ?? 'UTC', snooze_until:row?.snooze_until?.toISOString() ?? null};
  },
  async 'reminder.update'(input, ctx) {
    if (input.item_id) {
      if (input.enabled!==undefined || input.zone) throw refuse('invalid','item_preference_only');
      const found = await ctx.db.query(`SELECT id FROM application_items WHERE ${applicationChildScope('application_items')}
        AND id=$2 AND duplicate_of IS NULL FOR SHARE`,[input.project_id,input.item_id]);
      if (!found.rows.length) throw refuse('invalid','item_not_found');
      await ctx.db.query(`INSERT INTO reminder_preferences(space_id,user_id,project_id,item_snoozes)
        VALUES(${SPACE},${PERSON},$1,CASE WHEN $3::integer=24 THEN jsonb_build_object($2::text,now()+interval '24 hours') ELSE '{}'::jsonb END)
        ON CONFLICT(space_id,user_id,project_id) DO UPDATE SET
          item_snoozes=(reminder_preferences.item_snoozes-$2::text)||excluded.item_snoozes,updated_at=now()`,
        [input.project_id,input.item_id,input.snooze_hours]);
      return handlers['reminder.get']({project_id:input.project_id},ctx);
    }
    if (!input.zone || input.enabled===undefined) throw refuse('invalid','missing_preference');
    try { new Intl.DateTimeFormat('en',{timeZone:input.zone}); } catch { throw refuse('invalid','invalid_timezone'); }
    await ctx.db.query(`INSERT INTO reminder_preferences(space_id,user_id,project_id,enabled,zone,snooze_until)
      VALUES(${SPACE},${PERSON},$1,$2,$3,CASE WHEN $4::integer=24 THEN now()+interval '24 hours' END)
      ON CONFLICT(space_id,user_id,project_id) DO UPDATE SET enabled=excluded.enabled,zone=excluded.zone,
        snooze_until=excluded.snooze_until,updated_at=now()`, [input.project_id,input.enabled,input.zone,input.snooze_hours]);
    return handlers['reminder.get']({project_id:input.project_id},ctx);
  },
  async 'opportunity.prepare_outreach'(input, ctx) {
    const {opportunity, application} = await lockOutreachOpportunity(input, ctx);
    if (application) return {application_id: application.id, created: false};
    const project = input.project_id;
    const id = randomUUID();
    const task = await ctx.core!.tasks!.create({
      project_id: project,
      title: `${input.task_language === 'zh-CN' ? '准备套磁' : 'Prepare outreach'} · ${opportunity.title} · ${opportunity.institution}`.slice(0, 512),
    });
    await ctx.db.query(`INSERT INTO applications(
        space_id,user_id,project_id,id,track,institution,program,intake,status,source_label,source_url,project_shared,
        status_changed_at,opportunity_id,opportunity_snapshot,outreach_task_id)
      VALUES(${SPACE},${PERSON},$1,$2,'phd',$3,$4,$5,'preparing',$4,$6,true,to_timestamp(0),$7,$8,$9)`,
    [project, id, opportunity.institution, opportunity.title, opportunity.round, opportunity.source,
      opportunity.id, JSON.stringify(opportunity), task.task_id]);
    const owner = ctx.actor.on_behalf_of_user_id!;
    await seedSubmission(ctx.db, project, {id, user_id: owner, track: 'phd', submission: null});
    await ctx.db.query(`INSERT INTO application_items (space_id,user_id,project_id,id,application_id,kind,identity_key,task_id)
      VALUES(${SPACE},$2,$1,$3,$4,'supervisor_contact','outreach',$5)`, [project, owner, randomUUID(), id, task.task_id]);
    await insertMaterial(ctx.db, project, {id, user_id: owner}, {kind: 'outreach_email', required: false});
    return {application_id: id, created: true};
  },
  async 'application.list'(input, ctx) {
    const {rows} = await applicationRows(ctx, input.project_id, `${input.include_archived ? '' : 'AND a.archived_at IS NULL'} AND ($3::text IS NULL OR a.track=$3)`, [input.track ?? null]);
    return {items: sortRows(rows).map(row => applicationOut(row, ctx.actor.principal.kind === 'user'))};
  },
  async 'application.get'(input, ctx) {
    const {db, core} = ctx;
    const {rows, items} = await applicationRows(ctx, input.project_id, 'AND a.id=$3', [input.application_id]);
    const row = rows[0];
    if (!row) throw refuse('invalid', 'application_not_found');
    const callerOwnsRecord = row.owned_by_caller && !ctx.applicationRead!.projectOnly;
    const applicationItems = items.get(row.id) ?? [];
    const materials = (await db.query<{id: string; kind: string; label: string | null; required: boolean; status: string; position: number; ref_type: string | null; ref_id: string | null; note_id: string | null}>(
      `SELECT id,kind,label,required,status,position,ref_type,ref_id,note_id FROM application_materials WHERE ${applicationChild} AND application_id=$2 ORDER BY position,id`, [input.project_id, input.application_id, row.user_id])).rows;
    const ids = materials.map(m => m.id);
    const reviews = ids.length ? (await db.query<{id: string; material_id: string; note_id: string; note_version: number; reviewed_at: Date}>(
      `SELECT id,material_id,note_id,note_version,reviewed_at FROM application_material_reviews WHERE ${applicationChild} AND material_id=ANY($2::text[]) ORDER BY reviewed_at DESC,id DESC`, [input.project_id, ids, row.user_id])).rows : [];
    const sources = ids.length ? (await db.query<{id: string; material_id: string; note_id: string; note_version: number}>(
      `SELECT id,material_id,note_id,note_version FROM application_material_sources WHERE ${applicationChild} AND material_id=ANY($2::text[]) ORDER BY created_at,id`, [input.project_id, ids, row.user_id])).rows : [];
    const generations = ids.length && !ctx.applicationRead!.projectOnly ? (await db.query<GenerationDbRow>(`SELECT * FROM (SELECT g.*,row_number() OVER (PARTITION BY material_id ORDER BY created_at DESC,id DESC) AS n
      FROM application_material_generations g WHERE ${PERSONAL_DRAFT} AND user_id=$3 AND material_id=ANY($2::text[])) x WHERE n<=5 ORDER BY created_at DESC,id DESC`, [input.project_id, ids, row.user_id])).rows : [];
    // Each Note's title and current version, resolved once for every current reader through the core Notes gate.
    const notes = new Map<string, {title: string | null; current_version: number} | null>();
    const note = async (noteId: string) => {
      if (!notes.has(noteId)) {
        const read = await core!.notes!.read({note_id: noteId});
        notes.set(noteId, read ? {title: read.title, current_version: read.current_version} : null);
      }
      const seen = notes.get(noteId);
      return {note_id: noteId, title: seen?.title ?? null, current_version: seen?.current_version ?? null, available: !!seen};
    };
    const out = [];
    for (const m of materials) {
      let reference = null;
      if (m.ref_type && m.ref_id) {
        // Resolved for every current reader through the core read gate; an unreadable object shows no title.
        const resolved = await core!.references!.resolve({type: m.ref_type as 'artifact' | 'task', id: m.ref_id});
        if (resolved || callerOwnsRecord) reference = {type: m.ref_type, id: m.ref_id, title: resolved?.title ?? null, available: !!resolved};
      }
      const materialSources = [];
      for (const source of sources.filter(x => x.material_id === m.id)) {
        const resolved = await note(source.note_id);
        if (!resolved.available && !callerOwnsRecord) continue;
        materialSources.push({id: source.id, ...resolved, note_version: source.note_version, updated: resolved.current_version !== null && resolved.current_version > source.note_version});
      }
      const materialReviews = [];
      for (const review of reviews.filter(r => r.material_id === m.id)) {
        if (!callerOwnsRecord && !(await note(review.note_id)).available) continue;
        materialReviews.push({id: review.id, note_id: review.note_id, note_version: review.note_version, reviewed_at: iso(review.reviewed_at)});
      }
      const linkedNote = m.note_id ? await note(m.note_id) : null;
      out.push({
        id: m.id, kind: m.kind, label: m.label, required: m.required, status: m.status, position: m.position, reference,
        note: linkedNote?.available || callerOwnsRecord ? linkedNote : null,
        reviews: materialReviews,
        sources: materialSources,
        generations: generations.filter(g => g.material_id === m.id).map(g => ({id: g.id, requirements: g.requirements, created_at: iso(g.created_at), applied: appliedOut(g)})),
      });
    }
    // Both sides of the funding links, read as the same records the lists show (archived ones included).
    const includeOwnership = ctx.actor.principal.kind === 'user';
    const linked = async (ids: string[]) => ids.length ? sortRows((await applicationRows(ctx, input.project_id, 'AND a.id=ANY($3::text[])', [ids])).rows).map(row => applicationOut(row, includeOwnership)) : [];
    const task = row.outreach_task_id
      ? await core!.references!.resolve({type: 'task', id: row.outreach_task_id, includeTaskStatus: true})
      : null;
    return {
      application: {...applicationOut(row, includeOwnership), notes: row.notes, created_at: iso(row.created_at)},
      items: applicationItems, materials: out, history: await applicationHistory(ctx, input.project_id, row.id),
      ...(row.opportunity_snapshot ? {outreach: {
        opportunity: row.opportunity_snapshot,
        current_opportunity: row.current_opportunity,
        task: task?.status ? {id: task.id, title: task.title, status: task.status} : null,
      }} : {}),
      funding: await linked(row.funding_ids), applies_to: await linked(row.applies_to),
    };
  },
  async 'application.summary'(input, ctx) {
    const result = await applicationRows(ctx, input.project_id, input.include_overview ? '' : 'AND a.archived_at IS NULL', []);
    const {items} = result;
    const all = result.rows.filter(row => !row.archived);
    const rows = all.filter(r => r.track !== 'funding'), funding = all.filter(r => r.track === 'funding');
    const byStatus: Record<string, number> = {};
    for (const r of rows) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    const isOpen = (r: ApplicationDbRow) => !CLOSED_STATUSES.includes(r.status as never);
    const open = rows.filter(isOpen);
    const upcoming = all.flatMap(({id, track, institution, program}) => (items.get(id) ?? []).filter(datedUpcoming)
      .map(item => ({...asDeadline(item), application_id: id, track, institution, program})))
      .sort((a,b) => orderDates(a,b) || a.institution.localeCompare(b.institution)).slice(0, 5);
    const overview = input.include_overview ? {records: result.rows.map(row => ({
      id: row.id, revision: row.revision, track: row.track, institution: row.institution, program: row.program, status: row.status,
      submission: row.submission, archived: row.archived, items: items.get(row.id) ?? [], pending_materials: row.pending_materials,
      opportunity_closed: row.current_opportunity?.verification?.status?.state === 'closed',
    }))} : undefined;
    return {
      total: rows.length, open: open.length, by_status: byStatus,
      materials: {done: open.reduce((n, r) => n + r.materials_done, 0), total: open.reduce((n, r) => n + r.materials_total, 0)},
      funding: {total: funding.length, open: funding.filter(isOpen).length},
      upcoming, recent_changes: await applicationHistory(ctx, input.project_id),
      ...(overview && {overview}),
    };
  },
  async 'application.create'(input, ctx) {
    const funding = input.track === 'funding';
    // A funding record says how it is decided; a program application has no such mode and applies to nothing.
    if (funding && !input.submission) throw refuse('invalid', 'submission_required');
    if (!funding && (input.submission || input.applies_to?.length)) throw refuse('invalid', 'funding_only');
    const targets = [...new Set(input.applies_to ?? [])];
    await lockFundingLink(ctx.db, input.project_id, null, targets, true);
    const applicationId = randomUUID();
    // The initial status is no observed fact: it carries no instant, so mail received before the record existed still applies (ADR 0034).
    await ctx.db.query(`INSERT INTO applications(space_id,user_id,project_id,id,track,institution,program,department,intake,submission,status,notes,source_label,source_url,project_shared,status_changed_at)
      VALUES(current_setting('rainver.space_id'),current_setting('rainver.user_id'),$1,$2,$3,$4,$5,$6,$7,$11,'planning',$8,$9,$10,true,to_timestamp(0))`,
    [input.project_id, applicationId, input.track, input.institution, input.program, input.department ?? null, input.intake ?? null, input.notes ?? null, input.source?.label ?? null, input.source?.url ?? null, funding ? input.submission : null]);
    const application = {id: applicationId, user_id: ctx.actor.on_behalf_of_user_id!, institution: input.institution, program: input.program,
      track: input.track, submission: input.submission ?? null, status: 'planning', project_shared: true};
    await seedSubmission(ctx.db, input.project_id, application);
    await insertFundingLinks(ctx.db, input.project_id, applicationId, application.user_id, targets);
    const taskIds: string[] = [];
    for (const d of input.items ?? []) {
      const created = await createItem(ctx, input.project_id, application, {...d, createTask: input.create_tasks ?? false});
      if (created.task_id) taskIds.push(created.task_id);
    }
    // Considered automatically: nothing is submitted, so no checklist.
    if (input.checklist === 'track_default' && input.submission !== 'automatic') for (const m of TRACK_CONFIG[input.track as ApplicationTrack].materials) await insertMaterial(ctx.db, input.project_id, application, m);
    return {application_id: applicationId, revision: 1, task_ids: taskIds};
  },
  async 'application.share'(input, {db}) {
    const ids = [...new Set(input.application_ids)];
    const owned = (await db.query<{id: string}>(
      `SELECT id FROM applications WHERE ${OWN} AND id=ANY($2::text[]) ORDER BY id FOR UPDATE`,
      [input.project_id, ids],
    )).rows;
    if (owned.length !== ids.length) throw refuse('invalid', 'application_not_found');
    await db.query(`UPDATE applications SET project_shared=true, revision=revision+1, updated_at=now()
      WHERE ${OWN} AND id=ANY($2::text[]) AND NOT project_shared`, [input.project_id, ids]);
    return {application_ids: ids};
  },
  async 'application.update'(input, {db}) {
    const current = (await db.query<{revision: number; user_id: string; archived: boolean; track: string; submission: string | null; submitted: boolean}>(`SELECT revision,user_id,archived_at IS NOT NULL AS archived,track,submission,submission_recorded_at IS NOT NULL AS submitted FROM applications WHERE ${EDITABLE} AND id=$2 FOR UPDATE`, [input.project_id, input.application_id])).rows[0];
    if (!current) throw refuse('invalid', 'application_not_found');
    if (current.revision !== input.revision) throw refuse('conflict', 'revision_conflict');
    if (input.submission !== undefined && current.track !== 'funding') throw refuse('invalid', 'funding_only');
    // Switching to automatic consideration: a checklist would no longer be submitted, so it must be removed first.
    if (input.submission === 'automatic' && current.submission !== 'automatic') {
      // A confirmed submission or an ambiguous pre-0004 history blocks this switch. This row
      // lock also serializes with approval, and the CHECK constraint enforces the guard in SQL.
      if (current.submitted) throw refuse('conflict', 'submission_recorded');
      const materials = (await db.query<{n: number}>(`SELECT count(*)::int AS n FROM application_materials WHERE ${applicationChild} AND application_id=$2`, [input.project_id, input.application_id, current.user_id])).rows[0]!.n;
      if (materials) throw refuse('conflict', 'checklist_not_empty');
    }
    // An archived application is read-only: only archive state itself changes (restore first, then edit).
    if (current.archived && APPLICATION_DETAIL_FIELDS.some(field => input[field] !== undefined)) throw refuse('conflict', 'application_archived');
    const source = input.source === undefined ? {} : {source_label: input.source?.label ?? null, source_url: input.source?.url ?? null};
    const {sets, values} = patchSet({...input, ...source}, {institution: 'institution', program: 'program', department: 'department', intake: 'intake', notes: 'notes', source_label: 'source_label', source_url: 'source_url', submission: 'submission'}, 3);
    if (input.archived !== undefined) sets.push(input.archived ? 'archived_at=coalesce(archived_at,now())' : 'archived_at=NULL');
    const row = (await db.query<{revision: number}>(`UPDATE applications SET ${[...sets, 'revision=revision+1', 'updated_at=now()'].join(',')} WHERE ${EDITABLE} AND id=$2 RETURNING revision`,
      [input.project_id, input.application_id, ...values])).rows[0]!;
    if (input.submission === 'separate' && current.submission === 'automatic') {
      await db.query(`UPDATE application_items SET state='action',revision=revision+1,updated_at=now()
        WHERE ${applicationChild} AND application_id=$2 AND identity_key='submission' AND state='waiting'`,
      [input.project_id, input.application_id, current.user_id]);
    }
    return {application_id: input.application_id, revision: row.revision};
  },
  'application.update_status': (input, ctx) => setStatus(ctx, input),
  'application.record_submission': (input, ctx) => setStatus(ctx, {...input, status: 'submitted', result_note: input.evidence}, true),
  // Never executed directly: P1 turns a call into a pending Proposal; the applier below runs on approval.
  'application.propose_status': (input, ctx) => setStatus(ctx, input),
  async 'funding.link'(input, {db}) {
    const locked = await lockFundingLink(db, input.project_id, input.funding_id, [input.application_id], true);
    if ((await insertFundingLinks(db, input.project_id, input.funding_id, locked.get(input.funding_id)!.user_id, [input.application_id])).length) await touch(db, input.project_id, input.funding_id);
    return {funding_id: input.funding_id, application_id: input.application_id};
  },
  async 'funding.unlink'(input, {db}) {
    await lockFundingLink(db, input.project_id, input.funding_id, [input.application_id], false);
    const row = (await db.query(`DELETE FROM application_funding_links WHERE ${PROJECT} AND funding_id=$2 AND application_id=$3 RETURNING funding_id`, [input.project_id, input.funding_id, input.application_id])).rows[0];
    if (!row) throw refuse('invalid', 'link_not_found');
    for (const id of [input.funding_id, input.application_id]) await touch(db, input.project_id, id);
    return {funding_id: input.funding_id, application_id: input.application_id};
  },
  async 'item.create'(input, ctx) {
    const app = await lockApplication(ctx.db, input.project_id, input.application_id);
    if (input.expected_revision !== undefined && (app.revision !== input.expected_revision || app.archived))
      throw refuse('conflict','revision_conflict');
    if (!input.due_on && !input.evidence) throw refuse('invalid', 'item_evidence_required');
    if (ctx.actor.principal.kind !== 'user' && (input.evidence || input.material_id || input.waiting !== undefined))
      throw refuse('conflict', 'item_person_required');
    const {changed, ...out} = await createItem(ctx, input.project_id, app, {
      ...input, createTask: input.create_task ?? !!input.evidence,
    });
    if (changed) await touch(ctx.db, input.project_id, app.id);
    return out;
  },
  async 'item.update'(input, ctx) {
    const app = await lockApplication(ctx.db, input.project_id, input.application_id);
    const row = await lockItem(ctx.db, input.project_id, app.id, input.item_id);
    if (row.revision !== input.expected_revision) throw refuse('conflict', 'revision_conflict');
    const out = await updateItem(ctx, input.project_id, app, row, input);
    await touch(ctx.db, input.project_id, app.id);
    return out;
  },
  async 'item.confirm_attendance'(input, {db}) {
    const app = await lockApplication(db, input.project_id, input.application_id);
    const row = await lockItem(db, input.project_id, app.id, input.item_id);
    if (row.revision !== input.expected_revision) throw refuse('conflict', 'revision_conflict');
    if (row.duplicate_of || !isMeetingKind(row.kind) || row.due_on !== input.due_on ||
        (row.state !== 'event' && !row.attended)) throw refuse('conflict', 'attendance_date_changed');
    if (row.attended) return {item_id: row.id, revision: row.revision};
    const updated = await db.query<{revision: number}>(`UPDATE application_items
      SET attended=true,revision=revision+1,updated_at=now()
      WHERE ${applicationChildScope('application_items')} AND application_id=$2 AND id=$3
        AND due_on<(now() AT TIME ZONE 'UTC')::date RETURNING revision`, [input.project_id, app.id, row.id]);
    if (!updated.rows.length) throw refuse('conflict', 'attendance_date_changed');
    await touch(db, input.project_id, app.id);
    return {item_id: row.id, revision: updated.rows[0].revision};
  },
  async 'material.add'(input, {db}) {
    const app = await lockApplication(db, input.project_id, input.application_id);
    if (app.submission === 'automatic') throw refuse('conflict', 'no_submission');
    const materialId = await insertMaterial(db, input.project_id, app, input);
    await touch(db, input.project_id, app.id);
    return {material_id: materialId};
  },
  async 'material.update'(input, {db, core}) {
    await lockMaterialApplication(db, input.project_id, input.material_id, 'material_not_found');
    // Saved only when the object exists, the caller reads it and it belongs to this Project; reads recheck it later.
    if (input.reference && !(await core!.references!.verify(input.reference))) throw refuse('invalid', 'reference_unavailable');
    const ref = input.reference === undefined ? {} : {ref_type: input.reference?.type ?? null, ref_id: input.reference?.id ?? null};
    const {sets, values} = patchSet({...input, ...ref}, {label: 'label', required: 'required', status: 'status', ref_type: 'ref_type', ref_id: 'ref_id'}, 3);
    const row = (await db.query<{application_id: string}>(`UPDATE application_materials SET ${[...sets, 'updated_at=now()'].join(',')} WHERE ${applicationChildScope('application_materials')} AND id=$2 RETURNING application_id`,
      [input.project_id, input.material_id, ...values])).rows[0];
    if (!row) throw refuse('invalid', 'material_not_found');
    await touch(db, input.project_id, row.application_id);
    return {material_id: input.material_id};
  },
  async 'material.remove'(input, {db}) {
    await lockMaterialApplication(db, input.project_id, input.material_id, 'material_not_found');
    const row = (await db.query<{application_id: string}>(`DELETE FROM application_materials WHERE ${applicationChildScope('application_materials')} AND id=$2 RETURNING application_id`, [input.project_id, input.material_id])).rows[0];
    if (!row) throw refuse('invalid', 'material_not_found');
    await touch(db, input.project_id, row.application_id);
    return {material_id: input.material_id};
  },
  async 'material.link_note'(input, {db, core}) {
    await lockMaterialApplication(db, input.project_id, input.material_id, 'material_not_found');
    // Saved only for an active Note the readers read whose Project closure stays in this Project; reads recheck it.
    const verified = input.note_id ? await core!.notes!.verify({note_id: input.note_id}) : null;
    if (input.note_id && !verified) throw refuse('invalid', 'note_unavailable');
    const row = (await db.query<{application_id: string}>(`UPDATE application_materials SET note_id=$3,updated_at=now() WHERE ${applicationChildScope('application_materials')} AND id=$2 RETURNING application_id`,
      [input.project_id, input.material_id, input.note_id])).rows[0];
    if (!row) throw refuse('invalid', 'material_not_found');
    await touch(db, input.project_id, row.application_id);
    return {material_id: input.material_id, note_id: input.note_id, current_version: verified?.current_version ?? null};
  },
  async 'material.add_source'(input, {db, core}) {
    const app = await lockMaterialApplication(db, input.project_id, input.material_id, 'material_not_found');
    // `version` given: that revision must exist. Absent: the Note's current version is pinned.
    const verified = await core!.notes!.verify({note_id: input.note_id, ...(input.note_version ? {version: input.note_version} : {})});
    if (!verified) throw refuse('invalid', 'note_unavailable');
    const version = input.note_version ?? verified.current_version;
    const count = (await db.query<{n: number; existing: string | null}>(`SELECT count(*)::int AS n,max(id) FILTER (WHERE note_id=$4) AS existing FROM application_material_sources WHERE ${applicationChild} AND material_id=$2`,
      [input.project_id, input.material_id, app.user_id, input.note_id])).rows[0]!;
    if (!count.existing && count.n >= MATERIAL_SOURCES_MAX) throw refuse('conflict', 'source_limit');
    const sourceId = count.existing ?? randomUUID();
    await db.query(`INSERT INTO application_material_sources(space_id,user_id,project_id,id,material_id,note_id,note_version)
      VALUES(${SPACE},$6,$1,$2,$3,$4,$5)
      ON CONFLICT (space_id,user_id,project_id,material_id,note_id) DO UPDATE SET note_version=EXCLUDED.note_version,updated_at=now()`,
    [input.project_id, sourceId, input.material_id, input.note_id, version, app.user_id]);
    await touch(db, input.project_id, app.id);
    return {source_id: sourceId, note_id: input.note_id, note_version: version};
  },
  async 'material.remove_source'(input, {db}) {
    const seen = (await db.query<{material_id: string; user_id: string}>(`SELECT material_id,user_id FROM application_material_sources WHERE ${PROJECT} AND id=$2`, [input.project_id, input.source_id])).rows[0];
    if (!seen) throw refuse('invalid', 'source_not_found');
    const app = await lockMaterialApplication(db, input.project_id, seen.material_id, 'source_not_found');
    if (seen.user_id !== app.user_id) throw refuse('invalid', 'source_not_found');
    const row = (await db.query(`DELETE FROM application_material_sources WHERE ${applicationChild} AND id=$2 RETURNING id`, [input.project_id, input.source_id, app.user_id])).rows[0];
    if (!row) throw refuse('invalid', 'source_not_found');
    await touch(db, input.project_id, app.id);
    return {source_id: input.source_id};
  },
  async 'material.mark_reviewed'(input, {db, core}) {
    const app = await lockMaterialApplication(db, input.project_id, input.material_id, 'material_not_found');
    const material = (await db.query<{application_id: string; note_id: string | null}>(`SELECT application_id,note_id FROM application_materials WHERE ${applicationChildScope('application_materials')} AND id=$2 FOR UPDATE`, [input.project_id, input.material_id])).rows[0];
    if (!material) throw refuse('invalid', 'material_not_found');
    if (!material.note_id) throw refuse('conflict', 'note_not_linked');
    // The person confirms the Note and version they saw; a relink since (another tab, another device) is refused, never recorded against the new Note.
    if (material.note_id !== input.note_id) throw refuse('conflict', 'note_relinked');
    if (!await core!.notes!.verify({note_id: material.note_id, version: input.note_version})) throw refuse('invalid', 'note_unavailable');
    // Recording the same version again keeps the first record.
    const existing = (await db.query<{id: string}>(`SELECT id FROM application_material_reviews WHERE ${applicationChild} AND material_id=$2 AND note_id=$4 AND note_version=$5`,
      [input.project_id, input.material_id, app.user_id, material.note_id, input.note_version])).rows[0];
    const reviewId = existing?.id ?? randomUUID();
    if (!existing) {
      await db.query(`INSERT INTO application_material_reviews(space_id,user_id,project_id,id,material_id,note_id,note_version)
        VALUES(${SPACE},$6,$1,$2,$3,$4,$5)`, [input.project_id, reviewId, input.material_id, material.note_id, input.note_version, app.user_id]);
      await touch(db, input.project_id, material.application_id);
    }
    return {review_id: reviewId, note_id: material.note_id, note_version: input.note_version};
  },
  async 'material.read_note'(input, {db, core}) {
    // Only a Note this material links, reviewed or draws on: the package is no general Note reader.
    const linked = (await db.query(`SELECT 1 FROM application_materials m JOIN applications a USING (space_id,user_id,project_id)
      WHERE m.space_id=${SPACE} AND m.project_id=$1 AND m.id=$2 AND a.id=m.application_id AND ${applicationAccess('a', false)}
      AND (m.note_id=$3
        OR EXISTS (SELECT 1 FROM application_material_reviews r WHERE r.space_id=m.space_id AND r.user_id=m.user_id AND r.project_id=m.project_id AND r.material_id=m.id AND r.note_id=$3)
        OR EXISTS (SELECT 1 FROM application_material_sources s WHERE s.space_id=m.space_id AND s.user_id=m.user_id AND s.project_id=m.project_id AND s.material_id=m.id AND s.note_id=$3))`,
    [input.project_id, input.material_id, input.note_id])).rows[0];
    if (!linked) throw refuse('invalid', 'note_not_linked');
    const read = await core!.notes!.read({note_id: input.note_id, ...(input.version ? {version: input.version} : {}), body: true});
    if (!read) throw refuse('invalid', 'note_unavailable');
    return read;
  },
  async 'material.generate'(input, {db, core, actor}) {
    const app = await lockMaterialApplication(db, input.project_id, input.material_id, 'material_not_found');
    const material = (await db.query<{kind: string; label: string | null; note_id: string | null}>(`SELECT kind,label,note_id FROM application_materials WHERE ${applicationChildScope('application_materials')} AND id=$2 FOR UPDATE`,
      [input.project_id, input.material_id])).rows[0]!;
    const pinned = (await db.query<{id: string; note_id: string; note_version: number}>(`SELECT id,note_id,note_version FROM application_material_sources WHERE ${applicationChild} AND material_id=$2 ORDER BY created_at,id`,
      [input.project_id, input.material_id, app.user_id])).rows;
    const chosen = [];
    for (const source of pinned) {
      if (input.source_ids && !input.source_ids.includes(source.id)) continue;
      if (app.user_id !== actor.on_behalf_of_user_id &&
          !await core!.notes!.verify({note_id: source.note_id, version: source.note_version})) continue;
      chosen.push(source);
    }
    if (input.source_ids && chosen.length !== new Set(input.source_ids).size) throw refuse('invalid', 'source_not_found');
    // The linked Note at its current version, which an apply to it must still find.
    let base: {note_id: string; version: number} | null = null;
    if (material.note_id) {
      const verified = await core!.notes!.verify({note_id: material.note_id});
      if (verified) base = {note_id: material.note_id, version: verified.current_version};
    }
    const includeLinked = input.include_linked ?? !!base;
    if (includeLinked && !base) throw refuse('conflict', material.note_id ? 'note_unavailable' : 'note_not_linked');
    // Revising the linked Note means its current version: a pinned source of the same Note
    // yields to it, so the model is given exactly the version a save to it is checked against.
    const linked = includeLinked ? base : null;
    const inputs = [...chosen.filter(p => p.note_id !== linked?.note_id).map(p => ({note_id: p.note_id, version: p.note_version})), ...(linked ? [linked] : [])];
    if (!inputs.length) throw refuse('invalid', 'no_inputs');
    const instruction = draftInstruction(app, material, input, includeLinked ? base : null);
    const started = await core!.drafts!.start({project_id: input.project_id, inputs, instruction, provider_id: input.model_provider_id ?? null, model: input.model ?? null});
    if (started.outcome !== 'queued') throw refuse('conflict', {busy: 'generation_busy', provider_unavailable: 'provider_unavailable', egress_denied: 'note_egress_denied', unavailable: 'note_unavailable'}[started.outcome]);
    const generationId = randomUUID();
    await db.query(`INSERT INTO application_material_generations(space_id,user_id,project_id,id,material_id,run_id,requirements,length_words,emphasis,base_note_id,base_version,requested_by_user_id)
      VALUES(${SPACE},$10,$1,$2,$3,$4,$5,$6,$7,$8,$9,${PERSON})`,
    [input.project_id, generationId, input.material_id, started.run_id, input.requirements, input.length_words ?? null, input.emphasis ?? null, base?.note_id ?? null, base?.version ?? null, app.user_id]);
    await touch(db, input.project_id, app.id);
    return {generation_id: generationId, run_id: started.run_id};
  },
  async 'material.get_generation'(input, {db, core}) {
    const g = (await db.query<GenerationDbRow>(`SELECT * FROM application_material_generations WHERE ${PERSONAL_DRAFT} AND id=$2`, [input.project_id, input.generation_id])).rows[0];
    if (!g) throw refuse('invalid', 'generation_not_found');
    const draft = await core!.drafts!.read({run_id: g.run_id});
    if (!draft) throw refuse('invalid', 'generation_not_found');
    const current = new Map<string, {title: string | null; current_version: number} | null>();
    const note = async (noteId: string) => {
      if (!current.has(noteId)) {
        const read = await core!.notes!.read({note_id: noteId});
        current.set(noteId, read ? {title: read.title, current_version: read.current_version} : null);
      }
      const seen = current.get(noteId);
      return {note_id: noteId, title: seen?.title ?? null, current_version: seen?.current_version ?? null, available: !!seen};
    };
    const used = new Set(draft.sources_used.map(s => `${s.note_id}@${s.version}`));
    const sources = [];
    for (const ref of draft.inputs) {
      const resolved = await note(ref.note_id);
      sources.push({...resolved, note_version: ref.version, used: used.has(`${ref.note_id}@${ref.version}`), updated: resolved.current_version !== null && resolved.current_version > ref.version});
    }
    let base = null;
    if (g.base_note_id && g.base_version) {
      const resolved = await note(g.base_note_id);
      base = {...resolved, note_version: g.base_version, changed: resolved.current_version !== g.base_version};
    }
    return {
      generation_id: g.id, material_id: g.material_id, requirements: g.requirements, length_words: g.length_words, emphasis: g.emphasis, created_at: iso(g.created_at),
      status: draft.status, error_code: draft.error_code, draft: draft.draft, verify: draft.verify, sources, base, applied: appliedOut(g), save_new: draft.save_new,
    };
  },
  async 'material.apply_generation'(input, {db, core}) {
    const g = (await db.query<GenerationDbRow>(`SELECT * FROM application_material_generations WHERE ${PERSONAL_DRAFT} AND id=$2`, [input.project_id, input.generation_id])).rows[0];
    if (!g) throw refuse('invalid', 'generation_not_found');
    const app = await lockMaterialApplication(db, input.project_id, g.material_id, 'generation_not_found');
    const material = (await db.query<{kind: string; label: string | null; note_id: string | null}>(`SELECT kind,label,note_id FROM application_materials WHERE ${applicationChildScope('application_materials')} AND id=$2 FOR UPDATE`,
      [input.project_id, g.material_id])).rows[0]!;
    // Written once: a second apply (or a concurrent one, serialized here) is refused.
    const locked = (await db.query<GenerationDbRow>(`SELECT * FROM application_material_generations WHERE ${PERSONAL_DRAFT} AND id=$2 FOR UPDATE`, [input.project_id, g.id])).rows[0]!;
    if (locked.applied_note_id) throw refuse('conflict', 'generation_applied');
    let target: {note_id: string | null; expect_version: number | null};
    if (input.target === 'linked') {
      // Only the Note the material linked when the draft was started, still at that version.
      if (!locked.base_note_id || !locked.base_version || material.note_id !== locked.base_note_id) throw refuse('conflict', 'note_changed');
      target = {note_id: locked.base_note_id, expect_version: locked.base_version};
    } else target = {note_id: null, expect_version: null};
    const title = input.title ?? `${material.label ?? MATERIAL_TITLE[material.kind] ?? 'Material'} — ${app.institution}`;
    const written = await core!.drafts!.apply({run_id: locked.run_id, ...target, title});
    if (written.outcome !== 'written') {
      throw refuse('conflict', {conflict: 'note_changed', not_private: 'note_not_private', not_ready: 'generation_not_ready', unavailable: 'note_unavailable', placement_unavailable: 'note_placement_unavailable'}[written.outcome]);
    }
    await db.query(`UPDATE application_material_generations SET applied_note_id=$3,applied_version=$4,applied_at=now(),updated_at=now() WHERE ${PERSONAL_DRAFT} AND id=$2`,
      [input.project_id, g.id, written.note_id, written.version]);
    if (material.note_id !== written.note_id) await db.query(`UPDATE application_materials SET note_id=$3,updated_at=now() WHERE ${applicationChildScope('application_materials')} AND id=$2`, [input.project_id, g.material_id, written.note_id]);
    await touch(db, input.project_id, app.id);
    return {generation_id: g.id, note_id: written.note_id, note_version: written.version};
  },
  async 'library.list'(input, {db, core, applicationRead}) {
    const projectOnly = applicationRead!.projectOnly;
    const items = (await db.query<{id: string; owned_by_caller: boolean; note_id: string; kind: string; label: string | null; created_at: Date}>(
      `SELECT id,user_id=${PERSON} AS owned_by_caller,note_id,kind,label,created_at FROM application_library_items
        WHERE ${projectOnly ? `${PROJECT} AND project_shared` : EDITABLE} ORDER BY kind,created_at,id`, [input.project_id])).rows;
    const noteIds = items.map(i => i.note_id);
    // Every material of the person in this Project that draws on (source) or is written in (linked) a library Note.
    const uses = (await db.query<{note_id: string; material_id: string; application_id: string; track: string; institution: string; program: string; archived: boolean;
      material_kind: string; material_label: string | null; relation: 'source' | 'linked'; note_version: number | null}>(
      `SELECT s.note_id,m.id AS material_id,a.id AS application_id,a.track,a.institution,a.program,a.archived_at IS NOT NULL AS archived,m.kind AS material_kind,m.label AS material_label,
          'source' AS relation,s.note_version
        FROM application_material_sources s
        JOIN application_materials m ON m.space_id=s.space_id AND m.user_id=s.user_id AND m.project_id=s.project_id AND m.id=s.material_id
        JOIN applications a ON a.space_id=m.space_id AND a.user_id=m.user_id AND a.project_id=m.project_id AND a.id=m.application_id
        WHERE s.space_id=${SPACE} AND s.project_id=$1 AND ${applicationAccess('a', projectOnly)} AND s.note_id=ANY($2::text[])
      UNION ALL
      SELECT m.note_id,m.id,a.id,a.track,a.institution,a.program,a.archived_at IS NOT NULL,m.kind,m.label,'linked',
          (SELECT max(r.note_version) FROM application_material_reviews r WHERE r.space_id=m.space_id AND r.user_id=m.user_id AND r.project_id=m.project_id AND r.material_id=m.id AND r.note_id=m.note_id)
        FROM application_materials m
        JOIN applications a ON a.space_id=m.space_id AND a.user_id=m.user_id AND a.project_id=m.project_id AND a.id=m.application_id
        WHERE m.space_id=${SPACE} AND m.project_id=$1 AND ${applicationAccess('a', projectOnly)} AND m.note_id=ANY($2::text[])
      ORDER BY 7,5,6,2`, [input.project_id, noteIds])).rows;
    const out = [];
    for (const item of items) {
      // Title and current version through the core Notes gate for every current reader.
      const read = await core!.notes!.read({note_id: item.note_id});
      if (!read && (projectOnly || !item.owned_by_caller)) continue;
      const current = read?.current_version ?? null;
      out.push({
        id: item.id, kind: item.kind, label: item.label, created_at: iso(item.created_at),
        note: {note_id: item.note_id, title: read?.title ?? null, current_version: current, available: !!read},
        uses: read ? uses.filter(u => u.note_id === item.note_id).map(({note_id: _note, ...u}) => ({...u, updated: current !== null && (u.note_version === null ? u.relation === 'linked' : current > u.note_version)})) : [],
      });
    }
    applicationRead!.record(out.map(item => item.id));
    applicationRead!.recordRelatedApplications?.(out.flatMap(item => item.uses.map(use => use.application_id)));
    return {items: out};
  },
  async 'library.add'(input, {db, core}) {
    // Only an active Note the readers read whose Project closure stays in this Project, as for linking it to a material.
    const verified = await core!.notes!.verify({note_id: input.note_id});
    if (!verified) throw refuse('invalid', 'note_unavailable');
    const count = (await db.query<{n: number; existing: string | null}>(`SELECT count(*)::int AS n,max(id) FILTER (WHERE note_id=$2) AS existing FROM application_library_items WHERE ${EDITABLE}`,
      [input.project_id, input.note_id])).rows[0]!;
    if (count.existing) throw refuse('conflict', 'library_note_exists');
    if (count.n >= LIBRARY_MAX) throw refuse('conflict', 'library_limit');
    const itemId = randomUUID();
    const row = (await db.query(`INSERT INTO application_library_items(space_id,user_id,project_id,id,note_id,kind,label,project_shared)
      VALUES(${SPACE},${PERSON},$1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id`, [input.project_id, itemId, input.note_id, input.kind, input.label ?? null, verified.project_shared ?? false])).rows[0];
    if (!row) throw refuse('conflict', 'library_note_exists');
    return {item_id: itemId, note_id: input.note_id, current_version: verified.current_version};
  },
  async 'library.update'(input, {db, core}) {
    await assertLibraryItem(db, core!, input.project_id, input.item_id);
    const {sets, values} = patchSet(input, {kind: 'kind', label: 'label'}, 3);
    const row = (await db.query(`UPDATE application_library_items SET ${[...sets, 'updated_at=now()'].join(',')} WHERE ${EDITABLE} AND id=$2 RETURNING id`, [input.project_id, input.item_id, ...values])).rows[0];
    if (!row) throw refuse('invalid', 'library_item_not_found');
    return {item_id: input.item_id};
  },
  async 'library.remove'(input, {db, core}) {
    await assertLibraryItem(db, core!, input.project_id, input.item_id);
    const row = (await db.query(`DELETE FROM application_library_items WHERE ${EDITABLE} AND id=$2 RETURNING id`, [input.project_id, input.item_id])).rows[0];
    if (!row) throw refuse('invalid', 'library_item_not_found');
    return {item_id: input.item_id};
  },
  async 'contact.list'(input, {db, applicationRead}) {
    const rows = (await db.query<{id: string; application_ids: string[]; name: string; role: string; email: string | null; affiliation: string | null; note: string | null; events: number;
      last_event: {occurred_on: string; channel: string; direction: string; response: string; next_step: string | null} | null}>(
      `SELECT c.id,
        ARRAY(SELECT l.application_id FROM application_contact_links l WHERE l.space_id=c.space_id AND l.user_id=c.user_id AND l.project_id=c.project_id AND l.contact_id=c.id
          ORDER BY l.created_at,l.application_id) AS application_ids,
        c.name,c.role,c.email,c.affiliation,c.note,
        (SELECT count(*)::int FROM application_contact_events e WHERE e.space_id=c.space_id AND e.user_id=c.user_id AND e.project_id=c.project_id AND e.contact_id=c.id) AS events,
        (SELECT jsonb_build_object('occurred_on',${day('e.occurred_on')},'channel',e.channel,'direction',e.direction,'response',e.response,'next_step',e.next_step)
          FROM application_contact_events e WHERE e.space_id=c.space_id AND e.user_id=c.user_id AND e.project_id=c.project_id AND e.contact_id=c.id
            AND NOT ${automaticReplyEvent}
          ORDER BY e.occurred_on DESC,e.created_at DESC,e.id DESC LIMIT 1) AS last_event
      FROM application_contacts c WHERE c.space_id=${SPACE} AND c.project_id=$1
        AND (c.project_shared OR ($3 AND c.user_id=${PERSON}))
        AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM application_contact_links l WHERE l.space_id=c.space_id AND l.user_id=c.user_id AND l.project_id=c.project_id AND l.contact_id=c.id AND l.application_id=$2))
      ORDER BY c.name,c.id`, [input.project_id, input.application_id ?? null, !applicationRead!.projectOnly])).rows;
    applicationRead!.record(rows.map(row => row.id));
    applicationRead!.recordRelatedApplications?.(rows.flatMap(row => row.application_ids));
    return {items: rows};
  },
  async 'contact.list_events'(input, {db, applicationRead}) {
    const contact = (await db.query<{user_id: string}>(`SELECT user_id FROM application_contacts WHERE ${PROJECT} AND id=$2
      AND (project_shared OR ($3 AND user_id=${PERSON}))`, [input.project_id, input.contact_id, !applicationRead!.projectOnly])).rows[0];
    if (!contact) throw refuse('invalid', 'contact_not_found');
    applicationRead!.record([input.contact_id]);
    const rows = (await db.query<{id: string; occurred_on: string; channel: string; direction: string; summary: string; response: string; next_step: string | null; created_at: Date}>(
      `SELECT id,${day('occurred_on')} AS occurred_on,channel,direction,summary,response,next_step,created_at,
        ${automaticReplyEvent} AS automatic_reply FROM application_contact_events e
        WHERE ${applicationChild} AND contact_id=$2 ORDER BY occurred_on DESC,created_at DESC,id DESC`, [input.project_id, input.contact_id, contact.user_id])).rows;
    return {items: rows.map(r => ({...r, created_at: iso(r.created_at)}))};
  },
  async 'contact.create'(input, {db, actor}) {
    // A Project-level contact has no application; each linked application must be active (archived is read-only).
    const targets = [...new Set(input.application_ids ?? [])];
    const locked = await lockApplications(db, input.project_id, targets, new Set(targets));
    const projectShared = [...locked.values()].every(app => app.project_shared);
    return {contact_id: await insertContact(db, actor.on_behalf_of_user_id!, input, targets, projectShared)};
  },
  async 'contact.update'(input, {db}) {
    // A contact whose every application is archived is read-only, except replacing its links so that
    // it is Project-level or involves an active application; a newly linked application must be active.
    const target = input.application_ids === undefined ? undefined : [...new Set(input.application_ids)];
    const current = await lockContact(db, input.project_id, input.contact_id, target);
    if (contactFrozen(target ?? current.links, current.archived)) throw refuse('conflict', 'application_archived');
    const {sets, values} = patchSet(input, {name: 'name', role: 'role', email: 'email', affiliation: 'affiliation', note: 'note'}, 3);
    const row = (await db.query(`UPDATE application_contacts SET ${[...sets, 'updated_at=now()'].join(',')} WHERE ${EDITABLE} AND id=$2 RETURNING id`, [input.project_id, input.contact_id, ...values])).rows[0];
    if (!row) throw refuse('invalid', 'contact_not_found');
    if (target) {
      await db.query(`DELETE FROM application_contact_links WHERE ${applicationChild} AND contact_id=$2 AND NOT (application_id=ANY($4::text[]))`, [input.project_id, input.contact_id, current.owner, target]);
      await insertContactLinks(db, input.project_id, input.contact_id, current.owner, target);
    }
    return {contact_id: input.contact_id};
  },
  'contact.merge': (input, {db}) => mergeContacts(db, input),
  async 'contact.delete'({project_id, contact_id}, {db}) {
    const contact = await lockContact(db, project_id, contact_id);
    const params = [project_id, contact_id, contact.owner];
    if (contact.links.length || (await db.query(
      `SELECT 1 FROM application_contact_events WHERE ${applicationChild} AND contact_id=$2 LIMIT 1`, params)).rows.length) {
      throw refuse('conflict', 'contact_delete_in_use');
    }
    await db.query(`DELETE FROM application_contacts WHERE ${applicationChild} AND id=$2`, params);
    return {contact_id};
  },
  async 'contact.log_event'(input, {db}) {
    const contact = await lockContact(db, input.project_id, input.contact_id);
    if (contactFrozen(contact.links, contact.archived)) throw refuse('conflict', 'application_archived');
    return {event_id: await insertContactEvent(db, contact.owner, input)};
  },
  'mail_fact.apply': (input, ctx) => applyMailFact(ctx, input),
  async 'mail_fact.list'(input, {db}) {
    // The caller's own rows only (their mailbox was the source), for applications they can still read.
    const rows = (await db.query<MailFactRow & {institution: string; program: string}>(
      `SELECT f.*,a.institution,a.program FROM application_mail_facts f JOIN applications a ON a.space_id=f.space_id AND a.project_id=f.project_id AND a.id=f.application_id
        WHERE f.space_id=${SPACE} AND f.project_id=$1 AND f.user_id=${PERSON} AND (a.project_shared OR a.user_id=${PERSON})
          AND ($2::text IS NULL OR f.application_id=$2) ORDER BY f.created_at DESC,f.id DESC LIMIT $3`,
      [input.project_id, input.application_id ?? null, input.limit ?? 20])).rows;
    return {items: rows.map(row => ({...mailFactOut(row), institution: row.institution, program: row.program}))};
  },
};

/** The application revision a decision proposal is frozen against (null when the person has no such record). */
const decisionPrecondition: NonNullable<PluginProposalOptions['preconditions']> = async (raw, {db}, phase) => {
  const input = raw as In<'application.propose_status'>;
  const row = (await db.query<{revision: number; submission: string | null}>(`SELECT revision,submission FROM applications WHERE ${EDITABLE} AND id=$2 FOR UPDATE`, [input.project_id, input.application_id])).rows[0];
  // On approval the core compares revisions first. The applier still enforces the mode.
  if (phase === 'propose' && input.status === 'submitted' && row?.submission === 'automatic') throw refuse('conflict', 'no_submission');
  return {application_revision: row?.revision ?? null};
};

/** Parses with the declared schema (defaults applied) before the handler, for actions and the proposal applier alike. */
const executor = (key: ApplicationsOperation): PluginOperationExecutor => (raw, ctx) => {
  const input = inputs[key].parse(raw);
  return withApplicationHistory(key, input, ctx, () => (handlers[key] as (input: unknown, ctx: Ctx) => Promise<unknown>)(input, ctx));
};

export function createApplicationsPlugin(): RainverPlugin {
  return {
    id: PLUGIN_ID,
    version: manifest.version,
    operationManifest: manifest,
    migrations: (manifest.migrations ?? []).map(id => ({id, sql: readFileSync(new URL(`../../migrations/${id}.sql`, import.meta.url), 'utf8')})),
    activate(ctx) {
      for (const key of Object.keys(handlers) as ApplicationsOperation[]) ctx.actions!.register(`plugin.${PLUGIN_ID}.${key}` as PluginOperationId, executor(key));
      // A decision is approved against the revision it was proposed for: any later change, including
      // another approved decision, supersedes it instead of letting an older proposal overwrite it.
      ctx.lifecycle!.proposals.register(STATUS_PROPOSAL_TYPE, executor('application.propose_status'), {preconditions: decisionPrecondition});
      return {activated: true};
    },
  };
}

export const applicationsPlugin = createApplicationsPlugin();
export default applicationsPlugin;
