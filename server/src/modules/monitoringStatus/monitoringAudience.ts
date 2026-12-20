/**
 * Who `monitoring.status.list` answers, and for whom it may speak, decided from the stored Run alone.
 *
 * - The turn must be a person's own (`manual` at the Run and at its lineage root, instructed by that person, who is
 *   still an active member). A delegated, scheduled or system Run gets nothing: its output may reach people the person
 *   never addressed, and nobody asked.
 * - `private`: the person's own conversation that only they read, now and later (`personAloneConversation`: no Room,
 *   their active conversation, a private Run of theirs, a Project they still read). Their own items of every kind may
 *   be named, with times. The same rule as `source.gmail.monitoring.status` (`ownerTurn` + `ownerOnlyConversation`).
 * - `project_shared`: any other conversation of a Project — a Room or the mainline even while the person is its only
 *   reader, since its history is shown to whoever joins later — where every reader, the person included, reads the
 *   Project. Only what every Project reader may already see is named; the person's own kinds are withheld and shown to
 *   them alone in the owner-only panel.
 * - Anything else (a Space-shared Run, a reader outside the Project, a conversation that is missing or no longer
 *   active, a Project the person no longer reads, an unknown audience): null, so nothing is said.
 */
import type { Queryable } from "../routeUtils/common.js";
import { lockActivePerson } from "../access/activePerson.js";
import { runAudience, scenarioOrigin, UNKNOWN_AUDIENCE } from "../plugins/dataAccess.js";
import { canReadProject } from "../projects/access.js";
import { personAloneConversation } from "../access/personAloneConversation.js";
import { effectiveRunTrigger } from "../systemActions/effectiveRunTrigger.js";

export interface MonitoringTurn {
  person: string;
  spaceId: string;
  /** The conversation's Project, when it has one the person reads. */
  projectId: string | null;
  audience: "private" | "project_shared";
}

interface StoredRun {
  id: string; space_id: string; project_id: string | null; visibility: string; owner_user_id: string | null; session_id: string | null;
  trigger_origin: string; delegation_id: string | null; instructed_by_agent_id: string | null; instructed_by_user_id: string | null; parent_run_id: string | null;
}

export async function monitoringTurn(db: Queryable, runId: string, spaceId: string): Promise<MonitoringTurn | null> {
  const run = (await db.query<StoredRun>(
    `SELECT id,space_id,project_id,visibility,owner_user_id,session_id,trigger_origin,delegation_id,instructed_by_agent_id,instructed_by_user_id,parent_run_id
       FROM runs WHERE id=$1 AND space_id=$2`, [runId, spaceId])).rows[0];
  const person = run?.instructed_by_user_id ?? null;
  if (!run || !person) return null;
  try { await lockActivePerson(db, spaceId, person); } catch { return null; }
  const effective = await effectiveRunTrigger(db, run);
  if (scenarioOrigin(run, effective.origin) !== "manual" || effective.instructedByUserId !== person) return null;
  const alone = await personAloneConversation(db, run, person);
  if (alone) return { person, spaceId, projectId: alone.projectId, audience: "private" };
  // Shared: an active conversation of a Project the person reads, every reader of which reads it too.
  const session = run.session_id === null ? null : (await db.query<{ project_id: string | null; status: string }>(
    `SELECT project_id,status FROM sessions WHERE id=$1 AND space_id=$2`, [run.session_id, spaceId])).rows[0];
  if (run.session_id !== null && (!session || session.status !== "active")) return null;
  if (run.project_id && session?.project_id && run.project_id !== session.project_id) return null;
  const projectId = run.project_id ?? session?.project_id ?? null;
  if (!projectId || !await canReadProject(db, spaceId, projectId, person)) return null;
  const readers = await runAudience(db, { spaceId, visibility: run.visibility, ownerUserId: run.owner_user_id, sessionId: run.session_id, runId: run.id });
  if (readers.includes(UNKNOWN_AUDIENCE) || !readers.includes(person)) return null;
  for (const reader of readers) if (!await canReadProject(db, spaceId, projectId, reader)) return null;
  return { person, spaceId, projectId, audience: "project_shared" };
}
