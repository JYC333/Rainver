import { requireDatabaseReadAuthority } from "../../db/readAuthority.js";
/**
 * The work subject of every recurring kind (ADR 0040 stage 2): what `decideWorkAuthority` needs to decide for one item
 * of one `monitoring.status.list` category — its explicit ownership, Project, personal owner, explicit manager
 * restriction and status — read from the kind's own row. Visibility filters are not applied here: the decision is the
 * filter (`not_visible` for anyone it does not admit), so every surface that addresses an item by its category and id
 * (schedule control for Agents and people, the automation center, list reads) decides it through the same subject.
 *
 * Ownership per kind follows `WORK_KIND_REGISTRY` (protocol `workKinds.ts`):
 * - `project`: a Project-bound Agent task or Workflow, a Project monitoring, a Project-bound Following topic, a
 *   processing rule of a Project's own Source, and a Gmail application rule the Project owns. Project writers manage it;
 *   who created it grants nothing.
 * - `personal`: everything else, managed by its owner alone, also where it shows in a Project.
 *
 * `null`: no such item in this Space.
 */
import type { MonitoringCategory } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import type { WorkBasisCheck, WorkSubject } from "./workAuthority.js";

type Status = WorkSubject["status"];
const statusOf = (value: string | null | undefined, paused: readonly string[] = ["paused"], stopped: readonly string[] = ["archived", "ended", "deleted", "stopped"]): Status =>
  value && stopped.includes(value) ? "stopped" : value && paused.includes(value) ? "paused" : "active";

/**
 * A person's own work runs on its owner's live standing only (ADR 0040 §1): an active account and Space membership, and,
 * where it posts into a Project, still reading that Project. Nobody else's right stands in; a lost one makes it wait.
 */
const ownerStands = (db: Queryable, spaceId: string, ownerUserId: string, projectId: string | null) => async (): Promise<WorkBasisCheck> => {
  const member = (await db.query(`SELECT 1 FROM space_memberships m JOIN users u ON u.id=m.user_id AND u.status='active'
     WHERE m.space_id=$1 AND m.user_id=$2 AND m.status='active'`, [spaceId, ownerUserId])).rows.length > 0;
  if (!member) return { ok: false, reason: "resource_owner_left", next_step: "none" };
  if (projectId) {
    const { canReadProject } = await import("./projectAuthority.js");
    if (!await canReadProject(db, spaceId, projectId, ownerUserId)) return { ok: false, reason: "project_read_required", next_step: "ask_project_owner" };
  }
  return { ok: true };
};

/**
 * A Project's work that runs as its responsible person (a Following topic's owner, a processing rule's responsible
 * person): that person's live Project write. Its creator or a manager is never a stand-in; a responsible person who lost
 * it makes the work wait until an editor takes it over (`editor_resumes`).
 */
const responsibleWrites = (db: Queryable, spaceId: string, projectId: string, userId: string | null) => async (): Promise<WorkBasisCheck> => {
  if (!userId || !(await ownerStands(db, spaceId, userId, null)()).ok) return { ok: false, reason: "resource_owner_left", next_step: "editor_resumes" };
  const { canWriteProject } = await import("./projectAuthority.js");
  return await canWriteProject(db, spaceId, projectId, userId) ? { ok: true } : { ok: false, reason: "resource_owner_left", next_step: "editor_resumes" };
};

const personal = (spaceId: string, ownerUserId: string, projectId: string | null, status: Status, db?: Queryable): WorkSubject =>
  ({ spaceId, ownership: "personal", projectId, ownerUserId, status, ...(db ? { basis: ownerStands(db, spaceId, ownerUserId, projectId), notice: ownerStands(db, spaceId, ownerUserId, projectId) } : {}) });
const project = (spaceId: string, projectId: string, status: Status, extra: Partial<WorkSubject> = {}): WorkSubject =>
  ({ spaceId, ownership: "project", projectId, ownerUserId: null, status, ...extra });

async function one<T>(db: Queryable, sql: string, params: unknown[]): Promise<T | null> {
  return (await db.query(sql, params)).rows[0] as T | undefined ?? null;
}

type GmailApplicationRule = import("../sources/gmail/gmailDigests.js").DigestRow;
export type ReadProjectGmailSubject = (db: Queryable, rule: GmailApplicationRule) => Promise<WorkSubject>;

type Loader = (db: Queryable, spaceId: string, id: string, personUserId: string | null, readProjectGmailSubject?: ReadProjectGmailSubject) => Promise<WorkSubject | null>;

const LOADERS: Record<MonitoringCategory, Loader> = {
  async automation(db, spaceId, id) {
    const row = await one<{ owner_user_id: string; project_id: string | null; manager_user_ids: string[] | null; config_json: Record<string, unknown> | null; status: string }>(db,
      `SELECT owner_user_id,project_id,manager_user_ids,config_json,status FROM automations WHERE id=$1 AND space_id=$2`, [id, spaceId]);
    if (!row) return null;
    const { isProjectSharedAutomation, canManageAutomation } = await import("./automationAuthority.js");
    const status = statusOf(row.status);
    // Its execution basis is its responsible person's authority, read live (ADR 0040 §1): an unattended fire runs under
    // that person (`owner_user_id`) and their own credential grant, so they must still manage it — for a Project
    // Automation, still read and write the Project within its manager list; for a personal one, still be in the Space.
    // Its creator (`created_by_user_id`) is provenance and is not consulted: a creator who handed it over and left stops
    // nothing. No manager's or departed person's authority stands in. Its Agent is not required to be one of the
    // Project's (Automations never were; an open product decision, *Not yet*).
    const shape = { space_id: spaceId, owner_user_id: row.owner_user_id, project_id: row.project_id, manager_user_ids: row.manager_user_ids, config_json: row.config_json };
    const basis = async (): Promise<import("./workAuthority.js").WorkBasisCheck> => {
      const member = (await db.query(`SELECT 1 FROM space_memberships WHERE space_id=$1 AND user_id=$2 AND status='active'`, [spaceId, row.owner_user_id])).rows.length > 0;
      if (!member) return { ok: false, reason: "resource_owner_left", next_step: "editor_resumes" };
      if (isProjectSharedAutomation(row) && !await canManageAutomation(db, shape, row.owner_user_id))
        return { ok: false, reason: "resource_owner_left", next_step: "editor_resumes" };
      return { ok: true };
    };
    return isProjectSharedAutomation(row) ? project(spaceId, row.project_id!, status, { managerUserIds: row.manager_user_ids ?? null, basis })
      : { ...personal(spaceId, row.owner_user_id, row.project_id, status), basis };
  },
  async gmail_mailbox(db, spaceId, id) {
    const row = await one<{ owner_user_id: string; status: string }>(db, `SELECT owner_user_id,status FROM gmail_connections WHERE id=$1 AND space_id=$2`, [id, spaceId]);
    return row ? personal(spaceId, row.owner_user_id, null, statusOf(row.status, ["disconnected"]), db) : null;
  },
  async gmail_monitor(db, spaceId, id) {
    const row = await one<{ owner_user_id: string; status: string }>(db, `SELECT owner_user_id,status FROM gmail_monitor_rules WHERE id=$1 AND space_id=$2`, [id, spaceId]);
    return row ? personal(spaceId, row.owner_user_id, null, statusOf(row.status), db) : null;
  },
  async gmail_digest(db, spaceId, id) {
    const row = await one<{ owner_user_id: string; project_id: string | null; status: string; kind: string }>(db,
      `SELECT owner_user_id,project_id,status,kind FROM gmail_digests WHERE id=$1 AND space_id=$2`, [id, spaceId]);
    return row && row.kind !== "application" ? personal(spaceId, row.owner_user_id, row.project_id, statusOf(row.status), db) : null;
  },
  async gmail_application_update(db, spaceId, id, _personUserId, readProjectGmailSubject) {
    const row = await one<GmailApplicationRule>(db, `SELECT * FROM gmail_digests WHERE id=$1 AND space_id=$2 AND kind='application'`, [id, spaceId]);
    if (!row) return null;
    if (row.ownership === "project" && row.project_id) {
      if (!readProjectGmailSubject) throw new Error("Project Gmail work authority is required");
      return readProjectGmailSubject(db, row);
    }
    // A person's rule stays theirs wherever it posts (ADR 0040 §1).
    return personal(spaceId, row.owner_user_id, row.project_id, statusOf(row.status), db);
  },
  async project_monitoring(db, spaceId, id) {
    const row = await one<{ id: string; project_id: string; paused: number | boolean; channel_id: string | null }>(db,
      `SELECT m.id,m.project_id,m.paused,v.source_channel_id AS channel_id FROM project_information_monitorings m
         LEFT JOIN project_information_monitoring_versions v ON v.id=m.active_version_id AND v.space_id=m.space_id
        WHERE m.id=$1 AND m.space_id=$2`, [id, spaceId]);
    if (!row) return null;
    // Its basis is the one its collection checks at start, every dispatch and the seal (`monitoringExecutionBasis`): what the
    // center shows as executable is what the run itself decides.
    const basis = async (): Promise<WorkBasisCheck> => {
      if (!row.channel_id) return { ok: false, reason: "execution_unavailable", next_step: "editor_resumes" };
      const reason = await requireDatabaseReadAuthority(db).monitoringWorkRefusal(db, {
        spaceId, projectId: row.project_id, channelId: row.channel_id, monitoringId: row.id,
      });
      return reason === null ? { ok: true } : monitoringRefusal(reason);
    };
    return project(spaceId, row.project_id, row.paused ? "paused" : "active", { basis });
  },
  async source_goal(db, spaceId, id) {
    const row = await one<{ owner_user_id: string; project_id: string | null; status: string }>(db,
      `SELECT owner_user_id,project_id,status FROM source_goals WHERE id=$1 AND space_id=$2`, [id, spaceId]);
    if (!row) return null;
    const status = statusOf(row.status);
    // A Project's topic collects as its owner (`requireGoal(…, write)`): that person's live Project write.
    return row.project_id ? project(spaceId, row.project_id, status, { basis: responsibleWrites(db, spaceId, row.project_id, row.owner_user_id) })
      : personal(spaceId, row.owner_user_id, null, status, db);
  },
  async source_channel(db, spaceId, id) {
    // A channel scans its connection, so it is as wide as that connection: one of a Project's Source posts into that
    // Project (an archived Project, or its creator no longer reading it, stops its automatic scans); an archived or
    // deleted (`deleted_at`) connection stops it, and a paused one pauses it, whatever the channel's own status.
    const row = await one<{ created_by_user_id: string; status: string; project_id: string | null; connection_status: string; connection_deleted: boolean }>(db,
      `SELECT ch.created_by_user_id,ch.status,sc.project_id,sc.status AS connection_status,sc.deleted_at IS NOT NULL AS connection_deleted FROM source_channels ch
         JOIN source_connections sc ON sc.id=ch.source_connection_id AND sc.space_id=ch.space_id
        WHERE ch.id=$1 AND ch.space_id=$2`, [id, spaceId]);
    if (!row) return null;
    const connection = row.connection_deleted ? "stopped" : statusOf(row.connection_status);
    const own = statusOf(row.status);
    const status = connection === "stopped" || own === "stopped" ? "stopped" : connection === "paused" || own === "paused" ? "paused" : "active";
    return personal(spaceId, row.created_by_user_id, row.project_id, status, db);
  },
  async source_processing_rule(db, spaceId, id) {
    const row = await one<{ owner: string; project_id: string | null; source_project_id: string | null; status: string }>(db,
      `SELECT COALESCE(r.responsible_user_id,r.created_by_user_id) AS owner,r.project_id,sc.project_id AS source_project_id,r.status
         FROM source_post_processing_rules r JOIN source_channels ch ON ch.id=r.source_channel_id AND ch.space_id=r.space_id
         JOIN source_connections sc ON sc.id=ch.source_connection_id AND sc.space_id=ch.space_id
        WHERE r.id=$1 AND r.space_id=$2`, [id, spaceId]);
    if (!row) return null;
    const status = statusOf(row.status);
    // A rule on the Project's own Source is the Project's; a rule on a person's Source is theirs, wherever it posts.
    return row.project_id && row.source_project_id === row.project_id ? project(spaceId, row.project_id, status, { basis: responsibleWrites(db, spaceId, row.project_id, row.owner) })
      : personal(spaceId, row.owner, row.project_id, status, db);
  },
  async daily_capture_report(db, spaceId, id, person) {
    if (!person) {
      // Failure routing knows only the setting: its owner is the person its schedule row runs for.
      const owner = await one<{ user_id: string }>(db, `SELECT t.user_id FROM settings s JOIN scheduler_tasks t ON t.task_type='daily_capture_report' AND t.task_key=s.scope_id AND t.space_id=$2
        WHERE s.id=$1 AND s.settings_key='daily_capture_report.settings' AND t.user_id IS NOT NULL`, [id, spaceId]);
      if (!owner) return null;
      person = owner.user_id;
    }
    const row = await requireDatabaseReadAuthority(db).dailyReportSettings(db, spaceId, person);
    // The person's own setting only: another person's id is nothing this person can address.
    return row && row.id === id ? personal(spaceId, person, null, row.enabled ? "active" : "paused", db) : null;
  },
  async phd_opportunity_search(db, spaceId, id, person) {
    const row = await one<{ user_id: string; project_id: string | null; status: string }>(db,
      `SELECT user_id,metadata_json->>'project_id' AS project_id,status FROM scheduler_tasks WHERE id::text=$1 AND space_id=$2 AND task_type='phd_opportunity_search'`, [id, spaceId]);
    return row ? personal(spaceId, row.user_id, row.project_id, statusOf(row.status), db) : null;
  },
  async phd_reminders(db, spaceId, id, person) {
    // Reminders are the person's own preference per Project (the id is the Project's), held by the package: whether they
    // are on, off or snoozed is what the list read through the package's own role (`collectPhdReminders`).
    return person ? { ...personal(spaceId, person, id, "active", db), statusFromListing: true } : null;
  },
};

/** A monitoring admission refusal as the work decision's fixed reason. */
function monitoringRefusal(reason: string): WorkBasisCheck {
  if (reason === "project_inactive") return { ok: false, reason: "project_not_active", next_step: "none" };
  if (reason === "paused") return { ok: false, reason: "paused", next_step: "editor_resumes" };
  if (reason === "operation_inactive") return { ok: false, reason: "stopped", next_step: "none" };
  if (reason === "permission_changed") return { ok: false, reason: "resource_owner_left", next_step: "editor_resumes" };
  return { ok: false, reason: "resource_authorization_ended", next_step: "resource_owner_offers_again" };
}

export async function loadWorkSubject(db: Queryable, category: MonitoringCategory, spaceId: string, id: string, personUserId: string | null, readProjectGmailSubject?: ReadProjectGmailSubject): Promise<WorkSubject | null> {
  const loader = LOADERS[category];
  return loader ? loader(db, spaceId, id, personUserId, readProjectGmailSubject) : null;
}

export const WORK_SUBJECT_CATEGORIES = Object.keys(LOADERS) as MonitoringCategory[];

/**
 * The execution gate (ADR 0040): what runs unattended asks, at dequeue and before each effect, whether the work may
 * `execute` now (its status, its Project, its own basis), `write` a result, or `notify` — as the work itself (no person).
 * The subject is loaded fresh on every call, so a handover, pause or revocation since the run started is what decides.
 * A missing subject never runs. `personUserId` only locates a person-held item (a daily report, PhD reminders); it grants
 * nothing. Returns the refusal (null: allowed); `assertWorkCapability` throws it.
 */
export async function workCapabilityRefusal(db: Queryable, category: MonitoringCategory, spaceId: string, id: string,
  capability: "execute" | "write" | "notify" = "execute", personUserId: string | null = null, readProjectGmailSubject?: ReadProjectGmailSubject): Promise<import("./workAuthority.js").WorkAuthorityRefusal | null> {
  const subject = await loadWorkSubject(db, category, spaceId, id, personUserId, readProjectGmailSubject);
  const { decideWorkAuthority, WorkAuthorityRefusal } = await import("./workAuthority.js");
  // No such item (deleted, another Space, a kind without a stored subject): nothing to run on, so nothing runs.
  if (!subject) return new WorkAuthorityRefusal({ capability, allowed: false, reason: "not_visible", next_step: "none" }, "work_execution_refused:no_subject");
  const decision = await decideWorkAuthority(db, { userId: null }, subject, capability);
  return decision.allowed ? null : new WorkAuthorityRefusal(decision, `work_execution_refused:${decision.reason}`);
}

export async function assertWorkCapability(db: Queryable, category: MonitoringCategory, spaceId: string, id: string,
  capability: "execute" | "write" | "notify" = "execute", personUserId: string | null = null): Promise<void> {
  const refusal = await workCapabilityRefusal(db, category, spaceId, id, capability, personUserId);
  if (refusal) throw refusal;
}

export async function assertWorkExecutes(db: Queryable, category: MonitoringCategory, spaceId: string, id: string): Promise<void> {
  await assertWorkCapability(db, category, spaceId, id, "execute");
}

/**
 * A refusal that is a stop of the work itself (paused, stopped, its Project archived or deleted), not a fault: a run it
 * ends proves nothing (`unverified`) and opens no failure, so nobody is alerted about an archive or a pause.
 */
export const workRefusalIsStop = (refusal: { decision: { reason: string | null } }) =>
  refusal.decision.reason === "paused" || refusal.decision.reason === "stopped" || refusal.decision.reason === "project_not_active";

/** The stable failure code of a refusal (`work_<reason>`), for run records and domain fault columns. */
export const workRefusalCode = (refusal: { decision: { reason: string | null } }) => `work_${refusal.decision.reason ?? "refused"}`;
