import type { Queryable } from "../routeUtils/common.js";
import { admitBackfill, readingOf } from "./backfill.js";
import { openBackfills, patchBackfill, readBackfill, type BackfillRow } from "./backfillPlan.js";
import { ENTRY_COLUMNS, insertEntries, type WorkDocEntryRow } from "./entries.js";
import { executionIdentity } from "./executionIdentity.js";
import { entryVerdicts, lockWorkDocsAuthority } from "./jobAuthority.js";
import type { WorkDocSettingsRow } from "./settings.js";

/** Private records judged at a time, and how many times in one look; the ones looked at longest ago come first, so none is passed over for good. */
const PAGE = 200, PAGES = 10;

/**
 * Judges again what was kept private for its sources, as things are now: its
 * owner allowed the mailbox, lifted a mark, or an earlier release kept a whole
 * conversation back for one read. What is allowed becomes a Project record of
 * its own, checked for repetition like any other; the private one is closed as
 * its source and never turned public itself. What still is not keeps its
 * owner, now with the reason. A record its owner settled is left alone, and
 * so is one kept back only for who reads its conversation. The caller holds
 * the Project's setting row.
 */
export async function recheckPrivateEntries(db: Queryable, spaceId: string, projectId: string): Promise<{ admitted: number; duplicates: number; kept: number }> {
  const found = { admitted: 0, duplicates: 0, kept: 0 };
  const began = (await db.query<{ at: string }>(`SELECT clock_timestamp()::text AS at`)).rows[0]!.at;
  for (let page = 0; page < PAGES; page++) if (await recheckPage(db, spaceId, projectId, began, found) < PAGE) break;
  return found;
}

/** Judges the next records not looked at since this look began. Returns how many there were. */
async function recheckPage(db: Queryable, spaceId: string, projectId: string, began: string, found: { admitted: number; duplicates: number; kept: number }): Promise<number> {
  const rows = (await db.query<WorkDocEntryRow>(
    `SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e
      WHERE e.space_id=$1 AND e.project_id=$2 AND e.audience='private' AND e.status='pending' AND e.decided_by_user_id IS NULL AND e.source_kind IN ('conversation','backfill')
        AND e.restriction IS DISTINCT FROM 'conversation_audience' AND e.updated_at < $3::timestamptz
        AND NOT EXISTS (SELECT 1 FROM project_work_doc_entries later WHERE later.space_id=e.space_id AND later.source_entry_id=e.id)
      ORDER BY e.updated_at, e.id LIMIT ${PAGE} FOR UPDATE SKIP LOCKED`, [spaceId, projectId, began],
  )).rows;
  const verdicts = await entryVerdicts(db, spaceId, projectId, rows);
  for (const row of rows) {
    const verdict = verdicts.get(row.id)!;
    if (!verdict.admitted) {
      // Looked at now, so the ones not looked at yet come first the next time.
      await db.query(`UPDATE project_work_doc_entries SET restriction=$3, held_sources_json=$4::jsonb, updated_at=clock_timestamp() WHERE space_id=$1 AND id=$2`, [spaceId, row.id, verdict.restriction, JSON.stringify(verdict.sources)]);
      found.kept++;
      continue;
    }
    const { inserted, duplicates } = await insertEntries(db, spaceId, projectId, [{
      kind: row.kind, summary: row.summary, detail: row.detail, topic: row.topic, sourceKind: row.source_kind, sourceSessionId: row.source_session_id, sourceRunId: row.source_run_id,
      sourceMessageId: row.source_message_id, sourceEntryId: row.id, sourceOccurredAt: row.source_occurred_at, audience: "project", ownerUserId: row.owner_user_id, heldSources: verdict.sources,
    }]);
    await db.query(`UPDATE project_work_doc_entries SET status='discarded', decided_at=now(), updated_at=now() WHERE space_id=$1 AND id=$2`, [spaceId, row.id]);
    found.admitted += inserted.length; found.duplicates += duplicates;
  }
  return rows.length;
}

/**
 * Reads conversations again that a finished backfill left out, once they may
 * be read: under that person's own request, while they may still make it, over its range, on the executor
 * they agreed to, and each only once. That includes a range nothing of which
 * could be read when it was asked for. Whoever changed what organises asks anew.
 */
export async function recheckSkippedConversations(db: Queryable, settings: WorkDocSettingsRow): Promise<string | null> {
  const { space_id: spaceId, project_id: projectId } = settings;
  const identity = await executionIdentity(db, settings);
  if (!identity) return null;
  const waiting = (await db.query<{ id: string }>(
    `SELECT id FROM project_work_doc_backfills WHERE space_id=$1 AND project_id=$2 AND status='completed' AND jsonb_array_length(skipped_sessions_json)>0 AND route_hash=$3 AND credential_hash=$4
      ORDER BY requested_by_user_id, project_work_doc_backfills.created_at, id`, [spaceId, projectId, identity.route, identity.credential])).rows;
  const busy = new Map<string, boolean>(), may = new Map<string, boolean>();
  for (const { id } of waiting) {
    const row = await readBackfill(db, spaceId, id, { lock: true }), userId = row?.requested_by_user_id;
    if (!row || !userId || row.status !== "completed") continue;
    if (!busy.has(userId)) busy.set(userId, (await openBackfills(db, spaceId, projectId, { userId })).length > 0);
    if (busy.get(userId)) continue;
    // Somebody who may no longer ask here holds nobody else's back. Only that is passed over: whatever else fails is still told.
    if (!may.has(userId)) may.set(userId, await lockWorkDocsAuthority(db, spaceId, projectId, userId) === "ok");
    if (!may.get(userId)) continue;
    const open = await fullyReadable(db, row);
    if (!open.length) continue;
    const again = await admitBackfill(db, { spaceId, projectId, requesterUserId: userId, from: row.range_from, to: row.range_to, scope: row.scope, onlySessions: open });
    if (again.outcome === "already_active") return null;
    if (again.outcome !== "queued" && again.outcome !== "nothing_found") continue;
    await patchBackfill(db, row, { skipped_sessions_json: row.skipped_sessions_json.filter(session => !open.includes(session)) });
    if (again.outcome === "queued") return again.jobId;
  }
  return null;
}

async function fullyReadable(db: Queryable, row: BackfillRow): Promise<string[]> {
  const open: string[] = [];
  for (const id of row.skipped_sessions_json) {
    const reading = await readingOf(db, row.space_id, row.project_id, row.requested_by_user_id, row.scope, id);
    if (typeof reading !== "string" && !reading.only) open.push(id);
  }
  return open;
}
