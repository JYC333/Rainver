import {phdMatchNotificationSql, operationalAlertTargets, type OperationalAlertTargetRow} from '../notifications/operationalAlertTarget.js';
import { contentOwnerOnlySql, contentReadSql } from "../access/contentAccessSql.js";
import {
  projectAttentionRegistry,
  type ProjectAttentionAdapter,
  type ProjectAttentionAudience,
  type ProjectAttentionItem,
} from "../projects/attentionRegistry.js";
import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";

type Alert = OperationalAlertTargetRow & {
  id: string; title: string | null; content: string | null;
};

async function snapshot(db: Queryable, identity: SpaceUserIdentity, projectId: string, audience: ProjectAttentionAudience): Promise<Alert[]> {
  const alerts = await db.query<Alert>(
    `SELECT ar.id,ar.title,ar.content,ar.project_id,ar.owner_user_id,ar.source_task_id,ar.payload_json,ar.source_trust
       FROM activity_records ar
      WHERE ar.space_id=$1 AND ar.project_id=$2
        AND ar.activity_type='operational_alert'
        AND ar.discarded_at IS NULL
        AND NOT ${phdMatchNotificationSql("ar")}
        AND ${contentReadSql("activity", "ar", "$3")}
        AND ($4::boolean OR NOT ${contentOwnerOnlySql("activity", "ar")})
      ORDER BY ar.occurred_at DESC LIMIT 20`,
    [identity.spaceId, projectId, identity.userId, audience === "personal"],
  );
  return alerts.rows;
}

const operationsAttentionAdapter: ProjectAttentionAdapter = {
  areaKind: "operations",
  async listAttentionItems(db, identity, projectId, { audience, config }): Promise<ProjectAttentionItem[]> {
    const state = await snapshot(db, identity, projectId, audience);
    const targets = audience === "personal" && config ? await operationalAlertTargets(db, config, identity, state) : null;
    return state.map((alert) => {
      const href = targets?.get(alert) ?? `/activity?project_id=${encodeURIComponent(projectId)}`;
      return {
        id: `operational_alert:${alert.id}`,
        attention_class: "gate",
        project_id: projectId,
        area_kind: "operations",
        source_type: "operational_alert",
        source_id: alert.id,
        severity: "high",
        title: alert.title ?? "Operational alert",
        summary: alert.content,
        reason: "operational alert",
        due_at: null,
        blocking_refs: [],
        action_descriptors: [{ label: "Review", href }],
        href,
      };
    });
  },
};

export function registerAutomationsProjectIntegration(): void {
  projectAttentionRegistry.replace(operationsAttentionAdapter);
}
