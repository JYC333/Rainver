import type { OperationActor } from "@rainver/protocol";
import { assertDirectInstructionActor } from "../systemActions/operations/actor.js";
import { hidden, OperationRefusal } from "../systemActions/operations/errors.js";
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
import { scenarioOrigin } from "../plugins/scenarioOrigin.js";
import { personAloneConversation } from "../access/personAloneConversation.js";
import { sharedProjectConversation } from "../access/sharedProjectConversation.js";
import { effectiveRunTrigger } from "../systemActions/effectiveRunTrigger.js";

export interface MonitoringTurn {
  person: string;
  spaceId: string;
  /** The conversation's Project, when it has one the person reads. */
  projectId: string | null;
  audience: "private" | "project_shared";
  /**
   * `project`: an explicit one-Project read (`monitoring.status.mine` with `project_id`): only that Project's items, read
   * and bounded within it, whoever else reads it — never the person's other work.
   */
  scope?: "project";
}

/** The Project a read is confined to (a shared conversation's, or an explicit one-Project read), else null. */
export function scopedProjectId(turn: MonitoringTurn): string | null {
  return turn.audience === "project_shared" || turn.scope === "project" ? turn.projectId : null;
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
  const shared = await sharedProjectConversation(db, run, person);
  return shared && { person, spaceId, projectId: shared.projectId, audience: "project_shared" };
}

/** The person's own direct turn, and what its conversation lets it address. */
export async function scheduleControlTurn(db: Queryable, actor: OperationActor): Promise<MonitoringTurn> {
  if (actor.principal.kind !== "agent" || !actor.run_id || !actor.on_behalf_of_user_id) throw hidden();
  await assertDirectInstructionActor(db, actor);
  const turn = await monitoringTurn(db, actor.run_id, actor.space_id);
  if (!turn || turn.person !== actor.on_behalf_of_user_id) {
    throw new OperationRefusal(409, "schedules", "Schedules are changed only in the person's own turn of their own conversation or of a Project conversation whose readers all read the Project. This turn is not that (someone outside the Project reads it, it was not their own message, or the conversation ended).", { code: "schedule_own_turn_required" });
  }
  return turn;
}
