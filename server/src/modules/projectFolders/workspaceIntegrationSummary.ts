import type { WorkspaceIntegrationStatus } from '@rainver/protocol';
import type { Queryable } from '../routeUtils/common.js';
import { attentionSessionReadSql } from '../sessions/attentionRead.js';
import { visibleRoomTranscriptSql } from '../sessions/messagePath.js';
import { visibleChangeSql } from './workspaceReadModel.js';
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
    WITH candidates AS (
      SELECT w.space_id,w.session_id,c.id,
        COALESCE(m.completed_at,GREATEST(m.updated_at,c.updated_at)) AS at,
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
      FROM unnest($2::varchar[],$3::varchar[]) AS s(space_id,session_id)
      JOIN sessions session ON session.space_id=s.space_id AND session.id=s.session_id
        AND ${attentionSessionReadSql('session', '$1')}
      JOIN execution_workspaces w ON w.space_id=session.space_id AND w.session_id=session.id
        AND w.project_id=session.project_id
        AND w.owner_kind='conversation' AND w.parent_workspace_id IS NULL
      -- Resolve only these workspaces' batches before the per-batch access checks.
      JOIN LATERAL (
        SELECT batch.* FROM workspace_change_sets batch
        WHERE batch.workspace_id=w.id AND batch.space_id=w.space_id OFFSET 0
      ) c ON true
      JOIN hosts h ON h.id=w.execution_host_id
      JOIN runs origin ON origin.id=c.originating_run_id AND origin.space_id=c.space_id
      LEFT JOIN task_merges m ON m.change_set_id=c.id AND m.space_id=c.space_id
      WHERE c.state IN ('open','ready','integrating','blocked','integrated','no_changes') AND ${visibleChangeSql('$1')}
        AND (c.state NOT IN ('integrated','no_changes') OR NOT EXISTS (
          SELECT 1 FROM messages later
          WHERE later.space_id=session.space_id AND later.session_id=session.id AND later.role='user'
            AND later.created_at>COALESCE(m.completed_at,GREATEST(m.updated_at,c.updated_at))
            AND ${visibleRoomTranscriptSql({alias:'later',spaceParam:'session.space_id',sessionParam:'session.id'})}
        ))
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
