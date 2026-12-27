import {
  InformationLibrarySearchQuerySchema, libraryLinkReaderPath,
  type InformationLibrarySearchList, type InformationLibrarySearchResult,
} from "@rainver/protocol";
import { projectReadAccessSql } from "../../access/contentAccessSql.js";
import { HttpError, type Queryable } from "../../routeUtils/common.js";
import { goalItemReadableSql, goalVisibleSql } from "../../sources/goals/itemVisibility.js";
import { GOAL_MEMBERSHIP_SQL } from "../../sources/goals/membership.js";
import { sourceDerivedArtifactReadableClause } from "../../sources/sourceItemAccess.js";
import { assertInformationScope } from "../readModel.js";
import { projectMaterialRowsSql } from "../../sources/readingMaterial.js";
import { addressKeySql, cursorText, strictTimestamp } from "../keys.js";
import { readingProgress } from "../../reader/positions.js";
import { ACTIVE_MEMBER_SQL } from "./intake.js";
import { matchedTextSql, typedWordPatterns } from "./typedWords.js";

/**
 * The library's default search: the person's own retained copies merged with what they read live now, deduplicated in
 * this response only (SECURITY_AND_ACCESS_BOUNDARIES §8b; nothing is copied, written or sent to a model).
 *
 * - Retained part: the owner's `retained` entries in Spaces they are still an active member of (the library's own
 *   gate, independent of the follow, Project and Source), matched by title, address or any retained version's text.
 * - Live part: Source items the person reads now through the item's own gate (`goalItemReadableSql`) that reach them
 *   through a Project they read, their own personal material (saved links, uploads, page observations), a topic they
 *   read (a follow's members, a Channel topic's links) or a Channel they subscribe to. Internal records
 *   (`source_object_type`) and items of a deleted Source are never searched. Each keeps its original permission:
 * - A copy read in full is matched by title, address, excerpt and its current extracted text (through the same full
 *   access to that text the Reader requires). Full copies are merged by address, and identical normalized text at
 *   several addresses is one result; similar text is not merged.
 * - A copy read only in summary is matched by its title alone and shown alone: no address, no excerpt or text match,
 *   never merged with another copy (merging would reveal what it is), no Reader link.
 * - A Project view (`space_id` + `project_id`) narrows both parts on the server after the Project read: retained
 *   entries with an origin in that Project, live items of that Project.
 * - `match=text` is the same search for Reading and a Project's Materials, which look through titles themselves: only
 *   live copies read in full whose current extracted text has the words, no retained ones. In a Project it covers what
 *   that page lists, linked material too, each item still through its own gate, and names no other Project.
 *
 * Matching chooses the results; their copies are then read again by key through the same gates, so a result matched by
 * one copy's text still lists every place the person reads it. A copy that disappeared between the two reads is
 * dropped (a result left with none is not returned). Revoking access removes the live copies at the next read; a
 * retained copy stays, read under its own gate.
 */
const READ_RANK: Record<string, number> = { discussed: 0, read: 1, skimmed: 2, unread: 3 };
const cursorInvalid = () => new HttpError(422, "Start the search again", { error: "information_library_cursor_invalid", code: "information_library_cursor_invalid" });
const encodeCursor = (at: string, key: string) => Buffer.from(JSON.stringify([at, key])).toString("base64url");
/** A merged key is bounded (`addressKeySql`), so a cursor never needs more than this. */
const MAX_KEY = 1100;
function decodeCursor(raw: string | undefined): [string, string] | null {
  if (!raw) return null;
  let value: unknown;
  try { value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")); } catch { throw cursorInvalid(); }
  if (Array.isArray(value) && value.length === 2 && strictTimestamp(value[0]) && cursorText(value[1], MAX_KEY)) return value as [string, string];
  throw cursorInvalid();
}

/** Shortest text that merges results by identical content: shorter bodies (error pages, stubs) never merge. */
const MERGE_MIN_TEXT = 200;

/** Parameters: $1 user, $2 space filter, $3 project filter. */
const RETAINED_BASE = `
  SELECT CASE WHEN e.canonical_url IS NOT NULL THEN ${addressKeySql("e.canonical_url")} ELSE 'entry:' || e.id END AS key,
         e.id AS entry_id, e.space_id, sp.name AS space_name, e.title, e.canonical_url AS url, e.published_at, e.last_collected_at AS at,
         e.first_retained_at AS first_at,
         (SELECT count(*)::int FROM information_library_versions vc WHERE vc.entry_id=e.id) AS version_count
    FROM information_library_entries e JOIN spaces sp ON sp.id=e.space_id
   WHERE e.owner_user_id=$1 AND ${ACTIVE_MEMBER_SQL("e.space_id", "$1")} AND e.status='retained'
     AND ($2::varchar IS NULL OR e.space_id=$2)
     AND ($3::varchar IS NULL OR EXISTS (SELECT 1 FROM information_library_origins po WHERE po.entry_id=e.id AND po.project_id=$3
           AND ${projectReadAccessSql("po.space_id", "$3", "$1")}))`;

/** $4: LIKE patterns, any of which matches. */
const RETAINED_MATCHED = `SELECT r.* FROM (${RETAINED_BASE}) r
   WHERE r.title ILIKE ANY($4::text[]) OR r.url ILIKE ANY($4::text[])
      OR EXISTS (SELECT 1 FROM information_library_versions hv JOIN information_library_bodies hb ON hb.id=hv.body_id AND hb.space_id=hv.space_id
                  WHERE hv.entry_id=r.entry_id AND ${matchedTextSql("hb.body_text")} ILIKE ANY($4::text[]))`;

const ADDRESS = `COALESCE(NULLIF(si.canonical_uri,''),NULLIF(si.source_uri,''))`;
/** The item's current extracted text, only while the person reads that text in full (the Reader's own artifact gate). */
const bodyArtifact = (row: string) => `SELECT ba.content::jsonb->>'plain_text' FROM artifacts ba
   WHERE ba.id=${row}.extracted_artifact_id AND ba.space_id=${row}.space_id AND ba.canonical_format='reader_document_json'
     AND ${sourceDerivedArtifactReadableClause("ba", "$1", true)}`;

/**
 * Every live copy the person reads now, with how they reach it; $1 user, $2 space, $3 project. With `material` a Project
 * is what its Materials list, and the copy is one of that Project.
 */
const liveBase = (material: boolean) => `
  SELECT si.id AS item_id, si.space_id, sp.name AS space_name, ${material ? "p.id AS project_id" : "si.project_id"}, p.name AS project_name, si.item_type, si.title,
         ${ADDRESS} AS address, si.excerpt, si.extracted_artifact_id, si.occurred_at AS published_at,
         COALESCE(si.last_seen_at, si.first_seen_at) AS at, COALESCE(si.first_seen_at, si.last_seen_at) AS first_at,
         COALESCE((${goalItemReadableSql("si", "$1", true)}), false) AS full_access
    FROM source_items si
    JOIN spaces sp ON sp.id=si.space_id
    JOIN space_memberships m ON m.space_id=si.space_id AND m.user_id=$1 AND m.status='active'
    LEFT JOIN source_connections sc ON sc.id=si.connection_id AND sc.space_id=si.space_id
    LEFT JOIN projects p ON p.id=${material ? "COALESCE($3::varchar, si.project_id)" : "si.project_id"} AND p.space_id=si.space_id
   WHERE ${goalItemReadableSql("si", "$1")} AND si.source_object_type IS NULL
     AND (si.connection_id IS NULL OR (sc.id IS NOT NULL AND sc.deleted_at IS NULL))
     AND (${material ? "$3::varchar IS NOT NULL OR " : ""}(si.project_id IS NOT NULL AND ${projectReadAccessSql("si.space_id", "si.project_id", "$1")})
          OR (si.project_id IS NULL AND si.owner_user_id=$1)
          OR EXISTS (SELECT 1 FROM ${GOAL_MEMBERSHIP_SQL} gm JOIN source_goals g ON g.id=gm.goal_id AND g.space_id=gm.space_id
                      WHERE gm.source_item_id=si.id AND gm.space_id=si.space_id AND ${goalVisibleSql("g", "$1")})
          OR EXISTS (SELECT 1 FROM source_channel_item_links cl
                       JOIN source_channel_user_subscriptions cs ON cs.source_channel_id=cl.source_channel_id AND cs.space_id=cl.space_id
                        AND cs.user_id=$1 AND cs.status='subscribed'
                      WHERE cl.source_item_id=si.id AND cl.space_id=si.space_id AND cl.status='active'))
     AND ($2::varchar IS NULL OR si.space_id=$2)
     AND ($3::varchar IS NULL OR ${material ? `si.id IN (SELECT source_item_id FROM (${projectMaterialRowsSql("$2", "$3", "$1")}) material)` : "si.project_id=$3"})`;
const LIVE_BASE = liveBase(false), MATERIAL_BASE = liveBase(true);

/** A full copy's key is its address; a summary copy (or one without an address) is keyed by itself alone. */
const LIVE_KEY = `CASE WHEN b.full_access AND b.address IS NOT NULL THEN ${addressKeySql("b.address")} ELSE 'item:' || b.space_id || ':' || b.item_id END`;

/**
 * Matched live copies with their key and, for a full copy with enough text, the hash of its normalized text.
 *
 * `OFFSET 0` keeps the planner from merging the two inner queries into the outer one. Merged, every mention of
 * `full_access` and `body` becomes a copy of the whole permission expression behind it: some 830 subplans in the page
 * statement instead of some 280, and planning them takes longer than running them on a small library. Whether a copy is readable is decided by the
 * same expression either way: worked out once per copy here, and once per mention without this.
 */
const liveMatched = (base: string, where: string) => `
  SELECT ${LIVE_KEY} AS key, b.at,
         CASE WHEN char_length(b.body) >= ${MERGE_MIN_TEXT} THEN md5(b.body) END AS text_hash
    FROM (SELECT base.*,
                 -- Normalized as the library normalizes a body (NFC, whitespace collapsed), for matching and merging alike.
                 CASE WHEN base.full_access THEN ${matchedTextSql(bodyArtifact("base"))} END AS body
            FROM (${base} OFFSET 0) base OFFSET 0) b
   WHERE ${where}`;
const LIVE_MATCHED = liveMatched(LIVE_BASE, "b.title ILIKE ANY($4::text[]) OR (b.full_access AND (b.address ILIKE ANY($4::text[]) OR b.excerpt ILIKE ANY($4::text[]) OR b.body ILIKE ANY($4::text[])))");
const TEXT_MATCHED = liveMatched(MATERIAL_BASE, "b.full_access AND b.body ILIKE ANY($4::text[])");
const NOTHING_RETAINED = "SELECT NULL::text AS key, NULL::timestamptz AS at WHERE false";

type RetainedRow = { key: string; entry_id: string; space_id: string; space_name: string | null; title: string; url: string | null; published_at: string | null; at: string; first_at: string; version_count: number };
type LiveRow = { key: string; item_id: string; space_id: string; space_name: string | null; project_id: string | null; project_name: string | null; item_type: string; title: string; address: string | null; published_at: string | null; at: string; first_at: string; full_access: boolean };
type PageRow = { gkey: string; at: string; keys: string[] };

export async function searchLibrary(db: Queryable, userId: string, raw: Record<string, string | undefined>): Promise<InformationLibrarySearchList> {
  const parsed = InformationLibrarySearchQuerySchema.safeParse(raw);
  if (!parsed.success) throw new HttpError(422, "Check the search", { error: "information_library_query_invalid", code: "information_library_query_invalid" });
  const q = parsed.data;
  const cursor = decodeCursor(q.cursor);
  await assertInformationScope(db, userId, q.space_id, q.project_id);
  const scope = [userId, q.space_id ?? null, q.project_id ?? null], textOnly = q.match === "text";
  // One page of merged results, newest first by the latest time any matched copy was collected or captured. An address
  // whose full live copy has identical text to another address's joins that text's group.
  const page = (await db.query<PageRow>(
    `WITH ret AS (${textOnly ? NOTHING_RETAINED : RETAINED_MATCHED}), live AS (${textOnly ? TEXT_MATCHED : LIVE_MATCHED}),
          texts AS (SELECT key, min('text:' || text_hash) AS text_key FROM live WHERE text_hash IS NOT NULL GROUP BY key),
          rows AS (SELECT COALESCE(t.text_key, u.key) AS gkey, u.key, u.at
                     FROM (SELECT key, at FROM ret UNION ALL SELECT key, at FROM live) u LEFT JOIN texts t ON t.key=u.key),
          merged AS (SELECT gkey, max(at) AS at, array_agg(DISTINCT key) AS keys FROM rows GROUP BY gkey)
     SELECT gkey, at::text AS at, keys FROM merged
      WHERE $5::timestamptz IS NULL OR (at, gkey) < ($5::timestamptz, $6::text)
      ORDER BY at DESC, gkey DESC LIMIT $7`,
    [...scope, typedWordPatterns(q.q), cursor?.[0] ?? null, cursor?.[1] ?? null, q.limit + 1])).rows;
  const shown = page.slice(0, q.limit);
  const more = page.length > q.limit;
  const last = shown.at(-1);
  const next = more && last ? encodeCursor(last.at, last.gkey) : null;
  if (!shown.length) return { results: [], next_cursor: null };
  const groupOf = new Map<string, string>();
  for (const row of shown) for (const key of row.keys) groupOf.set(key, row.gkey);
  const wanted = [...groupOf.keys()];
  // Every copy of the chosen results, matched or not, read again through the same gates.
  const [retained, live] = await Promise.all([
    textOnly ? { rows: [] as RetainedRow[] } : db.query<RetainedRow>(`SELECT r.key, r.entry_id, r.space_id, r.space_name, r.title, r.url, r.version_count,
        r.published_at::text AS published_at, r.at::text AS at, r.first_at::text AS first_at
        FROM (${RETAINED_BASE}) r WHERE r.key=ANY($4::text[]) ORDER BY r.at DESC, r.entry_id`, [...scope, wanted]),
    db.query<LiveRow>(`SELECT ${LIVE_KEY} AS key, b.item_id, b.space_id, b.space_name, b.project_id, b.project_name, b.item_type, b.title, b.address,
        b.full_access, b.published_at::text AS published_at, b.at::text AS at, b.first_at::text AS first_at
        FROM (${textOnly ? MATERIAL_BASE : LIVE_BASE}) b WHERE ${LIVE_KEY}=ANY($4::text[]) ORDER BY b.full_access DESC, b.at DESC, b.item_id`, [...scope, wanted]),
  ]);
  // The person's own reading of every copy shown: Reading state and star, and the Reader's furthest progress.
  const itemIds = [...new Set(live.rows.map(r => r.item_id))];
  const entryIds = retained.rows.map(r => r.entry_id);
  const reading = (await db.query<{ item_id: string; space_id: string; entry_id: string | null; read_status: string | null; favorite: boolean | null }>(
    `WITH items AS (
       SELECT x.id AS item_id, x.space_id, NULL::varchar AS entry_id FROM source_items x WHERE x.id=ANY($2::varchar[])
       UNION ALL
       SELECT o.source_item_id, o.space_id, o.entry_id FROM information_library_origins o WHERE o.entry_id=ANY($3::varchar[])
     )
     SELECT i.item_id, i.space_id, i.entry_id, st.read_status, st.favorite
       FROM items i
       LEFT JOIN source_item_user_states st ON st.space_id=i.space_id AND st.source_item_id=i.item_id AND st.user_id=$1`,
    [userId, itemIds, entryIds])).rows;
  const progress = await readingProgress(db, userId, reading.map(r => ({ space_id: r.space_id, source_item_id: r.item_id })));
  const byItem = new Map<string, typeof reading>();
  const byEntry = new Map<string, typeof reading>();
  for (const r of reading) {
    if (r.entry_id) byEntry.set(r.entry_id, [...(byEntry.get(r.entry_id) ?? []), r]);
    else byItem.set(r.item_id, [...(byItem.get(r.item_id) ?? []), r]);
  }
  const results: InformationLibrarySearchResult[] = shown.flatMap(({ gkey }) => {
    const kept = retained.rows.filter(r => groupOf.get(r.key) === gkey);
    const copies = live.rows.filter(r => groupOf.get(r.key) === gkey);
    // Removed between the two reads: nothing left to show (never a result without a time or a place).
    if (!kept.length && !copies.length) return [];
    const states = [...kept.flatMap(r => byEntry.get(r.entry_id) ?? []), ...copies.flatMap(r => byItem.get(r.item_id) ?? [])];
    const status = states.map(s => s.read_status ?? "unread").sort((a, b) => (READ_RANK[a] ?? 3) - (READ_RANK[b] ?? 3))[0] ?? "unread";
    const times = [...kept.map(r => [r.first_at, r.at]), ...copies.map(r => [r.first_at, r.at])].flat().filter((t): t is string => Boolean(t)).sort();
    if (!times.length) return [];
    const full = copies.filter(c => c.full_access);
    return [{
      key: gkey,
      // A full copy's title first, then a retained copy's, then a summary copy's (a title is all a summary shows).
      title: full.find(c => c.title)?.title ?? kept[0]?.title ?? copies[0]?.title ?? null,
      // Only an address the person may see: a retained copy's or a full copy's, never a summary copy's.
      url: kept[0]?.url ?? full.find(c => c.address)?.address ?? null,
      published_at: [...kept, ...full].map(r => r.published_at).filter((t): t is string => Boolean(t)).sort()[0] ?? null,
      first_seen_at: times[0]!, last_seen_at: times.at(-1)!,
      retained: kept.map(r => ({ entry_id: r.entry_id, space_id: r.space_id, space_name: r.space_name, captured_at: r.at, version_count: r.version_count, freshness: "retained" as const, trust: "public_capture" as const })),
      live: copies.map(r => ({
        space_id: r.space_id, space_name: r.space_name, project: r.project_id ? { id: r.project_id, name: r.project_name ?? "" } : null,
        source_item_id: r.item_id, item_type: r.item_type, full_access: r.full_access,
        reader_path: r.full_access ? libraryLinkReaderPath(r.space_id, r.item_id, r.project_id) : null, collected_at: r.at,
        freshness: "live" as const, trust: "original_permission" as const,
      })),
      freshness: copies.length ? "live" : "retained",
      trust: kept.length ? "public_capture" : "original_permission",
      read_status: status as InformationLibrarySearchResult["read_status"],
      progress: Math.min(1, Math.max(0, ...states.map(s => progress.get(s.item_id)?.furthest ?? 0))),
      favorite: states.some(s => s.favorite === true),
    }];
  });
  return { results, next_cursor: next };
}
