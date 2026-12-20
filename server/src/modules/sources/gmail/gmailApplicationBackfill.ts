// A manual turn selects mail. The private application Run interprets it again.
// Only a committed release from the owner's own on-demand Gmail action can contribute.
import { processingSummary } from "./gmailApplicationResults.js";
import type { Queryable } from "../../routeUtils/common.js";
import { GMAIL_AGENT_READ_PURPOSE, GMAIL_CONSENT_ID, liveGmailConsentSql } from "./gmailAgentReadGrants.js";
import type { GmailBackfillItem } from "./gmailAgentReads.js";

interface Scope { spaceId: string; owner: string; projectId: string; connectionId: string; runId: string }
export async function readApplicationBackfillSelection(db: Queryable, scope: Scope,
  selector: { launchId: string } | { readIds: string[] }, includeSent: boolean) {
  const rows = (await db.query<{ id: string; items: GmailBackfillItem[] }>(
    `SELECT a.id,a.backfill_selection->'items' AS items FROM gmail_read_audit_events a
       JOIN plugin_data_grants g ON g.id=a.backfill_selection->>'grant_id'
       JOIN gmail_connections c ON c.id=g.connection_id AND c.space_id=g.space_id AND c.owner_user_id=g.data_owner_user_id
      WHERE ${liveGmailConsentSql(GMAIL_CONSENT_ID, `='${GMAIL_AGENT_READ_PURPOSE}'`)}
        AND a.space_id=$1 AND a.owner_user_id=$2 AND a.actor_user_id=$2 AND a.project_id=$3 AND g.project_id=$3
        AND a.gmail_connection_id=$4 AND c.id=$4 AND a.run_id=$5 AND a.operation='agent_read'
        AND jsonb_array_length(a.backfill_selection->'items')>0
        AND ${"launchId" in selector ? "a.backfill_selection->>'launch_id'=$6" : "a.id=ANY($6::varchar[])"}
      ORDER BY a.id LIMIT 501 FOR SHARE OF g`, [scope.spaceId, scope.owner, scope.projectId, scope.connectionId, scope.runId,
      "launchId" in selector ? selector.launchId : selector.readIds])).rows;
  const items = new Map<string, GmailBackfillItem>();
  for (const row of rows) {
    for (const item of row.items) {
      if (includeSent || !item.sent) items.set(item.id, item);
    }
  }
  return { readIds: rows.map(row => row.id), items: [...items.values()] };
}

export async function queueApplicationBackfill(db: Queryable, scope: Scope, digestId: string, items: GmailBackfillItem[], recheck: boolean) {
  const inserted = await db.query(`INSERT INTO gmail_digest_mail_items
    (digest_id,google_message_id,space_id,owner_user_id,received_at,recorded_at,status,updated_at,backfill_sent)
    SELECT $1,m.id,$2,$3,m.received_at,now(),'pending',now(),m.sent
      FROM jsonb_to_recordset($4::jsonb) AS m(id varchar,received_at timestamptz,sent boolean)
    ON CONFLICT (digest_id,google_message_id) DO UPDATE SET status='pending',reason=NULL,attempts=0,
      processing_results='{}',last_delivery_id=NULL,updated_at=now(),backfill_sent=excluded.backfill_sent
      WHERE $5 AND gmail_digest_mail_items.status IN ('done','failed')
        AND gmail_digest_mail_items.received_at=excluded.received_at`, [digestId, scope.spaceId, scope.owner, JSON.stringify(items), recheck]);
  if (inserted.rowCount) await db.query("UPDATE gmail_digests SET next_run_at=NULL WHERE id=$1 AND status='active'", [digestId]);
}

// Count only mail on this owner's accepted card. A settled read and a posted shared
// fact are independent outcomes. The caller has already pinned an owner-only audience.
export async function applicationBackfillReport(db: Queryable, scope: { spaceId: string; owner: string; projectId: string }, cardId: string) {
  const card = (await db.query<{ id: string; gmail_connection_id: string; created_by_run_id: string; include_sent: boolean;
    backfill: { read_ids: string[]; message_count: number } }>(
    `SELECT d.id,d.gmail_connection_id,p.created_by_run_id,COALESCE(p.payload_json->>'include_sent','false')='true' AS include_sent,p.payload_json->'backfill' AS backfill
       FROM proposals p JOIN gmail_digests d ON d.space_id=p.space_id AND d.owner_user_id=p.owner_user_id
        AND d.gmail_connection_id=p.payload_json->>'connection_id' AND d.project_id=p.payload_json->>'project_id'
      WHERE p.id=$4 AND p.space_id=$1 AND p.owner_user_id=$2 AND d.project_id=$3 AND d.kind='application'
        AND p.status='accepted' AND p.visibility='private' AND p.proposal_type='gmail_digest_create' AND p.payload_json ? 'backfill'
        AND (d.proposal_id=p.id OR d.id=p.payload_json->>'replaces_digest_id' OR EXISTS (
          SELECT 1 FROM proposals replacement WHERE replacement.space_id=p.space_id AND replacement.owner_user_id=p.owner_user_id
            AND replacement.status='accepted' AND replacement.payload_json->>'replaces_proposal_id'=p.id
            AND replacement.payload_json->>'replaces_digest_id'=d.id))`, [scope.spaceId, scope.owner, scope.projectId, cardId])).rows[0];
  if (!card) return null;
  const selected = await readApplicationBackfillSelection(db, { ...scope, connectionId: card.gmail_connection_id, runId: card.created_by_run_id }, { readIds: card.backfill.read_ids }, card.include_sent);
  if (selected.readIds.length !== card.backfill.read_ids.length || selected.items.length !== card.backfill.message_count) return null;
  const items = (await db.query<{ message_id: string; status: string; processing_results: Record<string,string>; reason: string | null; shared_facts_posted: number }>(
    `SELECT m.id AS message_id,COALESCE(i.status,'unavailable') AS status,i.reason,COALESCE(i.processing_results,'{}'::jsonb) AS processing_results,
        (SELECT count(*)::int FROM gmail_application_shared_results s WHERE s.digest_id=$1 AND s.google_message_id=m.id AND s.posted_at IS NOT NULL) AS shared_facts_posted
       FROM unnest($2::varchar[]) AS m(id) LEFT JOIN gmail_digest_mail_items i ON i.digest_id=$1 AND i.google_message_id=m.id
      ORDER BY i.received_at DESC NULLS LAST,m.id`, [card.id, selected.items.map(item => item.id)])).rows;
  return { proposal_id: cardId, items: items.map(({ processing_results, ...item }) => ({ ...item, ...processingSummary({processing_results, reason: item.reason}) })) };
}
