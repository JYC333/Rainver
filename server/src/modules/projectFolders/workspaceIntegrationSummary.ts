import type { WorkspaceIntegrationStatus } from '@rainver/protocol';
import type { Queryable } from '../routeUtils/common.js';
import { attentionSessionReadSql } from '../sessions/attentionRead.js';
import { visibleRoomTranscriptAgainstHeadSql } from '../sessions/messagePath.js';
import { runBodyReadableSql } from '../runs/runBodyReadSql.js';
import { workspaceContinuationActiveSql, workspaceVerificationPauseSql } from './workspaceIntegrationProgress.js';

export interface ConversationIntegrationSummary {
  status: WorkspaceIntegrationStatus;
  active: boolean;
  at: string;
}

export const integrationSessionKey = (spaceId: string, sessionId: string) => `${spaceId}:${sessionId}`;

/** Target publication of the conversation's own batches. A delegated batch's
 * landing in its parent is private until the parent publishes to the target.
 * Callers pass only readable Sessions; batch visibility is checked before
 * picking a winner or considering any batch active. */
export async function conversationIntegrationSummaries(
  db: Queryable,
  userId: string,
  sessions: readonly (readonly [spaceId: string, sessionId: string])[],
): Promise<Map<string, ConversationIntegrationSummary>> {
  if (!sessions.length) return new Map();
  const { rows } = await db.query<ConversationIntegrationSummary & { space_id: string; session_id: string }>(`
    WITH RECURSIVE target_workspaces AS MATERIALIZED (
      SELECT w.id AS workspace_id,w.space_id,w.session_id,w.execution_host_id,
        path_head.path_depth AS head_path_depth,path_head.branch_path AS head_branch_path
      FROM unnest($2::varchar[],$3::varchar[]) AS s(space_id,session_id)
      JOIN sessions session ON session.space_id=s.space_id AND session.id=s.session_id
        AND ${attentionSessionReadSql('session', '$1')}
      JOIN execution_workspaces w ON w.space_id=session.space_id AND w.session_id=session.id
        AND w.project_id=session.project_id
        AND w.owner_kind='conversation' AND w.parent_workspace_id IS NULL
      JOIN hosts h ON h.id=w.execution_host_id
        AND (h.kind<>'remote' OR h.owner_user_id=$1)
      LEFT JOIN messages path_head
        ON path_head.id=session.head_message_id
       AND path_head.space_id=session.space_id
       AND path_head.session_id=session.id
    ),
    session_latest_user AS MATERIALIZED (
      SELECT tw.space_id,tw.session_id,max(later.created_at) AS latest_user_at
      FROM (
        SELECT DISTINCT space_id,session_id,head_path_depth,head_branch_path
        FROM target_workspaces
        WHERE head_path_depth IS NOT NULL
      ) tw
      JOIN messages later
        ON later.space_id=tw.space_id AND later.session_id=tw.session_id AND later.role='user'
       AND ${visibleRoomTranscriptAgainstHeadSql({ alias: 'later', headDepthExpr: 'tw.head_path_depth', headBranchExpr: 'tw.head_branch_path' })}
      GROUP BY tw.space_id,tw.session_id
    ),
    -- Filter non-displayable and user-superseded batches before recursive contributor authorization.
    scoped_batches AS MATERIALIZED (
      SELECT tw.space_id,tw.session_id,c.id,c.workspace_id,c.originating_run_id,c.state,
        c.source_commit,c.base_commit,c.completion_basis,c.verification_json,c.updated_at,
        m.status AS merge_status,m.merged_commit,m.completed_at AS merge_completed_at,
        m.updated_at AS merge_updated_at,m.detail_json AS merge_detail_json,
        COALESCE(m.completed_at,GREATEST(m.updated_at,c.updated_at)) AS at
      FROM target_workspaces tw
      JOIN LATERAL (
        SELECT batch.* FROM workspace_change_sets batch
        WHERE batch.workspace_id=tw.workspace_id AND batch.space_id=tw.space_id OFFSET 0
      ) c ON true
      LEFT JOIN task_merges m ON m.change_set_id=c.id AND m.space_id=c.space_id
      LEFT JOIN session_latest_user u ON u.space_id=tw.space_id AND u.session_id=tw.session_id
      WHERE c.state IN ('open','ready','integrating','blocked','integrated','no_changes')
        AND NOT (c.state='open' AND (c.source_commit IS NULL OR c.source_commit IS NOT DISTINCT FROM c.base_commit))
        AND NOT (c.state='integrated' AND (m.status IS DISTINCT FROM 'merged' OR m.merged_commit IS NULL))
        AND NOT (c.state='no_changes' AND m.status IS DISTINCT FROM 'no_changes')
        AND (c.state NOT IN ('integrated','no_changes')
          OR u.latest_user_at IS NULL
          OR u.latest_user_at<=COALESCE(m.completed_at,GREATEST(m.updated_at,c.updated_at)))
    ),
    batch_lineage(root_id,root_space_id,id,workspace_id,space_id,originating_run_id,verification_json) AS (
      SELECT c.id,c.space_id,c.id,c.workspace_id,c.space_id,c.originating_run_id,c.verification_json
      FROM scoped_batches c
      UNION
      SELECT parent.root_id,parent.root_space_id,child.id,child.workspace_id,child.space_id,
        child.originating_run_id,child.verification_json
      FROM batch_lineage parent
      JOIN execution_workspaces w ON w.parent_workspace_id=parent.workspace_id AND w.space_id=parent.space_id
      JOIN workspace_change_sets child
        ON child.workspace_id=w.id AND child.space_id=parent.space_id
       AND child.state IN ('integrated','no_changes')
      WHERE COALESCE(jsonb_typeof(parent.verification_json->'adopted_child_change_ids'),'null')<>'array'
         OR (parent.verification_json->'adopted_child_change_ids') ? child.id
    ),
    batch_contributors AS MATERIALIZED (
      SELECT root_id,root_space_id,originating_run_id AS run_id,space_id FROM batch_lineage
      UNION
      SELECT l.root_id,l.root_space_id,b.run_id,b.space_id
      FROM batch_lineage l
      JOIN execution_workspace_runs b ON b.change_set_id=l.id AND b.space_id=l.space_id
      UNION
      SELECT l.root_id,l.root_space_id,v.id AS run_id,l.space_id
      FROM batch_lineage l
      CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(l.verification_json->'contributor_run_ids')='array'
          THEN l.verification_json->'contributor_run_ids' ELSE '[]'::jsonb END
      ) v(id)
    ),
    unreadable_runs AS MATERIALIZED (
      SELECT d.space_id,d.run_id
      FROM (SELECT DISTINCT space_id,run_id FROM batch_contributors) d
      LEFT JOIN runs contributor ON contributor.id=d.run_id AND contributor.space_id=d.space_id
      WHERE contributor.id IS NULL OR NOT ${runBodyReadableSql('contributor', '$1')}
    ),
    unreadable_batches AS (
      SELECT DISTINCT bc.root_id,bc.root_space_id
      FROM batch_contributors bc
      JOIN unreadable_runs ur ON ur.space_id=bc.space_id AND ur.run_id=bc.run_id
    ),
    candidates AS (
      SELECT c.space_id,c.session_id,c.id,c.at,
        CASE
          WHEN c.state='open' AND c.source_commit IS NOT NULL
            AND c.source_commit IS DISTINCT FROM c.base_commit THEN 'unmerged'
          WHEN c.state='blocked' THEN CASE WHEN ${workspaceContinuationActiveSql} THEN 'preparing' ELSE 'needs_attention' END
          WHEN c.state IN ('ready','integrating') THEN CASE
            WHEN c.verification_json->'native_progress'->>'status'='waiting_for_target'
              OR m.status IN ('queued','waiting_local_changes') OR c.state='ready' THEN 'waiting'
            WHEN c.verification_json->'native_progress'->>'status'='pending'
              AND c.verification_json->'native_progress'->>'action'='publish' THEN 'merging'
            WHEN c.verification_json->'native_progress'->>'status'='pending'
              AND c.verification_json->'native_progress'->>'action'='prepare' THEN 'preparing'
            WHEN c.verification_json->'native_progress'->>'status'='prepared' THEN COALESCE(${workspaceVerificationPauseSql},'verifying')
            WHEN m.status='verifying' THEN 'verifying'
            ELSE 'merging'
          END
          WHEN c.state='integrated' AND m.status='merged' AND m.merged_commit IS NOT NULL THEN 'merged'
          WHEN c.state='no_changes' AND m.status='no_changes' THEN 'no_changes'
        END AS status
      FROM scoped_batches c
      CROSS JOIN LATERAL (
        SELECT c.space_id,c.merge_status AS status,c.merged_commit,c.merge_detail_json AS detail_json
      ) m
      WHERE NOT EXISTS (
        SELECT 1 FROM unreadable_batches ub
        WHERE ub.root_id=c.id AND ub.root_space_id=c.space_id
      )
    )
    SELECT DISTINCT ON (space_id,session_id) space_id,session_id,status,
      bool_or(status IN ('waiting','preparing','verifying','merging')) OVER session_batches AS active,
      (max(at) OVER session_batches)::text AS at
    FROM candidates WHERE status IS NOT NULL
    WINDOW session_batches AS (PARTITION BY space_id,session_id)
    ORDER BY space_id,session_id,CASE
      WHEN candidates.status IN ('needs_attention','review_required') THEN 0
      WHEN candidates.status IN ('waiting','preparing','verifying','merging') THEN 1
      WHEN candidates.status='unmerged' THEN 2 ELSE 3 END,
      candidates.at DESC,(candidates.status='merged') DESC,id DESC
  `, [userId, sessions.map(([space]) => space), sessions.map(([, session]) => session)]);
  return new Map(rows.map(row => [integrationSessionKey(row.space_id, row.session_id), {
    status: row.status, active: row.active, at: row.at,
  }]));
}
