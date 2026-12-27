import { contentResourceDefinition } from "../../src/modules/access/contentAccessRegistry.js";
import { contentAccessLevelSql, contentReadSql, runInheritedReadSql } from "../../src/modules/access/contentAccessSql.js";
import { referenceReadableSql } from "../../src/modules/inquiry/problemReferences.js";
import { phdMatchNotificationSql } from "../../src/modules/notifications/operationalAlertTarget.js";
import type { Queryable, SpaceUserIdentity } from "../../src/modules/routeUtils/common.js";

export interface OneStatementUpdate {
  id: string; event_kind: string; cursor_at: string; seq: string;
  task_id: string | null; task_title: string | null; thread_id: string | null; thread_statement: string | null;
  memory_id: string | null; memory_title: string | null; notice_id: string | null; notice_title: string | null;
  undone_by_event_id: string | null; iteration_event_id: string | null; iteration_undone_by: string | null;
}

/**
 * What the Project's updates are for one reader, said as one statement: which events, in which order, and what each is
 * about. Too slow to serve — every rule for every kind of reference is planned on each read — but it leaves nothing to
 * the order in which questions are asked, so `getProjectUpdates` is held to it page by page. The rules are the shared
 * generators'.
 */
export async function projectUpdatesInOneStatement(
  db: Queryable, identity: SpaceUserIdentity, projectId: string, kinds: readonly string[],
  after: { cursor_at: string; seq: string } | null, limit: number,
): Promise<OneStatementUpdate[]> {
  return (await db.query<OneStatementUpdate>(
    `SELECT e.id, e.event_kind, e.occurred_at::text AS cursor_at, e.seq::text AS seq,
            t.id AS task_id, t.title AS task_title, th.object_id AS thread_id, th.statement AS thread_statement,
            me.id AS memory_id, me.title AS memory_title, ar.id AS notice_id, ar.title AS notice_title,
            (SELECT u.id FROM project_work_events u WHERE u.space_id=e.space_id AND u.project_id=e.project_id AND u.data_json->>'undo_of_event_id'=e.id LIMIT 1) AS undone_by_event_id,
            child.id AS iteration_event_id,
            (SELECT u.id FROM project_work_events u WHERE u.space_id=e.space_id AND u.project_id=e.project_id AND u.data_json->>'undo_of_event_id'=child.id LIMIT 1) AS iteration_undone_by
       FROM project_work_events e
       LEFT JOIN tasks t ON t.id=e.subject_id AND t.space_id=e.space_id AND e.subject_type='task' AND t.deleted_at IS NULL AND ${contentReadSql("task", "t", "$2")}
       LEFT JOIN inquiry_threads th ON th.object_id=e.subject_id AND th.space_id=e.space_id AND e.subject_type='inquiry_thread'
       LEFT JOIN space_objects tho ON tho.id=th.object_id AND tho.space_id=th.space_id AND ${contentReadSql("space_object", "tho", "$2")}
       LEFT JOIN memory_entries me ON me.id=e.subject_id AND me.space_id=e.space_id AND e.subject_type='memory_entry' AND me.owner_user_id=$2 AND me.deleted_at IS NULL
       LEFT JOIN activity_records ar ON ar.id=e.subject_id AND ar.space_id=e.space_id AND ar.project_id=e.project_id AND ar.owner_user_id=$2
                        AND e.subject_type='activity' AND e.event_kind='opportunity.matched' AND ${phdMatchNotificationSql("ar")}
       LEFT JOIN LATERAL (SELECT c.id FROM project_work_events c WHERE e.event_kind='thread.round_closed' AND c.space_id=e.space_id AND c.project_id=e.project_id
                        AND c.subject_id=e.subject_id AND c.event_kind='thread.concluded' AND c.data_json->>'closeout_id'=e.data_json->>'closeout_id'
                        AND ${runInheritedReadSql("c.data_json->>'run_id'", "c.space_id", "$2")} LIMIT 1) child ON true
      WHERE e.space_id=$1 AND e.project_id=$3 AND e.event_kind = ANY ($4::text[])
        AND NOT (e.event_kind='thread.concluded' AND e.data_json->>'closeout_id' IS NOT NULL AND EXISTS (SELECT 1 FROM project_work_events parent
                  WHERE parent.space_id=e.space_id AND parent.project_id=e.project_id AND parent.subject_id=e.subject_id AND parent.event_kind='thread.round_closed'
                    AND parent.data_json->>'closeout_id'=e.data_json->>'closeout_id' AND ${runInheritedReadSql("parent.data_json->>'run_id'", "parent.space_id", "$2")}))
        AND (e.event_kind NOT IN ('thread.work_recorded','thread.round_closed','thread.round_closeout_reverted','thread.concluded')
             OR ${contentAccessLevelSql({ definition: contentResourceDefinition("space_object")!, alias: "tho", userExpr: "$2" })}='full')
        AND ${runInheritedReadSql("e.data_json->>'run_id'", "e.space_id", "$2")}
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(e.data_json->'reference_refs','[]'::jsonb)) update_ref
                         WHERE NOT COALESCE(${referenceReadableSql("update_ref", "$2", "e.space_id", "e.project_id")},false))
        AND (e.subject_type <> 'task' OR t.id IS NOT NULL) AND (e.subject_type <> 'inquiry_thread' OR tho.id IS NOT NULL)
        AND (e.subject_type <> 'memory_entry' OR me.id IS NOT NULL) AND (e.subject_type <> 'activity' OR ar.id IS NOT NULL)
        AND ($5::timestamptz IS NULL OR (e.occurred_at, e.seq) < ($5::timestamptz, $6::bigint))
      ORDER BY e.occurred_at DESC, e.seq DESC LIMIT $7::int`,
    [identity.spaceId, identity.userId, projectId, kinds, after?.cursor_at ?? null, after?.seq ?? null, limit],
  )).rows;
}
