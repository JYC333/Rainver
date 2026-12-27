import { withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { withNoteWrites } from "../knowledge/noteWriter.js";
import { admitConsolidation, recoverInternalReviews } from "./consolidation.js";
import { activeJob, lockWorkDocsAuthority } from "./jobAuthority.js";
import { ensureStructure, syncNavigation } from "./navigation.js";
import { listWorkDocuments } from "./documents.js";
import { unreleasedSources } from "./documentSources.js";
import { leadView, leadsDue } from "./leads.js";
import { clearRecovery, recoveryDto, stopRecovery, waitingEntries } from "./recovery.js";
import { lockProjectMailConsents } from "../sources/gmail/gmailProjectResults.js";
import { recheckPrivateEntries, recheckSkippedConversations } from "./recheck.js";
import { lineageParent } from "./reconcile.js";
import { loadWorkDocSettings } from "./settings.js";
import { loadSets } from "./sets.js";

/**
 * The documents' own upkeep, when nothing new was said: what an earlier
 * release left for a person is taken up again, records kept back are judged as
 * things are now (`recheck.ts`), the required documents, indexes and overview
 * tables are brought up to date, and what only a model can bring up to date —
 * a synthesis or a line that predates its documents, a continuation point that
 * was overtaken — is asked of the organiser. It is a step of the last
 * organisation a person or their turn set off, spending and gated as that one;
 * a Project nobody ever had organised by a model gets none started here, and
 * one whose last requester may no longer write says so instead of spending as
 * anybody else. A backfill that could read nothing yet is its own requester's.
 *
 * Looked at once in a while and only after it has been quiet: a Project people
 * are working in is brought up to date by its own records. What a person just
 * allowed is due at once (`upkeepRequests.ts`).
 */
const EVERY_HOURS = 12;
const QUIET_MINUTES = 20;

export async function runWorkDocsUpkeep(pool: Queryable, limit = 5): Promise<number> {
  const due = (await pool.query<{ space_id: string; project_id: string }>(
    `SELECT w.space_id, w.project_id FROM project_work_doc_settings w JOIN projects p ON p.id=w.project_id AND p.space_id=w.space_id AND p.status='active' AND p.deleted_at IS NULL
      WHERE w.enabled AND (w.initialized_at IS NOT NULL OR EXISTS (SELECT 1 FROM project_work_doc_entries e WHERE e.space_id=w.space_id AND e.project_id=w.project_id AND e.status='pending')
          OR EXISTS (SELECT 1 FROM project_work_doc_documents d WHERE d.space_id=w.space_id AND d.project_id=w.project_id)
          OR EXISTS (SELECT 1 FROM project_work_doc_backfills b WHERE b.space_id=w.space_id AND b.project_id=w.project_id AND b.status='completed' AND jsonb_array_length(b.skipped_sessions_json)>0))
        AND (w.upkeep_checked_at IS NULL OR (w.upkeep_checked_at < now() - interval '${EVERY_HOURS} hours'
          AND NOT EXISTS (SELECT 1 FROM project_work_doc_entries e WHERE e.space_id=w.space_id AND e.project_id=w.project_id AND e.created_at > now() - interval '${QUIET_MINUTES} minutes')))
      ORDER BY w.upkeep_checked_at ASC NULLS FIRST, w.project_id LIMIT $1`, [limit],
  )).rows;
  let failed: unknown = null;
  for (const { space_id, project_id } of due) {
    try { await tendProject(pool, space_id, project_id); }
    // One Project that cannot be tended holds none of the others up; it has its turn again with everybody's.
    catch (error) { failed ??= error; await pool.query(`UPDATE project_work_doc_settings SET upkeep_checked_at=now() WHERE space_id=$1 AND project_id=$2`, [space_id, project_id]); }
  }
  if (failed) throw failed;
  return due.length;
}

export async function tendProject(db: Queryable, spaceId: string, projectId: string): Promise<Record<string, unknown>> {
  return withQueryableTransaction(db, async tx => {
    const last = (await tx.query<{ user_id: string; run_id: string | null }>(
      `SELECT requested_by_user_id AS user_id, run_id FROM project_work_doc_jobs WHERE space_id=$1 AND project_id=$2 AND run_id IS NOT NULL ORDER BY created_at DESC LIMIT 1`, [spaceId, projectId])).rows[0];
    const authority = last ? await lockWorkDocsAuthority(tx, spaceId, projectId, last.user_id) : null;
    if (!last) await tx.query(`SELECT 1 FROM projects WHERE space_id=$1 AND id=$2 FOR SHARE`, [spaceId, projectId]);
    await lockProjectMailConsents(tx, spaceId, projectId);
    const settings = await loadWorkDocSettings(tx, spaceId, projectId, { lock: "update" });
    if (!settings?.enabled) return { skipped: "disabled" };
    if (await activeJob(tx, spaceId, projectId)) return { skipped: "active" };
    await tx.query(`UPDATE project_work_doc_settings SET upkeep_checked_at=now() WHERE space_id=$1 AND project_id=$2`, [spaceId, projectId]);
    const recovered = await recoverInternalReviews(tx, spaceId, projectId);
    const rechecked = await recheckPrivateEntries(tx, spaceId, projectId);
    // Documents written before there was a structure get one as well.
    const written = settings.initialized_at !== null || (await listWorkDocuments(tx, spaceId, projectId, "all")).length > 0;
    if (written) {
      await withNoteWrites(tx, async scope => {
        await ensureStructure(scope, settings);
        for (const set of [...await loadSets(tx, (await loadWorkDocSettings(tx, spaceId, projectId))!)].reverse()) await syncNavigation(scope, set, { runId: null, ensureLeads: true });
      });
    }
    const reread = await recheckSkippedConversations(tx, settings);
    if (authority === "not_writer") await sayWhoIsMissing(tx, spaceId, projectId);
    const started = reread ?? (!last ? "nobody_organised_yet" : (await admitConsolidation(tx, { spaceId, projectId, requesterUserId: last.user_id, trigger: { kind: "upkeep", parentRunId: await lineageParent(tx, spaceId, last.run_id!) } })).outcome);
    return { recovered, ...rechecked, started };
  });
}

/**
 * Something waits for the organiser, and the person whose request the upkeep continues may no longer write here: said
 * with the documents, and gone again when nothing waits or somebody who may write asks for an organisation.
 */
async function sayWhoIsMissing(db: Queryable, spaceId: string, projectId: string): Promise<void> {
  const settings = (await loadWorkDocSettings(db, spaceId, projectId))!, docs = await listWorkDocuments(db, spaceId, projectId, "all");
  const held = new Set((await unreleasedSources(db, spaceId, docs.map(doc => doc.note_id))).keys()), due = leadsDue(leadView(docs, held, false), await loadSets(db, settings));
  const waits = due.gists.length > 0 || due.summaries.length > 0 || (await waitingEntries(db, settings)).any, said = recoveryDto(settings);
  if (waits && !said) await stopRecovery(db, spaceId, projectId, "not_allowed");
  else if (!waits && said?.state === "stopped" && said.reason === "not_allowed") await clearRecovery(db, spaceId, projectId);
}
