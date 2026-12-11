import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { contentAccessLevelSql, contentReadSql } from "../access/contentAccessSql.js";
import { sourceLineageReadableTargets } from "../retrieval/sourcePolicy.js";
import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import { NOTE_FROM } from "./knowledgeRepositoryRows.js";
import { pmBlockText } from "./noteDocument.js";

export function escapeBacklinkRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Caller authorizes the target and supplies a same-snapshot read. */
export async function findNoteBlockBacklinks(
  db: Queryable, identity: SpaceUserIdentity, targetId: string | null, path: string, frontendOrigin?: string,
) {
  const origin = frontendOrigin ? `(${escapeBacklinkRegex(frontendOrigin.replace(/\/$/, ""))})?` : "";
  const space = escapeBacklinkRegex(encodeURIComponent(identity.spaceId));
  const hrefPattern = `^${origin}/spaces/${space}/${path}$`;
  const definition = contentResourceDefinition("space_object")!;
  const sourceScope = `n.space_id = $1 AND n.object_id IS DISTINCT FROM $3 AND so.deleted_at IS NULL
    AND n.status = 'active'
    AND ${contentReadSql("space_object", "so", "$2")}
    AND ${contentAccessLevelSql({ definition, alias: "so", userExpr: "$2" })} = 'full'`;
  // Preflight only Notes with provenance: a Source record, or a Note, Artifact or Memory entry carrying its own
  // lineage. Notes with none need no policy lookup.
  const candidates = await db.query<{ id: string }>(
    `SELECT n.object_id AS id FROM ${NOTE_FROM}
      WHERE ${sourceScope} AND EXISTS (
        SELECT 1 FROM provenance_links pl
         WHERE pl.space_id = n.space_id AND pl.target_type = 'note' AND pl.target_id = n.object_id
      )`,
    [identity.spaceId, identity.userId, targetId],
  );
  const ids = candidates.rows.map(row => row.id);
  const readable = await sourceLineageReadableTargets(
    db, identity.spaceId, "note", ids, { viewerUserId: identity.userId },
  );
  const denied = ids.filter(id => !readable.has(id));
  const { rows } = await db.query<{
    note_id: string; title: string; block_id: string; block: unknown;
  }>(
    `SELECT n.object_id AS note_id, so.title, block.value #>> '{attrs,blockId}' AS block_id, block.value AS block
       FROM ${NOTE_FROM}
       CROSS JOIN LATERAL jsonb_array_elements(
         CASE WHEN jsonb_typeof(n.content_json->'content') = 'array'
              THEN n.content_json->'content' ELSE '[]'::jsonb END
       ) WITH ORDINALITY AS block(value, position)
      WHERE ${sourceScope}
        AND n.object_id <> ALL($5::varchar[])
        AND NULLIF(block.value #>> '{attrs,blockId}', '') IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM jsonb_path_query(block.value, '$.**.marks[*] ? (@.type == "link")') AS mark(value)
          WHERE mark.value #>> '{attrs,href}' ~ $4
        )
      ORDER BY so.updated_at DESC, n.object_id, block.position
      LIMIT 100`,
    [identity.spaceId, identity.userId, targetId, hrefPattern, denied],
  );
  return rows.map(row => ({
    note_id: row.note_id,
    title: row.title,
    block_id: row.block_id,
    excerpt: pmBlockText(row.block).slice(0, 240),
  }));
}
