import { projectUsesAgent } from "./projectAgentAdmission.js";
/**
 * The one permission decision for Project work (ADR 0040; `.agent/architecture/SECURITY_AND_ACCESS_BOUNDARIES.md`,
 * "Work authority"). Pages, the public API, Agent tools, the scheduler's enqueue and dequeue, plugin writes and
 * notification posts ask `decideWorkAuthority` for the capability they are about to use; none composes its own rule.
 *
 * It is built only from the server's existing authorities, read live: Project read/write and owner level
 * (`projects/access.ts`), the Project's Agents (`projectAgents.ts`), and, for what runs unattended, the work's own
 * recorded basis supplied by its domain (a resource owner's Project offer, its execution environment, its
 * notification audience). Five things stay apart and are never inferred from one another:
 *
 * - **ownership** (`project` / `personal` / `system`) is explicit on the work;
 * - **who created or last changed it** is audit only: it grants nothing and its loss stops nothing but that person;
 * - **the execution basis** is the work's own authorization (for a Project rule on a member's mailbox, that member's
 *   Project offer), never a manager's or a departed person's private permission;
 * - **resource authorization and credentials** stay the resource owner's and are checked by the basis;
 * - **the notification conversation** decides only where results are posted, never who shares the work.
 *
 * A person acting through an Agent gets the intersection: the person's decision, and the Agent admitted to the
 * Project now.
 */
import type { WorkAuthorityDecision, WorkAuthorityView, WorkCapability, WorkDenyReason, WorkNextStep, WorkOwnership } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { canReadProject, canWriteProject, isProjectOwnerLevel } from "./projectAuthority.js";

/** A domain check of the work's recorded basis or notification audience. */
export type WorkBasisCheck = { ok: true } | { ok: false; reason: WorkDenyReason; next_step: WorkNextStep };
export const BASIS_OK: WorkBasisCheck = { ok: true };

export interface WorkSubject {
  spaceId: string;
  ownership: WorkOwnership;
  projectId: string | null;
  /** The personal owner (`personal`), or the provenance owner of a resource (`project`, informational only). */
  ownerUserId: string | null;
  /** An explicit restriction of who manages Project work (an automation's manager list); Project owner-level people keep managing it. */
  managerUserIds?: readonly string[] | null;
  /** Explicit limits of the work's resource (for example a resource offer naming members): binding on every caller, owner level included. */
  managerScope?: (userId: string) => Promise<WorkBasisCheck>;
  status: "active" | "paused" | "stopped";
  /** Its status is held outside this database's rows (a package preference) and is read from its listing instead. */
  statusFromListing?: boolean;
  /** Why a paused work item is paused (null: by hand). */
  pauseReason?: string | null;
  /** The work's own execution basis, checked for `execute` and `write`. */
  basis?: () => Promise<WorkBasisCheck>;
  /** Whether results may be posted where the work notifies, checked for `notify`. */
  notice?: () => Promise<WorkBasisCheck>;
}

/** Who asks: a person (with the Agent acting for them, when one does), or nobody (the unattended run itself). */
export interface WorkActor { userId: string | null; agentId?: string | null }

const allow = (capability: WorkCapability): WorkAuthorityDecision => ({ capability, allowed: true, reason: null, next_step: "none" });
const deny = (capability: WorkCapability, reason: WorkDenyReason, next_step: WorkNextStep): WorkAuthorityDecision =>
  ({ capability, allowed: false, reason, next_step });

/** Whether the Project admits this Agent now (its Agent list or its own Assistant). */
export async function agentAdmittedToProject(db: Queryable, spaceId: string, projectId: string, agentId: string, lock = false): Promise<boolean> {
  return projectUsesAgent(db, { spaceId, projectId, agentId, lock });
}

async function personDecision(db: Queryable, actor: WorkActor, subject: WorkSubject, capability: "view" | "manage",
  options: { lockAuthority?: boolean }): Promise<WorkAuthorityDecision> {
  const userId = actor.userId;
  if (!userId) return deny(capability, "not_visible", "none");
  if (subject.ownership === "personal") {
    if (subject.ownerUserId !== userId) {
      // Someone else's work that shows in a Project they read (for example a rule posting to its conversation): its
      // content-free state is visible there, and only its owner manages it — where it posts never makes it shared.
      if (!subject.projectId || !await canReadProject(db, subject.spaceId, subject.projectId, userId)) return deny(capability, "not_visible", "none");
      if (capability === "manage") return deny(capability, "personal_owner_only", "ask_resource_owner");
    } else if (subject.projectId && !await canReadProject(db, subject.spaceId, subject.projectId, userId)) return deny(capability, "project_read_required", "ask_project_owner");
  } else {
    if (!subject.projectId) return subject.ownership === "system" && capability === "view" ? allow(capability) : deny(capability, "not_visible", "none");
    if (!await canReadProject(db, subject.spaceId, subject.projectId, userId)) return deny(capability, "not_visible", "none");
    if (capability === "manage") {
      if (subject.ownership === "system") return deny(capability, "personal_owner_only", "none");
      if (!await canWriteProject(db, subject.spaceId, subject.projectId, userId, { lockAuthority: options.lockAuthority }))
        return deny(capability, "project_write_required", "ask_project_editor");
      const ownerLevel = () => isProjectOwnerLevel(db, subject.spaceId, subject.projectId!, userId);
      const restricted = subject.managerUserIds?.length ? !subject.managerUserIds.includes(userId) : false;
      if (restricted && !await ownerLevel()) return deny(capability, "manager_restricted", "ask_project_owner");
      // An explicit limit of the work's resource (for example a mailbox offer naming its members) binds everyone,
      // owner-level people included: a Project role never widens what the resource's owner authorized (ADR 0040 §1).
      if (subject.managerScope) {
        const scoped = await subject.managerScope(userId);
        if (!scoped.ok) return deny(capability, scoped.reason, scoped.next_step);
      }
    }
  }
  // Person ∩ Agent for the Project's work: the Agent must be one of the Project's now. A person's own work keeps its
  // owner's Agent, wherever it shows (their private conversation is theirs).
  if (actor.agentId && subject.ownership !== "personal" && subject.projectId && !await agentAdmittedToProject(db, subject.spaceId, subject.projectId, actor.agentId, options.lockAuthority))
    return deny(capability, "agent_not_admitted", "ask_project_editor");
  return allow(capability);
}

/**
 * The decision for one capability now. `view` and `manage` are a person's (with their Agent); `execute`, `write` and
 * `notify` are the work's own (the unattended run asks with `userId: null`; a person asking learns whether it can run).
 */
export async function decideWorkAuthority(db: Queryable, actor: WorkActor, subject: WorkSubject, capability: WorkCapability,
  options: { lockAuthority?: boolean } = {}): Promise<WorkAuthorityDecision> {
  if (capability === "view" || capability === "manage") return personDecision(db, actor, subject, capability, options);
  if (actor.userId) {
    const visible = await personDecision(db, actor, subject, "view", options);
    if (!visible.allowed) return { ...visible, capability };
  }
  if (capability === "notify") {
    if (subject.status === "stopped") return deny(capability, "stopped", "none");
    if (subject.projectId && !await projectActive(db, subject)) return deny(capability, "project_not_active", "none");
    const notice = subject.notice ? await subject.notice() : BASIS_OK;
    return notice.ok ? allow(capability) : deny(capability, notice.reason, notice.next_step);
  }
  if (subject.status === "stopped") return deny(capability, "stopped", "none");
  if (subject.status === "paused") return deny(capability, "paused", subject.pauseReason ? "ask_resource_owner" : "editor_resumes");
  // An archived or deleted Project runs nothing more of its work: no read, no write, no notice (its history stays).
  if (subject.projectId && !await projectActive(db, subject)) return deny(capability, "project_not_active", "none");
  const basis = subject.basis ? await subject.basis() : BASIS_OK;
  return basis.ok ? allow(capability) : deny(capability, basis.reason, basis.next_step);
}

const projectActive = async (db: Queryable, subject: WorkSubject) => (await db.query(
  `SELECT 1 FROM projects WHERE id=$1 AND space_id=$2 AND deleted_at IS NULL AND status='active'`, [subject.projectId, subject.spaceId])).rows.length > 0;

/** The caller's manage, execute and notify decisions for a list read. */
export async function workAuthorityView(db: Queryable, actor: WorkActor, subject: WorkSubject): Promise<WorkAuthorityView> {
  const [manage, execute, notify] = [
    await decideWorkAuthority(db, actor, subject, "manage"),
    await decideWorkAuthority(db, { userId: null }, subject, "execute"),
    await decideWorkAuthority(db, { userId: null }, subject, "notify"),
  ];
  return { ownership: subject.ownership, manage, execute, notify };
}

/** A refusal carrying the decision, for surfaces that throw. */
export class WorkAuthorityRefusal extends Error {
  constructor(readonly decision: WorkAuthorityDecision, readonly detail: string) { super(decision.reason ?? "refused"); this.name = "WorkAuthorityRefusal"; }
}
