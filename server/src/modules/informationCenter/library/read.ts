import {
  InformationLibraryQuerySchema, libraryLinkReaderPath,
  type InformationLibraryEntryDetail, type InformationLibraryEntrySummary, type InformationLibraryList, type InformationLibraryOrigin,
} from "@rainver/protocol";
import type { PoolClient } from "../../../db/pool.js";
import { contentReadSql, projectReadAccessSql } from "../../access/contentAccessSql.js";
import { spaceAllowsCopyOut } from "../../capture/relocation.js";
import { ContentAccessAuditService } from "../../contentAccess/audit.js";
import { HttpError, withQueryableTransaction, type Queryable } from "../../routeUtils/common.js";
import { strictTimestamp } from "../keys.js";
import { goalItemReadableSql, goalVisibleSql } from "../../sources/goals/itemVisibility.js";
import { ACTIVE_MEMBER_SQL, sameTextGroup } from "./intake.js";
import { assertInformationScope } from "../readModel.js";
import { diffLines } from "./diff.js";
import { matchedTextSql, typedWordPatterns } from "./typedWords.js";

/**
 * Person-scoped reads of the Information Library (SECURITY_AND_ACCESS_BOUNDARIES §8b). The only gate on the retained
 * text is the entry's own: its owner, while an active member of the Space it was collected in. That gate is
 * independent of the follow, Project and Source; leaving the Space hides it (B4). Labels about where it came from
 * (follow, Project, Source name) are shown only while the owner still reads that follow, Project or Source.
 */
const VISIBLE_SQL = `e.owner_user_id=$1 AND ${ACTIVE_MEMBER_SQL("e.space_id", "$1")}`;

interface EntryRow {
  id: string; space_id: string; space_name: string | null; space_kind: "personal" | "household" | "team"; title: string; canonical_url: string | null;
  status: "retained" | "removed" | "blocked"; retention_basis: "follow" | "favorite" | "kept"; published_at: string | null;
  first_retained_at: string; last_collected_at: string; recollected_at: string | null; byte_size: number | null; excerpt: string | null;
  version_count: number; group_ids: string[]; sort_at: string;
}

// The excerpt reads only a prefix of the stored text (a slice of the compressed value), never the whole body.
const ENTRY_COLUMNS = `e.id,e.space_id,sp.name AS space_name,sp.type AS space_kind,e.title,e.canonical_url,e.status,e.retention_basis,
  e.published_at::text,e.first_retained_at::text,e.last_collected_at::text,e.recollected_at::text,b.byte_size,
  left(btrim(regexp_replace(substr(b.body_text,1,600),'[[:space:]]+',' ','g')),280) AS excerpt,
  (SELECT count(*)::int FROM information_library_versions vc WHERE vc.entry_id=e.id) AS version_count`;

const encodeCursor = (at: string, id: string) => Buffer.from(JSON.stringify([at, id])).toString("base64url");
const cursorInvalid = () => new HttpError(422, "Start the list again", { error: "information_library_cursor_invalid", code: "information_library_cursor_invalid" });
function decodeCursor(cursor: string | undefined): [string, string] | null {
  if (!cursor) return null;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw cursorInvalid();
  }
  if (Array.isArray(value) && value.length === 2 && strictTimestamp(value[0]) && typeof value[1] === "string" && /^[0-9a-f-]{1,36}$/i.test(value[1])) return value as [string, string];
  throw cursorInvalid();
}

async function originsOf(db: Queryable, userId: string, entryIds: string[]): Promise<Map<string, InformationLibraryOrigin[]>> {
  const rows = (await db.query<InformationLibraryOrigin & { entry_id: string }>(
    `SELECT o.entry_id,o.source_item_id,o.basis,
            CASE WHEN g.id IS NOT NULL AND ${goalVisibleSql("g", "$1")} THEN o.goal_id END AS goal_id,
            CASE WHEN o.project_id IS NOT NULL AND ${projectReadAccessSql("o.space_id", "o.project_id", "$1")} THEN o.project_id END AS project_id,
            CASE WHEN o.project_id IS NOT NULL AND ${projectReadAccessSql("o.space_id", "o.project_id", "$1")} THEN p.name END AS project_name,
            CASE WHEN sc.id IS NOT NULL AND sc.deleted_at IS NULL AND sc.status<>'archived' AND ${contentReadSql("source_connection", "sc", "$1", { includeOversight: false })} THEN o.source_name END AS source_name,
            NULL::text AS source_url,o.first_collected_at::text,o.last_collected_at::text
       FROM information_library_origins o
       LEFT JOIN projects p ON p.id=o.project_id AND p.space_id=o.space_id
       LEFT JOIN source_goals g ON g.id=o.goal_id AND g.space_id=o.space_id
       LEFT JOIN source_connections sc ON sc.id=o.source_connection_id AND sc.space_id=o.space_id
      WHERE o.entry_id=ANY($2::varchar[]) ORDER BY o.first_collected_at, o.id`, [userId, entryIds])).rows;
  const out = new Map<string, InformationLibraryOrigin[]>();
  for (const { entry_id, ...origin } of rows) out.set(entry_id, [...(out.get(entry_id) ?? []), origin]);
  return out;
}

/** The owner's own Reading state of the origin items, reused rather than duplicated. */
async function readingOf(db: Queryable, userId: string, entryIds: string[]): Promise<Map<string, { read_status: string; favorite: boolean }>> {
  const rows = (await db.query<{ entry_id: string; read_status: string; favorite: boolean }>(
    `SELECT o.entry_id,
            (array_agg(st.read_status ORDER BY CASE st.read_status WHEN 'discussed' THEN 0 WHEN 'read' THEN 1 WHEN 'skimmed' THEN 2 ELSE 3 END))[1] AS read_status,
            bool_or(st.favorite) AS favorite
       FROM information_library_origins o
       JOIN source_item_user_states st ON st.space_id=o.space_id AND st.source_item_id=o.source_item_id AND st.user_id=$1
      WHERE o.entry_id=ANY($2::varchar[]) GROUP BY o.entry_id`, [userId, entryIds])).rows;
  return new Map(rows.map(r => [r.entry_id, { read_status: r.read_status, favorite: r.favorite }]));
}

const READ_RANK: Record<string, number> = { discussed: 0, read: 1, skimmed: 2 };

/**
 * A Project view (`projectId`) shows only that Project's origins of each result (never another Project's name or way
 * back) and marks a result `scope_partial` when its merged copies reach beyond the Project — another entry of the
 * same text without an origin there, or an origin elsewhere — since removing or blocking acts on the whole result.
 */
async function summaries(db: Queryable, userId: string, rows: EntryRow[], projectId: string | null = null): Promise<InformationLibraryEntrySummary[]> {
  const all = [...new Set(rows.flatMap(r => r.group_ids ?? [r.id]))];
  const [origins, reading] = await Promise.all([originsOf(db, userId, all), readingOf(db, userId, all)]);
  // Every origin's raw Project (readable or not), to know whether a result stays inside the Project view.
  const rawProjects = projectId ? new Map((await db.query<{ entry_id: string; projects: (string | null)[] }>(
    `SELECT entry_id, array_agg(project_id) AS projects FROM information_library_origins WHERE entry_id=ANY($1::varchar[]) GROUP BY entry_id`, [all])).rows.map(r => [r.entry_id, r.projects])) : null;
  return rows.map(row => {
    const group = row.group_ids ?? [row.id];
    const partial = rawProjects ? group.some(id => { const p = rawProjects.get(id) ?? []; return !p.length || p.some(x => x !== projectId); }) : false;
    // One merged result reads as one: the furthest reading state and any star across its addresses.
    const states = group.map(id => reading.get(id)).filter((s): s is { read_status: string; favorite: boolean } => Boolean(s));
    const furthest = states.map(s => s.read_status).sort((a, b) => (READ_RANK[a] ?? 3) - (READ_RANK[b] ?? 3))[0];
    return {
      id: row.id, space_id: row.space_id, space_name: row.space_name, space_kind: row.space_kind, title: row.title, url: row.canonical_url,
      status: row.status, basis: row.retention_basis, published_at: row.published_at, first_retained_at: row.first_retained_at,
      last_collected_at: row.last_collected_at, recollected_at: row.recollected_at, version_count: row.version_count,
      byte_size: row.byte_size ?? 0, excerpt: row.excerpt, read_status: (furthest ?? "unread") as InformationLibraryEntrySummary["read_status"],
      favorite: states.some(s => s.favorite),
      // Identical text found at several addresses is one result that keeps every origin.
      origins: group.flatMap(id => origins.get(id) ?? []).filter(o => !projectId || o.project_id === projectId),
      same_text_entry_ids: group.filter(id => id !== row.id),
      scope_partial: partial,
    };
  });
}

export async function readLibrary(db: Queryable, userId: string, raw: Record<string, string | undefined>): Promise<InformationLibraryList> {
  const parsed = InformationLibraryQuerySchema.safeParse(raw);
  if (!parsed.success) throw new HttpError(422, "Check the filters", { error: "information_library_query_invalid", code: "information_library_query_invalid" });
  const q = parsed.data;
  const cursor = decodeCursor(q.cursor);
  await assertInformationScope(db, userId, q.space_id, q.project_id);
  // Merged same-text results are formed over every entry of the list's status first and only then filtered, so a
  // filtered list still names each result's whole group (what remove/block must cover), never just its matching part.
  const rows = (await db.query<EntryRow>(
    `WITH visible AS (
       SELECT ${ENTRY_COLUMNS}, v.body_hash AS current_hash, e.last_collected_at AS collected_ts, e.first_retained_at AS retained_ts,
              -- In a Project view only an entry with an origin in that Project (still read) may represent its result:
              -- its detail is read in that Project's scope, and it never carries another place's title or address.
              ($4::varchar IS NULL OR EXISTS (SELECT 1 FROM information_library_origins so WHERE so.entry_id=e.id AND so.project_id=$4
                 AND ${projectReadAccessSql("so.space_id", "$4", "$1")})) AS in_scope,
              (($3::varchar IS NULL OR e.space_id=$3)
                AND ($4::varchar IS NULL OR EXISTS (SELECT 1 FROM information_library_origins po WHERE po.entry_id=e.id AND po.project_id=$4
                      AND ${projectReadAccessSql("po.space_id", "$4", "$1")}))
                AND ($5::text IS NULL OR e.retention_basis=$5 OR EXISTS (SELECT 1 FROM information_library_origins bo WHERE bo.entry_id=e.id AND bo.basis=$5))
                AND ($6::text[] IS NULL OR e.title ILIKE ANY($6::text[]) OR e.canonical_url ILIKE ANY($6::text[])
                      -- any retained version: a text that changed since is still found by what it said then
                      OR EXISTS (SELECT 1 FROM information_library_versions hv JOIN information_library_bodies hb ON hb.id=hv.body_id AND hb.space_id=hv.space_id
                                  WHERE hv.entry_id=e.id AND ${matchedTextSql("hb.body_text")} ILIKE ANY($6::text[])))) AS matched
         FROM information_library_entries e
         JOIN spaces sp ON sp.id=e.space_id
         LEFT JOIN information_library_versions v ON v.id=e.current_version_id AND v.space_id=e.space_id
         LEFT JOIN information_library_bodies b ON b.id=v.body_id AND b.space_id=v.space_id
        WHERE ${VISIBLE_SQL} AND e.status=$2
          AND ($3::varchar IS NULL OR e.space_id=$3)
     ), grouped AS (
       SELECT visible.*,
              first_value(id) OVER w_first AS rep_id,
              array_agg(id) OVER w_all AS group_ids,
              bool_or(matched) OVER w_all AS group_matched,
              max(collected_ts) OVER w_all AS sort_ts
         FROM visible
       WINDOW w_all AS (PARTITION BY space_id, COALESCE(current_hash, id)),
              w_first AS (PARTITION BY space_id, COALESCE(current_hash, id) ORDER BY in_scope DESC, retained_ts, id ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
     )
     SELECT *, sort_ts::text AS sort_at FROM grouped
      WHERE id=rep_id AND in_scope AND group_matched AND ($7::timestamptz IS NULL OR (sort_ts, id) < ($7::timestamptz, $8::varchar))
      ORDER BY sort_ts DESC, id DESC LIMIT $9`,
    [userId, q.status, q.space_id ?? null, q.project_id ?? null, q.basis ?? null, q.q ? typedWordPatterns(q.q) : null,
      cursor?.[0] ?? null, cursor?.[1] ?? null, q.limit + 1])).rows;
  const page = rows.slice(0, q.limit);
  // Usage describes the same scope as the list: a Project's (or one Space's) view counts only the copies with an origin
  // in that Project (still readable) or that Space, never the whole personal library.
  const scoped = !!(q.space_id || q.project_id);
  const usage = (await db.query<{ entries: number; versions: number; text_bytes: string; stored_bytes: string }>(
    `WITH scope AS (
       SELECT e.id FROM information_library_entries e
        WHERE ${VISIBLE_SQL} AND e.status='retained' AND ($2::varchar IS NULL OR e.space_id=$2)
          AND ($3::varchar IS NULL OR EXISTS (SELECT 1 FROM information_library_origins po WHERE po.entry_id=e.id AND po.project_id=$3
                AND ${projectReadAccessSql("po.space_id", "$3", "$1")}))
     ), bodies AS (
       SELECT b.byte_size,b.body_text FROM information_library_bodies b
        WHERE b.owner_user_id=$1 AND ${ACTIVE_MEMBER_SQL("b.space_id", "$1")}
          AND (NOT $4::boolean OR EXISTS (SELECT 1 FROM information_library_versions sv JOIN scope ON scope.id=sv.entry_id WHERE sv.body_id=b.id))
     )
     SELECT (SELECT count(*)::int FROM scope) AS entries,
            (SELECT count(*)::int FROM information_library_versions v JOIN scope ON scope.id=v.entry_id) AS versions,
            COALESCE(sum(byte_size),0)::text AS text_bytes, COALESCE(sum(pg_column_size(body_text)),0)::text AS stored_bytes
       FROM bodies`, [userId, q.space_id ?? null, q.project_id ?? null, scoped])).rows[0]!;
  return {
    entries: await summaries(db, userId, page, q.project_id ?? null),
    next_cursor: rows.length > q.limit ? encodeCursor(page.at(-1)!.sort_at, page.at(-1)!.id) : null,
    usage: { entries: usage.entries, versions: usage.versions, text_bytes: Number(usage.text_bytes), stored_bytes: Number(usage.stored_bytes) },
  };
}

/**
 * One retained result. In a Project view (`space_id` + `project_id`, both required together) the Project read is
 * checked first and the entry must belong to that Space and have an origin in that Project, else it is not found —
 * a Project the person no longer reads refuses at once. Its origins and live Reader link then come from that Project
 * only, and `scope_partial` says whether the whole result reaches beyond it.
 */
export async function readLibraryEntry(db: Queryable, userId: string, entryId: string, raw: Record<string, string | undefined>): Promise<InformationLibraryEntryDetail> {
  const spaceId = raw.space_id || null, projectId = raw.project_id || null;
  const idLike = (v: string | null) => v === null || /^[0-9a-f-]{1,36}$/i.test(v);
  if (!idLike(entryId)) throw new HttpError(404, "Library entry not found");
  if (!idLike(spaceId) || !idLike(projectId) || (projectId && !spaceId)) {
    throw new HttpError(422, "Check the filters", { error: "information_library_query_invalid", code: "information_library_query_invalid" });
  }
  await assertInformationScope(db, userId, spaceId ?? undefined, projectId ?? undefined);
  const row = (await db.query<EntryRow>(
    `SELECT ${ENTRY_COLUMNS}, ARRAY[e.id] AS group_ids, e.last_collected_at::text AS sort_at, e.current_version_id
       FROM information_library_entries e JOIN spaces sp ON sp.id=e.space_id
       LEFT JOIN information_library_versions v ON v.id=e.current_version_id AND v.space_id=e.space_id
       LEFT JOIN information_library_bodies b ON b.id=v.body_id AND b.space_id=v.space_id
      WHERE e.id=$2 AND ${VISIBLE_SQL} AND e.status='retained'
        AND ($3::varchar IS NULL OR e.space_id=$3)
        AND ($4::varchar IS NULL OR EXISTS (SELECT 1 FROM information_library_origins po WHERE po.entry_id=e.id AND po.project_id=$4
              AND ${projectReadAccessSql("po.space_id", "$4", "$1")}))`, [userId, entryId, spaceId, projectId])).rows[0] as (EntryRow & { current_version_id: string | null }) | undefined;
  if (!row) throw new HttpError(404, "Library entry not found");
  // The detail is the same merged result the list shows: its reading state, star and every origin across the
  // addresses with this text; removing it from here acts on the same set.
  row.group_ids = await sameTextGroup(db, userId, [entryId]);
  const versions = (await db.query<{ id: string; captured_at: string; byte_size: number }>(
    `SELECT v.id,v.captured_at::text,b.byte_size FROM information_library_versions v
       JOIN information_library_bodies b ON b.id=v.body_id AND b.space_id=v.space_id
      WHERE v.entry_id=$1 ORDER BY v.captured_at, v.id`, [entryId])).rows;
  const chosenId = raw.version ?? row.current_version_id;
  const chosen = versions.find(v => v.id === chosenId);
  if (!chosen) throw new HttpError(404, "Library version not found", { error: "information_library_version_not_found", code: "information_library_version_not_found" });
  const from = raw.compare ? versions.find(v => v.id === raw.compare) : undefined;
  if (raw.compare && !from) throw new HttpError(404, "Library version not found", { error: "information_library_version_not_found", code: "information_library_version_not_found" });
  // Only the texts shown or compared are read.
  const texts = new Map((await db.query<{ id: string; body_text: string }>(
    `SELECT v.id,b.body_text FROM information_library_versions v JOIN information_library_bodies b ON b.id=v.body_id AND b.space_id=v.space_id
      WHERE v.entry_id=$1 AND v.id=ANY($2::varchar[])`, [entryId, [chosen.id, ...(from ? [from.id] : [])]])).rows.map(r => [r.id, r.body_text]));
  // The live Reader only for an origin the owner still reads in full through its own gate (in a Project view, one of
  // that Project's origins, opened in that Project).
  const live = (await db.query<{ space_id: string; source_item_id: string }>(
    `SELECT o.space_id,o.source_item_id FROM information_library_origins o JOIN source_items i ON i.id=o.source_item_id AND i.space_id=o.space_id
      WHERE o.entry_id=ANY($1::varchar[]) AND ${goalItemReadableSql("i", "$2", true)} AND ($3::varchar IS NULL OR o.project_id=$3)
      ORDER BY o.last_collected_at DESC LIMIT 1`, [row.group_ids, userId, projectId])).rows[0];
  return {
    entry: (await summaries(db, userId, [row], projectId))[0]!,
    versions: versions.map(v => ({ id: v.id, captured_at: v.captured_at, byte_size: v.byte_size, current: v.id === row.current_version_id })),
    version_id: chosen.id,
    text: texts.get(chosen.id) ?? "",
    compare: from ? { from_version_id: from.id, lines: diffLines(texts.get(from.id) ?? "", texts.get(chosen.id) ?? "") } : null,
    live_reader_path: live ? libraryLinkReaderPath(live.space_id, live.source_item_id, projectId) : null,
  };
}

const EXPORT_PAGE = 500;
/** One export file holds at most this many entries; a larger library is refused explicitly, never cut silently. */
export const EXPORT_MAX_ENTRIES = 20000;

/**
 * The owner's own retained copies as JSON, through the same gate. Copies from a household or team Space leave that
 * Space here, so they are exported only while the Space allows members to copy content out
 * (`member_copy_out_enabled`, the same setting relocation obeys); withheld Spaces are listed with their counts, never
 * dropped silently. Each exported shared-Space original is recorded as a read of its Source item for that item's
 * owner (B11: only when the reader is another person).
 */
export async function exportLibrary(db: Queryable, userId: string, raw: Record<string, string | undefined> = {}): Promise<unknown> {
  // Count, limit check and every page read one snapshot: entries retained or removed while the export runs can neither
  // push it past the limit it was checked against nor appear twice or go missing between pages.
  return withSnapshot(db, snapshot => exportInSnapshot(snapshot, userId, raw));
}

async function withSnapshot<T>(db: Queryable, fn: (db: Queryable) => Promise<T>): Promise<T> {
  const pool = db as Queryable & { connect?: () => Promise<PoolClient>; release?: () => void };
  // Already inside a caller's transaction (or a checked-out client): that transaction is the snapshot.
  if (typeof pool.release === "function" || typeof pool.connect !== "function") return withQueryableTransaction(db, fn);
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function exportInSnapshot(db: Queryable, userId: string, raw: Record<string, string | undefined>): Promise<unknown> {
  const spaceFilter = raw.space_id || null;
  if (spaceFilter !== null && !/^[0-9a-f-]{1,36}$/i.test(spaceFilter)) throw new HttpError(422, "Check the filters", { error: "information_library_query_invalid", code: "information_library_query_invalid" });
  const spaces = (await db.query<{ space_id: string; space_name: string | null; space_kind: string; entries: number }>(
    `SELECT e.space_id,sp.name AS space_name,sp.type AS space_kind,count(*)::int AS entries
       FROM information_library_entries e JOIN spaces sp ON sp.id=e.space_id
      WHERE ${VISIBLE_SQL} AND e.status='retained' AND ($2::varchar IS NULL OR e.space_id=$2)
      GROUP BY e.space_id,sp.name,sp.type ORDER BY sp.name,e.space_id`, [userId, spaceFilter])).rows;
  const allowed: typeof spaces = [], withheld: { space_id: string; space_name: string | null; entries: number }[] = [];
  for (const space of spaces) {
    if (space.space_kind === "personal" || await spaceAllowsCopyOut(db, space.space_id)) allowed.push(space);
    else withheld.push({ space_id: space.space_id, space_name: space.space_name, entries: space.entries });
  }
  const total = allowed.reduce((n, s) => n + s.entries, 0);
  if (total > EXPORT_MAX_ENTRIES) {
    // The refusal names what can actually be done: each exportable Space with its count and whether it fits one file
    // (`?space_id=`). A single Space over the limit cannot be exported here, and says so rather than suggesting it.
    throw new HttpError(413, spaceFilter ? "This Space holds more than one export can contain" : "Export one Space at a time", {
      error: "information_library_export_too_large", code: "information_library_export_too_large", limit: EXPORT_MAX_ENTRIES, entries: total,
      spaces: allowed.map(s => ({ space_id: s.space_id, space_name: s.space_name, entries: s.entries, exportable: s.entries <= EXPORT_MAX_ENTRIES })),
    });
  }
  const out: unknown[] = [];
  for (const space of allowed) {
    let after: string | null = null;
    for (;;) {
      type ExportEntry = { id: string; title: string; canonical_url: string | null; first_retained_at: string; last_collected_at: string };
      const entries: ExportEntry[] = (await db.query<ExportEntry>(
        `SELECT e.id,e.title,e.canonical_url,e.first_retained_at::text,e.last_collected_at::text
           FROM information_library_entries e
          WHERE ${VISIBLE_SQL} AND e.status='retained' AND e.space_id=$2 AND ($3::varchar IS NULL OR e.id>$3) ORDER BY e.id LIMIT $4`,
        [userId, space.space_id, after, EXPORT_PAGE])).rows;
      if (!entries.length) break;
      const ids = entries.map(e => e.id);
      const versions = (await db.query<{ entry_id: string; captured_at: string; last_captured_at: string; body_text: string }>(
        `SELECT v.entry_id,v.captured_at::text,v.last_captured_at::text,b.body_text FROM information_library_versions v
           JOIN information_library_bodies b ON b.id=v.body_id AND b.space_id=v.space_id WHERE v.entry_id=ANY($1::varchar[]) ORDER BY v.captured_at, v.id`, [ids])).rows;
      const origins = await originsOf(db, userId, ids);
      if (space.space_kind !== "personal") {
        const items = [...new Set([...origins.values()].flat().map(o => o.source_item_id))];
        await withQueryableTransaction(db, tx => new ContentAccessAuditService(tx).recordReads({
          spaceId: space.space_id, resourceType: "source_item", resourceIds: items, viewerUserId: userId,
          accessType: "explicit_read", reason: "information_library_export",
        }));
      }
      // Never more than the limit the export was admitted under (the snapshot makes this hold; this is its guard).
      if (out.length + entries.length > EXPORT_MAX_ENTRIES) throw new HttpError(413, "Export one Space at a time", { error: "information_library_export_too_large", code: "information_library_export_too_large", limit: EXPORT_MAX_ENTRIES, entries: out.length + entries.length, spaces: [] });
      for (const e of entries) {
        out.push({
          ...e, space_id: space.space_id, space_name: space.space_name,
          origins: origins.get(e.id) ?? [],
          versions: versions.filter(v => v.entry_id === e.id).map(v => ({ captured_at: v.captured_at, last_captured_at: v.last_captured_at, text: v.body_text })),
        });
      }
      after = ids.at(-1)!;
      if (entries.length < EXPORT_PAGE) break;
    }
  }
  return { exported_at: new Date().toISOString(), entries: out, withheld_spaces: withheld };
}
