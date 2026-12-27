/**
 * Failure routing for recurring work (ADR 0040 stage 2): a fault of one item goes to whoever can fix its cause, never to
 * everyone and never with content.
 *
 * - **credential holder** — a credential or connection fault (reauthorization, token, consent): the person whose
 *   credential or connection it runs on.
 * - **resource owner** — the resource's authorization ended, expired or no longer covers the work: its owner, who offers it
 *   again; the work's managers are told too, since they resume it.
 * - **environment manager** — the execution environment (runtime, host, model, budget, preflight): the Space's owners and
 *   admins, who manage runtimes and hosts.
 * - **rule manager** — anything else about the work itself: its managers by the one work decision (`manage`): the
 *   Project's editors within any restriction for Project work, the owner alone for personal work.
 * - **project lead** — a failure of Project work open 24 hours (`persistent`, timed from the failure itself by
 *   `access/workRuns.ts`, never from an alert someone closed) also goes to the Project's owner, once, even when they
 *   already heard of it as one of its managers; the item's next success resets it.
 *
 * Personal work is its owner's: only the owner hears about it, and an environment manager only that the environment
 * failed, with no title, Project or content. Every alert is the fixed kind `work_failure`, content-free (category, code,
 * the item's id and the recipient's role), deduplicated per item, code, role and person.
 */
import { createHash } from "node:crypto";
import type { MonitoringCategory } from "@rainver/protocol";
import { queryableState } from "../../db/transactionState.js";
import type { Queryable } from "../routeUtils/common.js";
import { canReadProject } from "./projectAuthority.js";
import { decideWorkAuthority, type WorkSubject } from "./workAuthority.js";
import { loadWorkSubject, type ReadProjectGmailSubject } from "./workSubjects.js";

export type WorkFailureRole = "credential_holder" | "resource_owner" | "environment_manager" | "rule_manager" | "project_lead";

const CREDENTIAL = /(reauth|credential|token|oauth|connection_unavailable|consent|login|disconnected)/;
const RESOURCE = /(resource_authorization|grant_|offer|owner_left|owner_unavailable|outside_authorized_scope)/;
const ENVIRONMENT = /(runtime|host|model|execution|sandbox|provider|quota|budget|preflight|timeout)/;

/** Which roles a fault code concerns (fixed patterns over the codes the kinds record). */
export function classifyWorkFailure(code: string): WorkFailureRole[] {
  if (CREDENTIAL.test(code)) return ["credential_holder", "rule_manager"];
  if (RESOURCE.test(code)) return ["resource_owner", "rule_manager"];
  if (ENVIRONMENT.test(code)) return ["environment_manager", "rule_manager"];
  return ["rule_manager"];
}

/** The person whose credential or resource the item runs on (provenance of the resource, not an authority). */
async function resourcePerson(db: Queryable, category: MonitoringCategory, id: string, subject: WorkSubject): Promise<string | null> {
  const sql: Partial<Record<MonitoringCategory, string>> = {
    automation: `SELECT owner_user_id AS who FROM automations WHERE id=$1`,
    gmail_application_update: `SELECT owner_user_id AS who FROM gmail_digests WHERE id=$1`,
    gmail_digest: `SELECT owner_user_id AS who FROM gmail_digests WHERE id=$1`,
    source_processing_rule: `SELECT sc.owner_user_id AS who FROM source_post_processing_rules r JOIN source_channels ch ON ch.id=r.source_channel_id
      JOIN source_connections sc ON sc.id=ch.source_connection_id WHERE r.id=$1`,
    source_goal: `SELECT owner_user_id AS who FROM source_goals WHERE id=$1`,
  };
  const query = sql[category];
  if (query) {
    const who = (await db.query<{ who: string | null }>(query, [id])).rows[0]?.who;
    if (who) return who;
  }
  return subject.ownerUserId;
}

async function projectManagers(db: Queryable, subject: WorkSubject): Promise<string[]> {
  if (!subject.projectId) return [];
  const people = (await db.query<{ user_id: string }>(
    `SELECT DISTINCT user_id FROM (
       SELECT owner_user_id AS user_id FROM projects WHERE id=$1 AND space_id=$2 AND deleted_at IS NULL
       UNION SELECT user_id FROM project_members WHERE project_id=$1 AND space_id=$2 AND status='active' AND role IN ('owner','member')
     ) people WHERE user_id IS NOT NULL ORDER BY user_id LIMIT 50`, [subject.projectId, subject.spaceId])).rows.map((row) => row.user_id);
  const out: string[] = [];
  for (const person of people) if ((await decideWorkAuthority(db, { userId: person }, subject, "manage")).allowed) out.push(person);
  return out;
}

export interface RoutedFailure { userId: string; role: WorkFailureRole; projectId: string | null }

/** Who hears about one fault of one item, by role (deduplicated per role and person; the Project lead is added even when they also hold another role). */
export async function workFailureRecipients(db: Queryable, input: { category: MonitoringCategory; spaceId: string; id: string; code: string; persistent?: boolean }, readProjectGmailSubject?: ReadProjectGmailSubject): Promise<RoutedFailure[]> {
  const subject = await loadWorkSubject(db, input.category, input.spaceId, input.id, null, readProjectGmailSubject);
  if (!subject) return [];
  const roles = classifyWorkFailure(input.code);
  if (input.persistent && subject.ownership === "project") roles.push("project_lead");
  const out: RoutedFailure[] = [];
  // One alert per person, except the persistent escalation: the Project's lead hears of a failure open a day even when
  // they already heard of it as one of its managers.
  const add = async (userId: string | null | undefined, role: WorkFailureRole) => {
    if (!userId || out.some((routed) => routed.userId === userId && (role !== "project_lead" || routed.role === "project_lead"))) return;
    // The Project is named only to someone who reads it.
    const projectId = subject.projectId && await canReadProject(db, subject.spaceId, subject.projectId, userId) ? subject.projectId : null;
    out.push({ userId, role, projectId });
  };
  for (const role of roles) {
    if (subject.ownership === "personal") {
      if (role === "environment_manager") continue;
      await add(subject.ownerUserId, role);
      continue;
    }
    if (role === "credential_holder" || role === "resource_owner") await add(await resourcePerson(db, input.category, input.id, subject), role);
    else if (role === "rule_manager") for (const person of await projectManagers(db, subject)) await add(person, role);
    else if (role === "project_lead" && subject.projectId) {
      await add((await db.query<{ owner_user_id: string | null }>(`SELECT owner_user_id FROM projects WHERE id=$1`, [subject.projectId])).rows[0]?.owner_user_id, role);
    }
  }
  if (roles.includes("environment_manager")) {
    const admins = (await db.query<{ user_id: string }>(`SELECT user_id FROM space_memberships WHERE space_id=$1 AND status='active' AND role IN ('owner','admin') ORDER BY user_id LIMIT 20`,
      [input.spaceId])).rows;
    for (const { user_id } of admins) {
      if (out.some((routed) => routed.userId === user_id)) continue;
      // Personal work stays its owner's: the environment manager learns only that the environment failed.
      out.push({ userId: user_id, role: "environment_manager", projectId: subject.ownership === "personal" ? null : subject.projectId && await canReadProject(db, input.spaceId, subject.projectId, user_id) ? subject.projectId : null });
    }
  }
  return out;
}

const ROLE_TEXT: Record<WorkFailureRole, string> = {
  credential_holder: "It runs on your credential or connection: reconnect or renew it.",
  resource_owner: "It runs on a resource you offered: offer it again or widen the offer if it should keep running.",
  environment_manager: "Its execution environment (runtime, host, model or budget) failed: check the Space's runtimes and hosts.",
  rule_manager: "You manage this work: open it to see what it needs.",
  project_lead: "This failure persists: you lead the Project.",
};

interface WorkFault { category: MonitoringCategory; spaceId: string; id: string; code: string; persistent?: boolean; sourceRunId?: string | null }

/**
 * Routes one fault (`code`) of one item to its recipients as `work_failure` alerts. Best effort: an alert that cannot be
 * written never replaces the failure state or its retry.
 */
export async function routeWorkFailure(db: Queryable, input: WorkFault, readProjectGmailSubject?: ReadProjectGmailSubject): Promise<RoutedFailure[]> {
  const state = queryableState(db);
  if (state === "aborted") return [];
  // Inside the caller's transaction a failed alert write must not abort it: the routing runs under its own savepoint.
  // On a pool or an idle client there is nothing to protect: routed as a best-effort write on its own.
  if (state !== "transaction") return sendWorkFailure(db, input, readProjectGmailSubject);
  try { await db.query("SAVEPOINT work_failure_route"); } catch { return []; }
  try {
    const routed = await sendWorkFailure(db, input, readProjectGmailSubject);
    await db.query("RELEASE SAVEPOINT work_failure_route");
    return routed;
  } catch {
    await db.query("ROLLBACK TO SAVEPOINT work_failure_route");
    return [];
  }
}

async function sendWorkFailure(db: Queryable, input: WorkFault, readProjectGmailSubject?: ReadProjectGmailSubject): Promise<RoutedFailure[]> {
  const { OperationalAlertService, safelyEmitOperationalAlert } = await import("../notifications/operationalAlerts.js");
  const alerts = new OperationalAlertService(db);
  let recipients: RoutedFailure[] = [];
  try { recipients = await workFailureRecipients(db, input, readProjectGmailSubject); } catch { return []; }
  for (const routed of recipients) {
    await safelyEmitOperationalAlert(alerts, {
      kind: "work_failure", spaceId: input.spaceId, userId: routed.userId, projectId: routed.projectId, sourceRunId: input.sourceRunId ?? null,
      title: `Automatic work needs attention (${input.category})`,
      message: `${input.code}. ${ROLE_TEXT[routed.role]}`,
      // Hashed: the stored key is bounded, and a cut-off key would merge two people's alerts.
      // Per item, fault code, role and person: a new code is a new alert, the same one again is not.
      dedupeKey: `work_failure:${createHash("sha256").update([input.category, input.id, input.code, routed.role, routed.userId].join("\u0000")).digest("hex").slice(0, 40)}`,
      resurface: "changed",
      payload: { work_category: input.category, work_id: input.id, code: input.code, role: routed.role, persistent: !!input.persistent },
    });
  }
  return recipients;
}
