import { randomUUID } from "node:crypto";
import { HttpError, withQueryableTransaction, type Queryable } from "../../routeUtils/common.js";
import { cursorText } from "../keys.js";
import { isOperationTransaction } from "../../../db/operationTransaction.js";
import { GOAL_MEMBERSHIP_SQL } from "../../sources/goals/membership.js";
import { goalItemReadableSql, goalVisibleSql } from "../../sources/goals/itemVisibility.js";
import { retainedAnalysisPolicySql } from "../../sources/materialProcessing/policy.js";
import { sharedOriginalVersions } from "../../sources/retainedOriginals.js";
import { publicEvidenceUrl } from "../../sources/webOriginal.js";
import { CAPTURED_THROUGH_PUBLIC_SOURCE_SQL, OWNER_ONLY_UNCREDENTIALED_SQL } from "../../sources/captureEvidence.js";

/**
 * Information Library intake: the person's own retained copy of a public original, in the Space it was collected in.
 *
 * A copy is kept only when every fact below is proven at intake; anything unproven is refused, never assumed public:
 * - the item is a collected `external_url`/`feed_entry` (no internal record, upload or Agent-supplied material) the
 *   person reads in full through its own gate, with a full-text retention policy recorded when it was captured;
 * - its Source is live, not archived, credential-free (a connection's credential is fixed at creation and cannot be
 *   detached, so a credential-free connection never fetched with one), its consent subject list names nobody but its
 *   owner (a missing list proves nothing), and its current policy still retains full text (`retainedAnalysisPolicySql`);
 * - the body is the latest deterministic extraction (`sharedOriginalVersions`: snapshot, Artifact and Source full ACL
 *   for this person, reader consent at capture time, no analysis role, a reliable extraction method), not
 *   untrusted or Agent-provided, with an http(s) address and fetched address that carry no credential (`publicEvidenceUrl`);
 * - `follow`: automatically, for the owner of a personal Space, from their own follows and personal Projects there;
 * - `favorite` / `kept`: only by the person's explicit act; in a shared Space only for an item and Source shared with
 *   the whole Space and restricted to no Project, never a private, selected-reader or Project-isolated item.
 *
 * Only the extracted original text, title and address are kept: never annotations, comments, notes, reading
 * judgments, discussion or credentials. Intake writes no notification, activity or interest signal.
 */

export const libraryError = (status: number, code: string, message: string) => new HttpError(status, message, { error: code, code });

export type LibraryBasis = "follow" | "favorite" | "kept";

/**
 * Collection, explicit act, or historical backfill. Only an explicit act, or a collection by a running follow whose
 * membership of the item began after the owner removed it, revives a removed copy; backfill never does.
 */
export type IntakeMode = "collection" | "explicit" | "backfill";

export interface IntakeResult { newEntries: number; newVersions: number; skipped: number; entryIds: string[] }

const RETAINABLE_ITEM_SQL = (item: string, user: string) => `${item}.deleted_at IS NULL AND ${item}.access_level='full'
  AND ${item}.item_type IN ('external_url','feed_entry') AND ${item}.source_object_type IS NULL
  AND ${item}.retention_policy IN ('full_text','full_snapshot','archived')
  AND COALESCE(${item}.metadata_json->>'result_provenance','')<>'agent_provided_unverified'
  AND ${goalItemReadableSql(item, user, true)}`;

/** Public: no credential, live, and no other person's data by its consent record (a malformed record proves nothing). */
export const PUBLIC_SOURCE_SQL = (sc: string) => `(${sc}.deleted_at IS NULL AND ${sc}.status<>'archived'
  AND ${retainedAnalysisPolicySql(sc)} AND ${OWNER_ONLY_UNCREDENTIALED_SQL(sc)})`;

export const ACTIVE_MEMBER_SQL = (space: string, user: string, role?: string) => `EXISTS (SELECT 1 FROM space_memberships library_member
  JOIN users library_user ON library_user.id=library_member.user_id AND library_user.status='active'
  WHERE library_member.space_id=${space} AND library_member.user_id=${user} AND library_member.status='active'${role ? ` AND library_member.role='${role}'` : ""})`;

/** In a shared Space only team-public material: shared Space-wide and restricted to no Project. */
const SHARED_SPACE_PUBLIC_SQL = `(library_space.type='personal' OR (i.visibility='space_shared' AND sc.visibility='space_shared'
  AND i.project_id IS NULL AND sc.project_id IS NULL))`;

/** The entry identity of an item (its address, else the item). */
const IDENTITY_SQL = `COALESCE(NULLIF(i.canonical_uri,''),NULLIF(i.source_uri,''),'item:'||i.id)`;

interface Candidate {
  user_id: string; space_id: string; item_id: string; origin_key: string; basis: LibraryBasis; goal_id: string | null;
  project_id: string | null; connection_id: string | null; source_name: string | null;
  collected_at: string; title: string; url: string | null; published_at: string | null;
  /** When this follow (or act) first held the item, and whether the follow is still running. */
  associated_at: string; follow_active: boolean;
}

interface Verified extends Candidate { text: string; hash: string; captured_at: string }

const CANDIDATE_COLUMNS = `c.user_id, i.space_id, i.id AS item_id, c.origin_key, c.basis, c.goal_id, c.project_id, sc.id AS connection_id,
  sc.name AS source_name, c.collected_at::text AS collected_at, c.associated_at::text AS associated_at, c.follow_active,
  i.title, COALESCE(NULLIF(i.canonical_uri,''), NULLIF(i.source_uri,'')) AS url, i.occurred_at::text AS published_at`;

const ELIGIBLE_JOIN = `JOIN source_items i ON i.id=c.item_id AND i.space_id=c.space_id
  JOIN source_connections sc ON sc.id=i.connection_id AND sc.space_id=i.space_id
  JOIN spaces library_space ON library_space.id=i.space_id
  WHERE ${RETAINABLE_ITEM_SQL("i", "c.user_id")} AND ${PUBLIC_SOURCE_SQL("sc")} AND ${ACTIVE_MEMBER_SQL("i.space_id", "c.user_id")}`;

/** Automatic candidates: the owner of a personal Space, through their own follows (and personal Projects) there. */
function followCandidatesSql(itemFilter: string): string {
  return `WITH c AS (
    SELECT g.owner_user_id AS user_id, m.space_id, m.source_item_id AS item_id, g.id AS origin_key, 'follow'::text AS basis,
           g.id AS goal_id, g.project_id, max(m.updated_at) AS collected_at, min(m.associated_at) AS associated_at,
           (g.status IN ('running','active')) AS follow_active
      FROM ${GOAL_MEMBERSHIP_SQL} m
      JOIN source_goals g ON g.id=m.goal_id AND g.space_id=m.space_id
      JOIN spaces follow_space ON follow_space.id=g.space_id AND follow_space.type='personal'
     WHERE ${itemFilter} AND ${goalVisibleSql("g", "g.owner_user_id")} AND ${ACTIVE_MEMBER_SQL("g.space_id", "g.owner_user_id", "owner")}
     GROUP BY g.owner_user_id, m.space_id, m.source_item_id, g.id, g.project_id, g.status
  ) SELECT ${CANDIDATE_COLUMNS} FROM c ${ELIGIBLE_JOIN}`;
}

/** An explicit act by one person. */
const EXPLICIT_CANDIDATES_SQL = `WITH c AS (
    SELECT $3::varchar AS user_id, $1::varchar AS space_id, item_id, $4::varchar AS origin_key, $4::text AS basis,
           NULL::varchar AS goal_id, $5::varchar AS project_id, now() AS collected_at, now() AS associated_at, true AS follow_active
      FROM unnest($2::varchar[]) AS item_id
  ) SELECT ${CANDIDATE_COLUMNS} FROM c ${ELIGIBLE_JOIN} AND ${SHARED_SPACE_PUBLIC_SQL}`;

/** The person's existing favorites across Spaces, for historical backfill (same explicit gate). */
const FAVORITE_CANDIDATES_SQL = `WITH c AS (
    SELECT st.user_id, st.space_id, st.source_item_id AS item_id, 'favorite'::varchar AS origin_key, 'favorite'::text AS basis,
           NULL::varchar AS goal_id, NULL::varchar AS project_id, st.updated_at AS collected_at, st.updated_at AS associated_at, true AS follow_active
      FROM source_item_user_states st WHERE st.user_id=$1 AND st.favorite
  ) SELECT ${CANDIDATE_COLUMNS} FROM c ${ELIGIBLE_JOIN} AND ${SHARED_SPACE_PUBLIC_SQL}`;

/**
 * Backfill work: candidates not yet retained at their latest extraction, excluding removed or blocked originals
 * (`pending`), or exactly those removed or blocked ones (`skipped`). Keyset-paged by (space, item, origin).
 */
function backfillSql(kind: "pending" | "skipped"): string {
  // Only bodies intake could keep count: an untrusted, Agent-provided, analysis or non-deterministic extraction never
  // becomes current, so neither its presence (no body yet) nor its later capture time keeps an item pending.
  const eligible = (alias: string) => `FROM source_snapshots ${alias} JOIN artifacts ${alias}_a ON ${alias}_a.id=${alias}.artifact_id AND ${alias}_a.space_id=${alias}.space_id
       WHERE ${alias}.space_id=i.space_id AND ${alias}.source_item_id=i.id AND ${alias}.snapshot_type='extracted'
         AND ${alias}.reading_role IS DISTINCT FROM 'analysis' AND ${alias}.trust_level<>'untrusted'
         AND COALESCE(${alias}.metadata_json->>'result_provenance','')<>'agent_provided_unverified'
         AND COALESCE(${alias}_a.metadata_json->>'result_provenance','')<>'agent_provided_unverified'
         AND COALESCE(${alias}_a.metadata_json->>'reading_method','extractor')<>'agent'
         AND ${alias}_a.metadata_json->>'extraction_method' IN ('structured_html_v1','markdown_v1','plain_text_v1','pdf_text_v1')`;
  const done = `EXISTS (SELECT 1 FROM information_library_entries done_e
      JOIN information_library_origins done_o ON done_o.entry_id=done_e.id AND done_o.source_item_id=i.id AND done_o.origin_key=c.origin_key
     WHERE done_e.owner_user_id=c.user_id AND done_e.space_id=i.space_id AND done_e.status='retained'
       AND done_o.last_captured_at >= (SELECT max(s.captured_at) ${eligible("s")}))`;
  const hasBody = `EXISTS (SELECT 1 ${eligible("body")})`;
  const excluded = `EXISTS (SELECT 1 FROM information_library_entries gone WHERE gone.owner_user_id=c.user_id AND gone.space_id=i.space_id
       AND gone.identity_key=${IDENTITY_SQL} AND gone.status IN ('removed','blocked'))`;
  const filter = kind === "pending" ? `${hasBody} AND NOT ${done} AND NOT ${excluded}` : excluded;
  return `SELECT * FROM (
      (${followCandidatesSql("g.owner_user_id=$1")} AND ${filter})
      UNION ALL
      (${FAVORITE_CANDIDATES_SQL} AND ${filter})
    ) work WHERE ($2::varchar IS NULL OR (work.space_id, work.item_id, work.origin_key) > ($2::varchar, $3::varchar, $4::varchar))
    ORDER BY work.space_id, work.item_id, work.origin_key LIMIT $5`;
}

/** Why a candidate was not kept: its text is empty (nothing to keep), or its public origin cannot be proven now. */
type Rejection = "empty" | "unproven";

/**
 * The retained body of each candidate, or nothing when its public, deterministic origin cannot be proven now.
 * `withText=false` checks the same facts without reading the text (backfill preview); `rejected` hears why the
 * others were left out.
 */
async function verify(db: Queryable, rows: Candidate[], withText = true, rejected?: (row: Candidate, why: Rejection) => void): Promise<Verified[]> {
  const groups = new Map<string, Candidate[]>();
  for (const row of rows) {
    if (!row.url || !publicEvidenceUrl(row.url)) { rejected?.(row, "unproven"); continue; }
    const key = `${row.space_id}\u0000${row.user_id}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const out: Verified[] = [];
  for (const group of groups.values()) {
    const { space_id: spaceId, user_id: userId } = group[0]!;
    const originals = await sharedOriginalVersions(db, spaceId, [userId], { itemIds: [...new Set(group.map(r => r.item_id))], includeText: withText, fullText: withText });
    if (!originals.length) { for (const row of group) rejected?.(row, "unproven"); continue; }
    // The snapshot's own Source and job, not the item's current Source alone: an address another (credentialed or
    // third-party) Source fetched, or a capture whose Source state at that moment is not recorded, proves nothing.
    const facts = new Map((await db.query<{ id: string; connection_id: string | null; hash: string | null; fetched_url: string | null; source_uri: string | null; trusted: boolean; captured_public: boolean }>(
      `SELECT s.id, s.connection_id, source_reading_body_hash(a.space_id, a.id) AS hash, s.metadata_json->>'fetched_url' AS fetched_url, s.source_uri,
              (s.trust_level<>'untrusted'
                AND COALESCE(s.metadata_json->>'result_provenance','')<>'agent_provided_unverified'
                AND COALESCE(a.metadata_json->>'result_provenance','')<>'agent_provided_unverified'
                AND COALESCE(a.metadata_json->>'reading_method','extractor')<>'agent') AS trusted,
              COALESCE(${CAPTURED_THROUGH_PUBLIC_SOURCE_SQL("s", "a", "capture_sc")}, false) AS captured_public
         FROM source_snapshots s JOIN artifacts a ON a.id=s.artifact_id AND a.space_id=s.space_id
         LEFT JOIN source_connections capture_sc ON capture_sc.id=s.connection_id AND capture_sc.space_id=s.space_id
        WHERE s.space_id=$1 AND s.id=ANY($2::varchar[])`, [spaceId, originals.map(o => o.snapshot_id)])).rows.map(r => [r.id, r]));
    const byItem = new Map(originals.map(o => [o.item_id, o]));
    for (const row of group) {
      const original = byItem.get(row.item_id);
      const fact = original ? facts.get(original.snapshot_id) : undefined;
      // An empty normalized body has no hash: there is nothing to keep, so it is not a proof failure.
      if (original && fact?.trusted && !fact.hash) { rejected?.(row, "empty"); continue; }
      if (!original || !fact?.trusted || !fact.hash || !fact.captured_public) { rejected?.(row, "unproven"); continue; }
      if (!row.connection_id || fact.connection_id !== row.connection_id) { rejected?.(row, "unproven"); continue; }
      if (!fact.fetched_url || !fact.source_uri || !publicEvidenceUrl(fact.fetched_url) || !publicEvidenceUrl(fact.source_uri)) { rejected?.(row, "unproven"); continue; }
      if (withText && !original.plain_text?.trim()) { rejected?.(row, "empty"); continue; }
      out.push({ ...row, text: original.plain_text, hash: fact.hash, captured_at: original.captured_at });
    }
  }
  return out;
}

/**
 * Serializes intake and body cleanup per owner and Space (one transaction-scoped advisory lock each, always taken in
 * the same order), so a body being reused is never deleted under it and concurrent batches cannot deadlock.
 */
export async function lockOwnerSpaces(tx: Queryable, pairs: { user: string; space: string }[]): Promise<void> {
  const keys = [...new Set(pairs.map(p => `${p.user}:${p.space}`))].sort();
  for (const key of keys) await tx.query(`SELECT pg_advisory_xact_lock(hashtext('information_library'), hashtext($1))`, [key]);
}

async function applyCandidate(tx: Queryable, row: Verified, mode: IntakeMode, result: IntakeResult): Promise<void> {
  const identity = row.url ?? `item:${row.item_id}`;
  const title = (row.title || row.url || "Untitled").slice(0, 1024);
  const inserted = (await tx.query<{ id: string }>(
    `INSERT INTO information_library_entries (id,space_id,owner_user_id,identity_key,title,canonical_url,status,retention_basis,published_at,first_retained_at,last_collected_at)
     VALUES ($1,$2,$3,$4,$5,$6,'retained',$7,$8,now(),$9) ON CONFLICT (owner_user_id,space_id,identity_key) DO NOTHING RETURNING id`,
    [randomUUID(), row.space_id, row.user_id, identity, title, row.url, row.basis, row.published_at, row.collected_at])).rows[0];
  const entry = (await tx.query<{ id: string; status: string; removed_at: string | null }>(
    `SELECT id,status,removed_at::text FROM information_library_entries WHERE owner_user_id=$1 AND space_id=$2 AND identity_key=$3 FOR UPDATE`,
    [row.user_id, row.space_id, identity])).rows[0]!;
  if (inserted) result.newEntries++;
  if (entry.status === "blocked") {
    if (mode === "explicit") throw libraryError(409, "information_library_blocked", "You chose never to keep this original; allow it again first");
    result.skipped++;
    return;
  }
  if (entry.status === "removed") {
    // A repeat of what was already seen (re-extraction, a paused follow, the same follow finding it again) is not a
    // new collection: only a running follow that began holding the item after the removal, or an explicit act, is.
    const genuine = mode === "explicit" || (mode === "collection" && row.follow_active
      && entry.removed_at !== null && Date.parse(row.associated_at) > Date.parse(entry.removed_at));
    if (!genuine) { result.skipped++; return; }
    await tx.query(
      `UPDATE information_library_entries SET status='retained',removed_at=NULL,title=$2,retention_basis=$3,recollected_at=$4,updated_at=now() WHERE id=$1`,
      [entry.id, title, row.basis, mode === "collection" ? new Date().toISOString() : null]);
    result.newEntries++;
  }
  await tx.query(
    `INSERT INTO information_library_bodies (id,space_id,owner_user_id,body_hash,body_text,byte_size) VALUES ($1,$2,$3,$4,$5,octet_length($5))
     ON CONFLICT (owner_user_id,space_id,body_hash) DO NOTHING`, [randomUUID(), row.space_id, row.user_id, row.hash, row.text]);
  const body = (await tx.query<{ id: string }>(`SELECT id FROM information_library_bodies WHERE owner_user_id=$1 AND space_id=$2 AND body_hash=$3`, [row.user_id, row.space_id, row.hash])).rows[0]!;
  // A version's times are the real capture times of its text: first seen and latest seen (out-of-order captures
  // only widen them). The current version is the text captured most recently, so a body that reverts to an older
  // text makes that version current again while an older capture arriving late changes nothing.
  const version = (await tx.query<{ id: string; inserted: boolean }>(
    `INSERT INTO information_library_versions (id,space_id,entry_id,body_id,body_hash,source_item_id,captured_at,last_captured_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)
     ON CONFLICT (entry_id,body_hash) DO UPDATE SET captured_at=LEAST(information_library_versions.captured_at,EXCLUDED.captured_at),
       last_captured_at=GREATEST(information_library_versions.last_captured_at,EXCLUDED.last_captured_at)
     RETURNING id,(xmax=0) AS inserted`, [randomUUID(), row.space_id, entry.id, body.id, row.hash, row.item_id, row.captured_at])).rows[0]!;
  if (version.inserted) result.newVersions++;
  await tx.query(
    `INSERT INTO information_library_origins (id,space_id,entry_id,source_item_id,origin_key,basis,goal_id,project_id,source_connection_id,source_name,source_url,first_collected_at,last_collected_at,last_captured_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULL,$11,$11,$12)
     ON CONFLICT (entry_id,source_item_id,origin_key) DO UPDATE SET last_collected_at=GREATEST(information_library_origins.last_collected_at,EXCLUDED.last_collected_at),
       last_captured_at=GREATEST(information_library_origins.last_captured_at,EXCLUDED.last_captured_at),
       source_name=EXCLUDED.source_name,project_id=COALESCE(EXCLUDED.project_id,information_library_origins.project_id)`,
    [randomUUID(), row.space_id, entry.id, row.item_id, row.origin_key, row.basis, row.goal_id, row.project_id, row.connection_id, row.source_name?.slice(0, 512) ?? null, row.collected_at, row.captured_at]);
  await tx.query(
    `UPDATE information_library_entries SET current_version_id=(SELECT v.id FROM information_library_versions v WHERE v.entry_id=$1
         ORDER BY v.last_captured_at DESC, v.captured_at DESC, v.id DESC LIMIT 1),
       title=$2,last_collected_at=GREATEST(last_collected_at,$3::timestamptz),published_at=COALESCE(published_at,$4::timestamptz),updated_at=now()
     WHERE id=$1`, [entry.id, title, row.collected_at, row.published_at]);
  if (!result.entryIds.includes(entry.id)) result.entryIds.push(entry.id);
}

async function applyAll(tx: Queryable, rows: Verified[], mode: IntakeMode, result: IntakeResult = { newEntries: 0, newVersions: 0, skipped: 0, entryIds: [] }): Promise<IntakeResult> {
  await lockOwnerSpaces(tx, rows.map(r => ({ user: r.user_id, space: r.space_id })));
  const ordered = [...rows].sort((a, b) => `${a.user_id}:${a.space_id}:${a.item_id}:${a.origin_key}`.localeCompare(`${b.user_id}:${b.space_id}:${b.item_id}:${b.origin_key}`));
  for (const row of ordered) await applyCandidate(tx, row, mode, result);
  return result;
}

/** Automatic intake after a successful collection or extraction in `spaceId`. */
export async function retainCollectedItems(tx: Queryable, input: { spaceId: string; itemIds: readonly string[] }): Promise<IntakeResult> {
  const ids = [...new Set(input.itemIds)];
  if (!ids.length) return { newEntries: 0, newVersions: 0, skipped: 0, entryIds: [] };
  const rows = (await tx.query<Candidate>(followCandidatesSql("m.space_id=$1 AND m.source_item_id=ANY($2::varchar[])"), [input.spaceId, ids])).rows;
  return applyAll(tx, await verify(tx, rows), "collection");
}

/** The person's explicit keep or favorite of one item. `strict` refuses what cannot be kept; otherwise it is a no-op. */
export async function retainExplicitly(tx: Queryable, input: { spaceId: string; userId: string; itemId: string; basis: "favorite" | "kept"; projectId?: string | null; strict: boolean }): Promise<IntakeResult> {
  const rows = await verify(tx, (await tx.query<Candidate>(EXPLICIT_CANDIDATES_SQL, [input.spaceId, [input.itemId], input.userId, input.basis, input.projectId ?? null])).rows);
  if (!rows.length && input.strict) throw libraryError(422, "information_library_not_retainable", "Only a public original you can read in full, from a Source without a credential or another person's data, can be kept");
  return applyAll(tx, rows, "explicit");
}

const BACKFILL_PAGE = 200;
/** One backfill run keeps at most this many proven candidates; the next run continues from `next_cursor`. */
export const BACKFILL_MAX_PER_RUN = 5000;
/**
 * One run also stops after reading this many candidates, proven or not, so a long stretch of originals that fail their
 * proof never makes a run unbounded; the cursor still moves past them, so no run repeats the same window.
 */
export const BACKFILL_SCAN_MAX = 20000;

type Cursor = [string, string, string] | null;

/** Opaque keyset position of a backfill run (the person's own candidates only; an invalid one is refused). */
export function encodeBackfillCursor(cursor: Cursor): string | null {
  return cursor ? Buffer.from(JSON.stringify(cursor)).toString("base64url") : null;
}
export function decodeBackfillCursor(value: string | null | undefined): Cursor {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
    if (Array.isArray(parsed) && parsed.length === 3 && parsed.every(part => cursorText(part, 128))) return parsed as [string, string, string];
  } catch { /* refused below */ }
  throw libraryError(400, "information_library_cursor_invalid", "This backfill position is not valid; start the backfill again");
}

async function backfillPage(db: Queryable, userId: string, kind: "pending" | "skipped", cursor: Cursor, limit = BACKFILL_PAGE): Promise<Candidate[]> {
  return (await db.query<Candidate>(backfillSql(kind), [userId, cursor?.[0] ?? null, cursor?.[1] ?? null, cursor?.[2] ?? null, limit])).rows;
}

/**
 * Walks the pending candidates from `start` by keyset, verifying each page, until the work is done or a bound is
 * reached; `next` is where the next run resumes (null: nothing left after this window). Preview and apply walk the
 * same window from the same position, so what the preview counts is what applying it acts on.
 */
/** Bounds of one backfill window (tests shrink them; production uses the constants above). */
export interface BackfillBounds { page: number; maxProven: number; maxScanned: number }
const DEFAULT_BOUNDS: BackfillBounds = { page: BACKFILL_PAGE, maxProven: BACKFILL_MAX_PER_RUN, maxScanned: BACKFILL_SCAN_MAX };

async function walkBackfill(db: Queryable, userId: string, start: Cursor, withText: boolean, bounds: BackfillBounds, onPage: (verified: Verified[]) => Promise<void>, rejected?: (row: Candidate, why: Rejection) => void): Promise<{ next: Cursor }> {
  let cursor = start, scanned = 0, proven = 0;
  for (;;) {
    const page = await backfillPage(db, userId, "pending", cursor, Math.min(bounds.page, bounds.maxScanned - scanned));
    if (!page.length) return { next: null };
    const verified = await verify(db, page, withText, rejected);
    await onPage(verified);
    scanned += page.length;
    proven += verified.length;
    const last = page.at(-1)!;
    cursor = [last.space_id, last.item_id, last.origin_key];
    if (proven >= bounds.maxProven || scanned >= bounds.maxScanned) {
      // Ending exactly at the last candidate leaves nothing to resume: say complete instead of a pointless next run.
      return { next: (await backfillPage(db, userId, "pending", cursor, 1)).length ? cursor : null };
    }
    if (page.length < bounds.page) return { next: null };
  }
}

/**
 * Historical backfill for one person: their personal-Space follows and their favorites, revives nothing. Already
 * retained items at their latest keepable extraction are excluded in SQL (idempotent), and a run that reaches its
 * bound returns `next_cursor` past everything it read, proven or not, so the next run always makes progress.
 */
export async function backfillPerson(tx: Queryable, userId: string, cursor: string | null = null, bounds: BackfillBounds = DEFAULT_BOUNDS): Promise<IntakeResult & { complete: boolean; nextCursor: string | null }> {
  const result: IntakeResult = { newEntries: 0, newVersions: 0, skipped: 0, entryIds: [] };
  const { next } = await walkBackfill(tx, userId, decodeBackfillCursor(cursor), true, bounds, async verified => { await applyAll(tx, verified, "backfill", result); });
  return { ...result, complete: next === null, nextCursor: encodeBackfillCursor(next) };
}

type PreviewCounts = { new_entries: number; new_versions: number; skipped_removed_or_blocked: number; skipped_unproven: number };

/**
 * Read-only backfill preview of the window a run from `cursor` would act on: the same candidates and proofs, no write
 * and no lock. Counts are per Space: new entries (distinct new addresses), new versions (distinct new texts), removed
 * or blocked originals skipped, and originals in this window whose public capture cannot be proven (captured before
 * `source_capture` evidence, by a Source that was not public, or from a non-public address) and that no other
 * origin proves. Empty bodies are nothing to keep and are not counted. Nothing is fetched again to prove them.
 */
export async function previewBackfillCounts(db: Queryable, userId: string, cursorValue: string | null = null, bounds: BackfillBounds = DEFAULT_BOUNDS): Promise<{ counts: Map<string, PreviewCounts>; complete: boolean; nextCursor: string | null }> {
  const counts = new Map<string, PreviewCounts>();
  const at = (space: string) => {
    let value = counts.get(space);
    if (!value) counts.set(space, value = { new_entries: 0, new_versions: 0, skipped_removed_or_blocked: 0, skipped_unproven: 0 });
    return value;
  };
  const newEntries = new Set<string>(), newVersions = new Set<string>();
  const proven = new Set<string>(), unproven = new Map<string, string>();
  const { next } = await walkBackfill(db, userId, decodeBackfillCursor(cursorValue), false, bounds, async verified => {
    const existing = verified.length ? (await db.query<{ space_id: string; identity_key: string; hashes: string[] }>(
      `SELECT e.space_id,e.identity_key,COALESCE(array_agg(v.body_hash) FILTER (WHERE v.id IS NOT NULL),'{}') AS hashes
         FROM information_library_entries e LEFT JOIN information_library_versions v ON v.entry_id=e.id
        WHERE e.owner_user_id=$1 AND e.status='retained' AND (e.space_id,e.identity_key) IN (SELECT * FROM unnest($2::varchar[],$3::text[]))
        GROUP BY e.space_id,e.identity_key`, [userId, verified.map(r => r.space_id), verified.map(r => r.url!)])).rows : [];
    const known = new Map(existing.map(r => [`${r.space_id}\u0000${r.identity_key}`, new Set(r.hashes)]));
    for (const row of verified) {
      const key = `${row.space_id}\u0000${row.url}`;
      proven.add(`${row.space_id}\u0000${row.url ?? `item:${row.item_id}`}`);
      if (!known.has(key) && !newEntries.has(key)) { newEntries.add(key); at(row.space_id).new_entries++; }
      const version = `${key}\u0000${row.hash}`;
      if (!known.get(key)?.has(row.hash) && !newVersions.has(version)) { newVersions.add(version); at(row.space_id).new_versions++; }
    }
  }, (row, why) => { if (why === "unproven") unproven.set(`${row.space_id}\u0000${row.url ?? `item:${row.item_id}`}`, row.space_id); });
  // An original another origin proved in this window is added, not skipped.
  for (const [key, space] of unproven) if (!proven.has(key)) at(space).skipped_unproven++;
  const skipped = new Set<string>();
  for (let cursor: Cursor = null; ;) {
    const page = await backfillPage(db, userId, "skipped", cursor);
    for (const row of page) {
      const key = `${row.space_id}\u0000${row.url ?? `item:${row.item_id}`}`;
      if (!skipped.has(key)) { skipped.add(key); at(row.space_id).skipped_removed_or_blocked++; }
    }
    if (page.length < BACKFILL_PAGE || skipped.size >= BACKFILL_MAX_PER_RUN) break;
    const last = page.at(-1)!;
    cursor = [last.space_id, last.item_id, last.origin_key];
  }
  return { counts, complete: next === null, nextCursor: encodeBackfillCursor(next) };
}

const warn = (error: unknown) => console.warn(`[information-library] intake skipped: ${error instanceof Error ? error.message : String(error)}`);

/**
 * Retention never fails the collection that triggered it. Inside a transaction it runs under a savepoint; on a pool
 * it opens its own transaction; on a checked-out client that is not in a transaction it opens one on that client,
 * so its several writes are never applied piecemeal.
 */
export async function retainSafely(db: Queryable, run: (tx: Queryable) => Promise<unknown>): Promise<void> {
  const client = db as Queryable & { release?: unknown };
  const checkedOut = isOperationTransaction(db) || typeof client.release === "function";
  if (!checkedOut) {
    try { await withQueryableTransaction(db, run); } catch (error) { warn(error); }
    return;
  }
  let mode: "savepoint" | "own";
  try {
    await db.query("SAVEPOINT information_library_intake");
    mode = "savepoint";
  } catch (error) {
    // 25P01: no transaction is open on this client, so this intake opens and owns one.
    if ((error as { code?: string }).code !== "25P01") { warn(error); return; }
    try { await db.query("BEGIN"); mode = "own"; } catch (begin) { warn(begin); return; }
  }
  try {
    await run(db);
    await db.query(mode === "savepoint" ? "RELEASE SAVEPOINT information_library_intake" : "COMMIT");
  } catch (error) {
    await db.query(mode === "savepoint" ? "ROLLBACK TO SAVEPOINT information_library_intake" : "ROLLBACK").catch(() => undefined);
    warn(error);
  }
}

/**
 * Deletes the owner's copies (text, versions, origins); `blocked` also keeps it out of later intake in that Space.
 * The owner-Space locks come first and rows are locked in id order, the same order intake takes.
 */
export async function removeEntries(tx: Queryable, userId: string, entryIds: readonly string[], target: "removed" | "blocked"): Promise<{ id: string; space_id: string }[]> {
  const spaces = (await tx.query<{ space_id: string }>(
    `SELECT DISTINCT space_id FROM information_library_entries WHERE owner_user_id=$1 AND id=ANY($2::varchar[])`, [userId, [...entryIds]])).rows;
  if (!spaces.length) return [];
  await lockOwnerSpaces(tx, spaces.map(s => ({ user: userId, space: s.space_id })));
  const rows = (await tx.query<{ id: string; space_id: string; status: string }>(
    `SELECT id,space_id,status FROM information_library_entries WHERE owner_user_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR UPDATE`, [userId, [...entryIds]])).rows;
  const affected = target === "removed" ? rows.filter(r => r.status === "retained") : rows.filter(r => r.status !== "blocked");
  if (!affected.length) return [];
  const ids = affected.map(r => r.id);
  await tx.query(`UPDATE information_library_entries SET current_version_id=NULL WHERE id=ANY($1::varchar[])`, [ids]);
  await tx.query(`DELETE FROM information_library_versions WHERE entry_id=ANY($1::varchar[])`, [ids]);
  await tx.query(`DELETE FROM information_library_origins WHERE entry_id=ANY($1::varchar[])`, [ids]);
  await tx.query(target === "blocked"
    ? `UPDATE information_library_entries SET status='blocked',blocked_at=now(),removed_at=COALESCE(removed_at,now()),recollected_at=NULL,updated_at=now() WHERE id=ANY($1::varchar[])`
    : `UPDATE information_library_entries SET status='removed',removed_at=now(),blocked_at=NULL,recollected_at=NULL,title='',updated_at=now() WHERE id=ANY($1::varchar[])`, [ids]);
  await tx.query(
    `DELETE FROM information_library_bodies b WHERE b.owner_user_id=$1 AND b.space_id=ANY($2::varchar[])
       AND NOT EXISTS (SELECT 1 FROM information_library_versions v WHERE v.body_id=b.id AND v.space_id=b.space_id)`,
    [userId, [...new Set(affected.map(r => r.space_id))]]);
  return affected.map(({ id, space_id }) => ({ id, space_id }));
}

/** Allows a blocked original again: it stays out until a later genuine collection or explicit keep. */
export async function unblockEntry(tx: Queryable, userId: string, entryId: string): Promise<{ id: string } | null> {
  return (await tx.query<{ id: string }>(
    `UPDATE information_library_entries SET status='removed',blocked_at=NULL,title='',updated_at=now() WHERE id=$1 AND owner_user_id=$2 AND status='blocked' RETURNING id`,
    [entryId, userId])).rows[0] ?? null;
}

/**
 * The owner's retained entries holding the same current text as `entryIds` in the same Space: the one merged result
 * the person sees. Removing or blocking a merged result acts on all of them or on none.
 */
export async function sameTextGroup(db: Queryable, userId: string, entryIds: readonly string[]): Promise<string[]> {
  return (await db.query<{ id: string }>(
    `SELECT DISTINCT other.id FROM information_library_entries e
       JOIN information_library_versions v ON v.id=e.current_version_id AND v.space_id=e.space_id
       JOIN information_library_entries other ON other.owner_user_id=e.owner_user_id AND other.space_id=e.space_id AND other.status='retained'
       JOIN information_library_versions ov ON ov.id=other.current_version_id AND ov.space_id=other.space_id AND ov.body_hash=v.body_hash
      WHERE e.owner_user_id=$1 AND e.id=ANY($2::varchar[]) AND e.status='retained' AND ${ACTIVE_MEMBER_SQL("e.space_id", "$1")}
     UNION SELECT e.id FROM information_library_entries e WHERE e.owner_user_id=$1 AND e.id=ANY($2::varchar[]) AND ${ACTIVE_MEMBER_SQL("e.space_id", "$1")}
     ORDER BY 1`, [userId, [...entryIds]])).rows.map(r => r.id);
}
