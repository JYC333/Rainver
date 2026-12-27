/**
 * What a grant's tasks are in each resource kind's own domain: how one ends, and how a changed scope reaches them.
 * `gmail_digest`: a Gmail application automation on the owner's mailbox (`gmailGrantedApplicationUpdates.ts`);
 * `source_goal`: a Project topic's binding of the owner's Source (`sources/goals/grantedSources.ts`);
 * `project_monitoring` / `source_processing_rule`: a monitoring or a processing rule on the owner's Source (`sourceWork.ts`).
 */
import type { Queryable } from "../routeUtils/common.js";
import { effectiveGrantOutputs, endUse, grantNamesMember, type GrantRow, type UseRow } from "./grantAuthority.js";

/** Ends the task a use stands for, in its domain, in this transaction. */
export async function endUseTask(db: Queryable, use: UseRow, _reason: string): Promise<void> {
  if (use.subject_kind === "gmail_digest") {
    const { endGrantedApplicationDigest } = await import("../sources/gmail/gmailGrantedApplicationUpdates.js");
    await endGrantedApplicationDigest(db, use);
    return;
  }
  if (use.subject_kind === "project_monitoring" || use.subject_kind === "source_processing_rule") {
    const { endSourceWorkTask } = await import("./sourceWork.js");
    await endSourceWorkTask(db, use);
    return;
  }
  const { endGrantedGoalSource } = await import("../sources/goals/grantedSources.js");
  await endGrantedGoalSource(db, use);
}

/**
 * After the owner changed a grant: every task set up within it that the new scope no longer covers (a person or Task
 * no longer named, an output no longer allowed, sent mail no longer covered) ends now; the rest keep running under the
 * new scope. Tasks the owner approved one by one (a request) are theirs and stay.
 */
export async function applyGrantScopeToTasks(db: Queryable, grant: GrantRow): Promise<void> {
  if (grant.resource_kind === "gmail_mailbox") {
    // The Project's Gmail rules on it, approved exceptions included (ADR 0040 §4–5), are judged by the whole offer as
    // changed — purpose, outputs, read scope, Task and the Agent and model it now names: one it no longer covers stops at
    // once (its round in flight too, its consent ends) and waits for an editor, its history and schedule kept.
    const { suspendProjectRule } = await import("../sources/gmail/gmailProjectRules.js");
    const { offerShortfall } = await import("../sources/gmail/gmailProjectRuleAuthority.js");
    const rules = (await db.query<import("../sources/gmail/gmailDigests.js").DigestRow>(
      `SELECT d.* FROM project_resource_grant_uses u JOIN gmail_digests d ON d.id=u.subject_id
        WHERE u.grant_id=$1 AND u.status='active' AND u.subject_kind='gmail_digest' AND d.ownership='project' AND d.status<>'ended' ORDER BY d.id`, [grant.id])).rows;
    for (const rule of rules) {
      const short = await offerShortfall(db, grant as unknown as Parameters<typeof offerShortfall>[1], rule);
      if (short) await suspendProjectRule(db, rule.id, short === "grant_execution_changed" ? "gmail_grant_execution_changed" : "gmail_grant_scope_narrowed");
    }
  }
  const uses = (await db.query<UseRow>(`SELECT * FROM project_resource_grant_uses WHERE grant_id=$1 AND status='active' AND request_proposal_id IS NULL ORDER BY id FOR UPDATE`,
    [grant.id])).rows;
  const allowedOutputs = effectiveGrantOutputs(grant);
  for (const use of uses) {
    // A Project-owned Gmail rule is not its creator's (ADR 0040 §1): the members an offer names decide who manages it, not
    // whether it keeps running.
    const projectOwned = use.subject_kind === "gmail_digest"
      && (await db.query(`SELECT 1 FROM gmail_digests WHERE id=$1 AND ownership='project'`, [use.subject_id])).rows.length > 0;
    let covered = (projectOwned || use.responsible_user_id === grant.owner_user_id || grantNamesMember(grant, use.responsible_user_id)) && grant.purposes.includes(use.purpose)
      && (!grant.task_ids || (!!use.board_task_id && grant.task_ids.includes(use.board_task_id)))
      // Outputs changed to none named mean the effective standard ones (for Gmail never `item_progress`), not "anything".
      && (!allowedOutputs || (use.outputs ?? []).every((output) => allowedOutputs.includes(output)));
    if (covered && use.subject_kind === "gmail_digest" && grant.read_scope.mail === "inbox") {
      covered = !(await db.query(`SELECT 1 FROM gmail_digests WHERE id=$1 AND runtime_binding ? 'sent_from'`, [use.subject_id])).rows.length;
    }
    if (covered && use.subject_kind === "source_goal" && grant.read_scope.source_channel_ids) {
      const { grantedGoalChannelsCovered } = await import("../sources/goals/grantedSources.js");
      covered = await grantedGoalChannelsCovered(db, use, grant.read_scope.source_channel_ids);
    }
    if (covered && (use.subject_kind === "project_monitoring" || use.subject_kind === "source_processing_rule") && grant.read_scope.source_channel_ids) {
      // The collection the monitoring's active version reads, or the rule's own.
      const channel = (await db.query<{ channel: string | null }>(use.subject_kind === "project_monitoring"
        ? `SELECT v.source_channel_id AS channel FROM project_information_monitorings m JOIN project_information_monitoring_versions v ON v.id=m.active_version_id WHERE m.id=$1`
        : `SELECT source_channel_id AS channel FROM source_post_processing_rules WHERE id=$1`, [use.subject_id])).rows[0]?.channel;
      covered = !channel || grant.read_scope.source_channel_ids.includes(channel);
    }
    if (!covered) await endUse(db, use, "grant_scope_narrowed", grant.owner_user_id, endUseTask);
  }
}
