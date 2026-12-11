import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { ServerConfig } from "../../src/config.js";
import type { Queryable } from "../../src/modules/routeUtils/common.js";
import { ProposalApplierRegistry } from "../../src/modules/proposals/applierRegistry.js";
import { insertProposalRow } from "../../src/modules/proposals/reviewPackets.js";
import { registerKnowledgeProposalAppliers } from "../../src/modules/knowledge/proposalApplier.js";

export async function insertKnowledgeItem(
  pool: Pool,
  input: {
    id: string;
    spaceId: string;
    title: string;
    content: string;
    knowledgeKind?: string;
    slug?: string | null;
    aliases?: string[];
    status?: string;
    visibility?: string;
    ownerUserId?: string | null;
    createdByUserId?: string | null;
    projectFolderId?: string | null;
    projectId?: string | null;
    updatedAt?: string;
  },
): Promise<void> {
  const status = input.status ?? "active";
  const visibility = input.visibility ?? "space_shared";
  const plainText = input.content;
  const updatedAt = input.updatedAt ?? new Date().toISOString();
  await pool.query(
    `WITH obj AS (
       INSERT INTO space_objects (id, space_id, object_type, title, summary, visibility, owner_user_id, primary_project_id, project_folder_id, created_by_user_id, created_at, updated_at) VALUES (
         $1, $2, 'knowledge_item', $3, left($4, 200), $6,
         $7, $8, $9, $10,
         $14::timestamptz, $14::timestamptz
       )
     )
     INSERT INTO knowledge_items (
       object_id, space_id, status, root_item_id, knowledge_kind, slug, aliases_json,
       content, content_format, content_schema_version, plain_text,
       verification_status, reflection_status, tags_json, version
     ) VALUES (
       $1, $2, $5, $1, $11, $12, $13::jsonb,
       $4, 'markdown', 1, $4,
       'unverified', 'unreviewed', '[]'::jsonb, 1
     )`,
    [
      input.id,
      input.spaceId,
      input.title,
      plainText,
      status,
      visibility,
      input.ownerUserId ?? null,
      input.projectId ?? null,
      input.projectFolderId ?? null,
      input.createdByUserId ?? null,
      input.knowledgeKind ?? "concept",
      input.slug ?? null,
      JSON.stringify(input.aliases ?? []),
      updatedAt,
    ],
  );
}

/** A top-level normal note collection; returns its id. */
export async function insertNoteCollection(pool: Pool, input: { space: string; name: string }): Promise<string> {
  const id = randomUUID();
  const now = new Date().toISOString();
  await pool.query(
    `INSERT INTO note_collections (id,space_id,parent_id,name,system_role,sort_order,is_system,is_hidden,created_at,updated_at)
     VALUES ($1,$2,NULL,$3,'normal',0,false,false,$4,$4)`,
    [id, input.space, input.name, now],
  );
  return id;
}


/**
 * Apply a Claim proposal through the formal Knowledge applier (authority
 * replay, root `FOR UPDATE`, `claims`, then `claim_sources`). The proposal row
 * is committed on `pool`; the apply runs on `db`, which may be a writer's open
 * transaction a race test holds.
 */
export async function applyClaimProposal(
  pool: Pool,
  db: Queryable,
  config: ServerConfig,
  input: { spaceId: string; userId: string; proposalType: "claim_create" | "claim_update"; payload: Record<string, unknown> },
): Promise<string> {
  const title = `${input.proposalType} fixture`;
  const row = await insertProposalRow(pool, {
    spaceId: input.spaceId, proposalType: input.proposalType, title, payload: input.payload, rationale: "fixture",
    createdByUserId: input.userId, ownerUserId: input.userId, visibility: "space_shared",
  });
  const registry = new ProposalApplierRegistry();
  registerKnowledgeProposalAppliers(registry);
  const applied = await registry.apply({
    config, db, userId: input.userId,
    proposal: {
      id: row.id, space_id: input.spaceId, proposal_type: input.proposalType, title, payload_json: input.payload,
      project_folder_id: null, visibility: "space_shared", created_by_user_id: input.userId, owner_user_id: input.userId, project_id: null,
    },
  });
  return (applied.result as { claim: { id: string } }).claim.id;
}
