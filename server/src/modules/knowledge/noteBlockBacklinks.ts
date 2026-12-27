import { noteAnchorId, noteChildren, isNoteListItem, type NoteNode } from "@rainver/reader-document";
import { contentFullReadSql } from "../access/contentAccessSql.js";
import { sourceLineageReadableTargets } from "../retrieval/sourcePolicy.js";
import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import { NOTE_FROM } from "./knowledgeRepositoryRows.js";
import { noteCitationCandidates } from "./noteCitationCandidates.js";
import { objectValue } from "../routeUtils/common.js";
import { pmBlockText } from "./noteDocument.js";

export function escapeBacklinkRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** What a link must name to cite a target. */
export interface CitedTarget {
  /** An id that stands in every link `path` matches, whole and between characters that no id has: `noteCitationCandidates` finds the links by it. */
  id: string;
  /** Regular expression of the link after its Space. */
  path: string;
  /** The Note that is the target: what it says of itself is no backlink. */
  note?: true;
}

/** Caller authorizes the target and supplies a same-snapshot read. */
export async function findNoteBlockBacklinks(
  db: Queryable, identity: SpaceUserIdentity, { id, path, note }: CitedTarget, frontendOrigin?: string,
) {
  // Everything below asks only of these; none is told of before it passed.
  const candidates = await noteCitationCandidates(db, [identity.spaceId], id);
  if (candidates?.length === 0) return [];
  const scope = [identity.spaceId, identity.userId, note ? id : null, ...candidates ? [candidates] : []];
  const origin = frontendOrigin ? `(${escapeBacklinkRegex(frontendOrigin.replace(/\/$/, ""))})?` : "";
  const space = escapeBacklinkRegex(encodeURIComponent(identity.spaceId));
  const hrefPattern = `^${origin}/spaces/${space}/${path}$`;
  const sourceScope = `n.space_id = $1 AND n.object_id IS DISTINCT FROM $3 AND so.deleted_at IS NULL
    AND n.status = 'active'
    ${candidates ? "AND n.object_id = ANY($4::varchar[]) AND so.id = ANY($4::varchar[])" : ""}
    AND ${contentFullReadSql("space_object", "so", "$2")}`;
  // Preflight only Notes with provenance: a Source record, or a Note, Artifact or Memory entry carrying its own
  // lineage. Notes with none need no policy lookup.
  const lineaged = await db.query<{ id: string }>(
    `SELECT n.object_id AS id FROM ${NOTE_FROM}
      WHERE ${sourceScope} AND EXISTS (
        SELECT 1 FROM provenance_links pl
         WHERE pl.space_id = n.space_id AND pl.target_type = 'note' AND pl.target_id = n.object_id
      )`,
    scope,
  );
  const ids = lineaged.rows.map(row => row.id);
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
        AND n.object_id <> ALL($${scope.length + 2}::varchar[])
        AND NULLIF(block.value #>> '{attrs,blockId}', '') IS NOT NULL
        AND (EXISTS (
          SELECT 1 FROM jsonb_path_query(block.value, '$.**.marks[*] ? (@.type == "link")') AS mark(value)
          WHERE mark.value #>> '{attrs,href}' ~ $${scope.length + 1}
        ) OR ($3::varchar IS NOT NULL AND jsonb_path_exists(
          block.value, '$.** ? (@.type == "noteBlockReference" || @.type == "notePointer").attrs.noteId ? (@ == $note)',
          jsonb_build_object('note', $3::text))))
      ORDER BY so.updated_at DESC, n.object_id, block.position
      LIMIT 100`,
    [...scope, hrefPattern, denied],
  );
  const href = new RegExp(hrefPattern);
  function sources(node: NoteNode, anchor: NoteNode, found: Map<string, NoteNode>) {
    const current = isNoteListItem(node.type) && noteAnchorId(node) ? node : anchor;
    const attrs = objectValue(node.attrs);
    const links = Array.isArray(node.marks) ? node.marks.map(objectValue) : [];
    if (links.some(mark => mark.type === "link" && href.test(String(objectValue(mark.attrs).href ?? ""))) ||
      (note && attrs.noteId === id && (node.type === "noteBlockReference" ||
        (node.type === "notePointer" && attrs.spaceId === identity.spaceId)))) {
      const blockId = noteAnchorId(current);
      if (blockId) found.set(blockId, current);
    }
    for (const child of noteChildren(node)) sources(child, current, found);
  }
  return rows.flatMap(row => {
    const block = objectValue(row.block);
    const matched = new Map<string, NoteNode>();
    sources(block, block, matched);
    return [...matched].map(([block_id, source]) => ({
      note_id: row.note_id,
      title: row.title,
      block_id,
      excerpt: pmBlockText(source).slice(0, 240),
    }));
  }).slice(0, 100);
}
