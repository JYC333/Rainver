import type { WorkDocGroup } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import type { ProjectResultRelease } from "../sources/gmail/gmailProjectResults.js";
import type { HeldSource } from "./admission.js";
import { settlePlaces } from "./places.js";
import { requestUpkeep } from "./upkeepRequests.js";

/**
 * Documents written from what is one person's own, while only that person reads
 * the Project: their mail, their private notes. Nobody else is there to see
 * them, so nothing is asked; but the Project may be joined later, so each such
 * document is private to that person from the moment it is written until they
 * allow more. The ordinary read rule then keeps it from everyone who joins, in
 * every surface, with nothing to remember to check.
 *
 * What is written in a pass that read a held document is held with it: a model
 * is not asked where its words came from. A pass over records that rest on
 * nothing of anybody's never reads a held document (`consolidation.ts`), so the
 * two do not run together, and each writes only into documents of its kind.
 *
 * The lists the system keeps (00's index, a lead's guide and overview) stay
 * everybody's: a shared one names no held document, directory or group title
 * (`navigation.ts`), so nothing has to be locked for what it lists. Its owner
 * still finds what is held in Project docs and in their own handoffs.
 *
 * What a document was held for outlives it. A directory's name, goal and
 * acceptance and a group's title and grounds are kept back by the same records,
 * so none of them opens because a document is deleted, moved or renumbered:
 * only `releaseDocuments` ends a hold, on its owner's word.
 */

export type OwnSource = HeldSource & { owner_user_id: string };

const kindOf = (source: HeldSource) => source.kind === "mail" ? "mail" as const : "private" as const;

/** The sources of these documents that their owner has not released, by document. */
export async function unreleasedSources(db: Queryable, spaceId: string, noteIds: readonly string[]): Promise<Map<string, OwnSource[]>> {
  const found = new Map<string, OwnSource[]>();
  if (!noteIds.length) return found;
  const rows = (await db.query<{ note_id: string; kind: "mail" | "private"; owner_user_id: string; connection_id: string | null; grant_id: string | null }>(
    `SELECT note_id, kind, owner_user_id, connection_id, grant_id FROM project_work_doc_sources WHERE space_id=$1 AND note_id=ANY($2::varchar[]) AND released_at IS NULL ORDER BY created_at, id`,
    [spaceId, [...new Set(noteIds)]],
  )).rows;
  for (const { note_id, ...source } of rows) found.set(note_id, [...found.get(note_id) ?? [], source]);
  return found;
}

/** Distinct sources of several. */
export function mergeSources(sources: readonly HeldSource[]): OwnSource[] {
  const seen = new Map<string, OwnSource>();
  for (const source of sources) if (source.owner_user_id) seen.set(JSON.stringify([kindOf(source), source.owner_user_id, source.connection_id ?? null]), source as OwnSource);
  return [...seen.values()];
}

/** Records what these documents were written from and keeps them to its owner. The caller holds the Project's setting row. */
export async function holdDocuments(db: Queryable, input: { spaceId: string; projectId: string; noteIds: readonly string[]; sources: readonly HeldSource[] }): Promise<void> {
  const sources = mergeSources(input.sources), noteIds = [...new Set(input.noteIds)].sort();
  if (!sources.length || !noteIds.length) return;
  const owner = sources[0]!.owner_user_id;
  for (const source of sources) {
    // Two people's own content never meet in one held document: it is admitted only while its owner reads the Project alone, and nobody reads what is held for another.
    if (source.owner_user_id !== owner) throw new Error("A held work document has one owner");
    await db.query(
      `INSERT INTO project_work_doc_sources (id, space_id, project_id, note_id, collection_id, slot_code, group_number, owner_user_id, kind, connection_id, grant_id, previous_visibility, created_at)
       SELECT gen_random_uuid()::text, so.space_id, $2::varchar, so.id, d.collection_id, COALESCE(was.slot, d.slot_code), COALESCE(d.group_number, was.group_number), $4::varchar, $5::varchar, $6::varchar, $7::varchar,
              COALESCE((SELECT s.previous_visibility FROM project_work_doc_sources s WHERE s.note_id=so.id AND s.released_at IS NULL LIMIT 1), so.visibility), clock_timestamp()
         FROM space_objects so LEFT JOIN project_work_doc_documents d ON d.note_id=so.id AND d.space_id=so.space_id
         LEFT JOIN LATERAL (SELECT c.detail_json->>'slot' AS slot, (c.detail_json->>'group')::int AS group_number FROM project_work_doc_changes c
            WHERE d.status='deprecated' AND c.space_id=d.space_id AND c.note_id=d.note_id AND c.action='deprecate' ORDER BY c.created_at DESC LIMIT 1) was ON true
        WHERE so.space_id=$1::varchar AND so.id=ANY($3::varchar[])
       ON CONFLICT (note_id, owner_user_id, kind, (COALESCE(connection_id, ''))) DO UPDATE SET released_at=NULL, released_by_user_id=NULL, grant_id=EXCLUDED.grant_id,
         previous_visibility=CASE WHEN project_work_doc_sources.released_at IS NULL THEN project_work_doc_sources.previous_visibility ELSE EXCLUDED.previous_visibility END
         WHERE project_work_doc_sources.released_at IS NOT NULL`,
      [input.spaceId, input.projectId, noteIds, owner, kindOf(source), source.kind === "mail" ? source.connection_id ?? null : null, source.grant_id ?? null],
    );
  }
  await db.query(`UPDATE space_objects SET visibility='private', access_level='full', owner_user_id=$3, updated_at=now() WHERE space_id=$1 AND id=ANY($2::varchar[]) AND (visibility<>'private' OR owner_user_id IS DISTINCT FROM $3)`, [input.spaceId, noteIds, owner]);
}

/**
 * The owner allows what these documents rest on: all of it, what came from the mailboxes named, or the documents named —
 * one that was deleted since is named like any other. A document with nothing left unreleased is read again by whoever
 * read it before; the lists name it from their next refresh on. A directory's `00` tells its name, goal and acceptance,
 * so releasing the present one releases them, whatever became of an earlier one. One that was moved out of the Project
 * stays private where it lies: who reads this Project says nothing of who reads that place. Returns the documents
 * opened. The caller holds the Project's setting row.
 */
export async function releaseDocuments(db: Queryable, input: { spaceId: string; projectId: string; ownerUserId: string; connectionIds?: readonly string[]; noteIds?: readonly string[] }): Promise<string[]> {
  const rows = (await db.query<{ note_id: string }>(
    `UPDATE project_work_doc_sources x SET released_at=now(), released_by_user_id=$3 WHERE space_id=$1 AND project_id=$2 AND owner_user_id=$3 AND released_at IS NULL
        AND ($4::varchar[] IS NULL OR (kind='mail' AND connection_id=ANY($4::varchar[])))
        AND ($5::varchar[] IS NULL OR note_id=ANY($5::varchar[]) OR (slot_code='00' AND NOT EXISTS (SELECT 1 FROM project_work_doc_documents d WHERE d.space_id=x.space_id AND d.note_id=x.note_id)
          AND EXISTS (SELECT 1 FROM project_work_doc_documents top WHERE top.space_id=$1 AND top.project_id=$2 AND top.collection_id=x.collection_id AND top.slot_code='00' AND top.superseded_at IS NULL AND top.note_id=ANY($5::varchar[])))) RETURNING note_id`,
    [input.spaceId, input.projectId, input.ownerUserId, input.connectionIds ?? null, input.noteIds ?? null],
  )).rows;
  if (!rows.length) return [];
  const ids = [...new Set(rows.map(row => row.note_id))].sort();
  // The document may be shared with chosen people since, by its owner's own hand: only one still private opens again.
  const opened = (await db.query<{ id: string }>(
    `UPDATE space_objects so SET visibility=s.previous_visibility, updated_at=now()
       FROM (SELECT DISTINCT ON (note_id) note_id, previous_visibility FROM project_work_doc_sources WHERE note_id=ANY($2::varchar[]) ORDER BY note_id, created_at) s
      WHERE so.space_id=$1 AND so.id=s.note_id AND so.primary_project_id=$3 AND so.visibility='private' AND s.previous_visibility<>'private'
        AND NOT EXISTS (SELECT 1 FROM project_work_doc_sources held WHERE held.note_id=so.id AND held.released_at IS NULL) RETURNING so.id`,
    [input.spaceId, ids, input.projectId],
  )).rows.map(row => row.id);
  // One whose place was given to another meanwhile comes back beside it, not instead of it.
  await settlePlaces(db, input.spaceId, input.projectId);
  return opened;
}

/** The people who released everything they ever kept in the Project, what was deleted since included. */
export async function releasedAll(db: Queryable, spaceId: string, projectId: string): Promise<Set<string>> {
  return new Set((await db.query<{ id: string }>(`SELECT owner_user_id AS id FROM project_work_doc_sources WHERE space_id=$1 AND project_id=$2 GROUP BY owner_user_id HAVING bool_and(released_at IS NOT NULL)`, [spaceId, projectId])).rows.map(row => row.id));
}

/**
 * Called where the owner authorises a mailbox for a Project's results: what was already organised from it there opens
 * with it, and what was kept back for it is looked at again. Registered at composition, so the mailbox module names no document.
 * The caller holds the Project, the mailbox and its consents; the setting row comes next and before any document, as
 * everywhere (`lockProjectMailConsents`). The mailbox alone would not do: until a first consent is committed, whoever tends
 * the documents meanwhile has none to wait for.
 */
export const releaseOnAuthorization: ProjectResultRelease = async (db, input) => {
  await db.query(`SELECT 1 FROM project_work_doc_settings WHERE space_id=$1 AND project_id=$2 FOR UPDATE`, [input.spaceId, input.projectId]);
  await releaseDocuments(db, input);
  await requestUpkeep(db, input.spaceId, input.projectId);
};

/**
 * Notes that this turn was given the words of these documents and records: what is held taints what it says later, and
 * what is taken back afterwards is known to be there (`admission.ts`, `withdrawal.ts`). `listed`: documents it was
 * given one line of; a held one is not named to anybody else, so nothing of it was given.
 */
export async function recordDelivery(db: Queryable, input: { spaceId: string; runId: string; noteIds: readonly string[]; listed?: readonly string[]; entryIds?: readonly string[] }): Promise<void> {
  if (!input.noteIds.length && !input.entryIds?.length && !input.listed?.length) return;
  await db.query(
    `INSERT INTO project_work_doc_deliveries (run_id, resource_type, resource_id, space_id, delivered_at)
     SELECT DISTINCT $2::varchar, 'note', note_id, space_id, clock_timestamp() FROM project_work_doc_documents d WHERE space_id=$1 AND (note_id=ANY($3::varchar[])
        OR (note_id=ANY($5::varchar[]) AND NOT EXISTS (SELECT 1 FROM project_work_doc_sources s WHERE s.note_id=d.note_id AND s.released_at IS NULL)))
     UNION ALL SELECT DISTINCT $2::varchar, 'entry', id, space_id, clock_timestamp() FROM project_work_doc_entries WHERE space_id=$1 AND id=ANY($4::varchar[]) AND jsonb_array_length(held_sources_json)>0
     ON CONFLICT DO NOTHING`, [input.spaceId, input.runId, [...new Set(input.noteIds)], [...new Set(input.entryIds ?? [])], [...new Set(input.listed ?? [])]],
  );
}

/** `slot_code` and `group_number`: where the document stood when it was first held; null: not known. */
export interface PastSource extends OwnSource { note_id: string; slot_code: string | null; group_number: number | null; released: boolean }

/** Everything the documents of one set were ever held for, released or not, whatever became of the document since: deprecated, in the trash or deleted for good. */
export async function pastSources(db: Queryable, spaceId: string, projectId: string, set: string | null): Promise<PastSource[]> {
  return (await db.query<PastSource>(
    `SELECT note_id, kind, owner_user_id, connection_id, grant_id, slot_code, group_number, released_at IS NOT NULL AS released
       FROM project_work_doc_sources WHERE space_id=$1 AND project_id=$2 AND collection_id IS NOT DISTINCT FROM $3 ORDER BY created_at, id`, [spaceId, projectId, set])).rows;
}

export interface HeldDocument {
  note_id: string; owner_user_id: string; kind: "mail" | "private";
  /** In the trash or archived, by what it is called there: released, it is everybody's as soon as it is brought back. */
  restorable: { title: string; slot_code: string; superseded: boolean } | null;
}

/** Every document of the Project held for somebody, with whose it is; one deleted since too, for a name is still kept back by it. */
export async function heldDocuments(db: Queryable, spaceId: string, projectId: string): Promise<HeldDocument[]> {
  return (await db.query<HeldDocument>(
    `SELECT DISTINCT s.note_id, s.owner_user_id, s.kind,
            CASE WHEN so.primary_project_id=s.project_id AND (so.deleted_at IS NOT NULL OR n.status<>'active') THEN jsonb_build_object('title', so.title, 'slot_code', d.slot_code, 'superseded', d.superseded_at IS NOT NULL) END AS restorable
       FROM project_work_doc_sources s LEFT JOIN project_work_doc_documents d ON d.space_id=s.space_id AND d.note_id=s.note_id
       LEFT JOIN space_objects so ON so.id=d.note_id AND so.space_id=d.space_id LEFT JOIN notes n ON n.object_id=so.id AND n.space_id=so.space_id
      WHERE s.space_id=$1 AND s.project_id=$2 AND s.released_at IS NULL ORDER BY s.note_id`, [spaceId, projectId])).rows;
}

/** The one person these sources are kept to. */
export const heldBy = (sources: readonly OwnSource[] | undefined): string | null => sources?.[0]?.owner_user_id ?? null;

/** The person who reads the Project alone, who may be told what is held for them; null while several read it. */
export const soleReader = (readers: readonly string[]): string | null => readers.length === 1 ? readers[0]! : null;

/** Groups as `viewer` may be told of them (null: every reader): nothing of a title or of grounds that rest on somebody else's own content. */
export function groupsFor(groups: readonly WorkDocGroup[], viewer: string | null): WorkDocGroup[] {
  return groups.map(group => {
    if (group.held_by && group.held_by !== viewer) return { number: group.number, title: WITHHELD_GROUP_TITLE, status: group.status };
    if (!group.closing?.held_by || group.closing.held_by === viewer) return group;
    const { closing: _closing, ...rest } = group;
    return rest;
  });
}
const WITHHELD_GROUP_TITLE = "（内容未向项目开放）";
