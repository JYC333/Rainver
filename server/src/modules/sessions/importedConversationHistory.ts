import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { contentAccessLevelSql, contentReadSql, roomAudienceMemberSql, roomConversationAudienceSql } from "../access/contentAccessSql.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { fenced } from "../rooms/threadReferences.js";
import { visibleMessagePathSql } from "./messagePath.js";

const imported = contentResourceDefinition("imported_session")!;

function fullAccess(user: string): string {
  return `(${contentReadSql("imported_session", "source", user, { includeOversight: false })}
    AND ${contentAccessLevelSql({ definition: imported, alias: "source", userExpr: user, includeOversight: false })} = 'full')`;
}

/** Only system-authored whole-session references confer eligibility for live reads. */
export function wholeImportIdSql(alias: string): string {
  return `CASE WHEN ${alias}.role = 'system'
    AND ${alias}.metadata_json->>'room_display' = 'reference'
    AND ${alias}.metadata_json->'reference'->>'kind' = 'imported_session'
    THEN ${alias}.metadata_json->'reference'->>'source_id' END`;
}

export type ImportedHistoryRequest = {
  imported_session_id: string;
  since?: string;
  until?: string;
} & (
  | { query: string; max_results: number }
  | { message_ids?: string[]; after_record_id?: string; max_messages: number }
);

type HistoryRow = {
  permitted: boolean;
  cursor_valid: boolean;
  id: string | null;
  kind: string;
  at: Date | null;
  body: string | null;
  record_clipped: boolean;
};

/**
 * Read through a live Run, a reference on the visible branch, and the current
 * full-content audience. Resolve access and data in one SQL snapshot.
 */
export async function readImportedConversationHistory(
  db: Queryable, input: { spaceId: string; sessionId: string; runId: string; request: ImportedHistoryRequest },
) {
  const { request } = input;
  const search = "query" in request;
  const limit = search ? request.max_results : Math.min(request.max_messages, 20);
  const query = search ? request.query : null;
  const ids = search ? null : request.message_ids ?? null;
  const cursor = search ? null : request.after_record_id ?? null;
  if (ids && cursor) throw new HttpError(422, "Use record ids or a page cursor, not both");

  const instructor = "instructor.id";
  const result = await db.query<HistoryRow>(
    `WITH allowed AS (
       SELECT source.id
         FROM imported_sessions source
         JOIN sessions session ON session.space_id = source.space_id AND session.project_id = source.project_id
         JOIN rooms room ON room.space_id = session.space_id AND room.id = session.room_id AND room.project_id = source.project_id
         JOIN runs run ON run.id = $4 AND run.space_id = session.space_id AND run.session_id = session.id
         JOIN users instructor ON instructor.id = run.instructed_by_user_id
        WHERE source.space_id = $1 AND session.id = $2 AND source.id = $3
          AND session.status = 'active' AND room.status = 'active'
          AND run.status IN ('queued', 'running', 'cancelling', 'waiting_for_review', 'waiting_for_dependency')
          AND ${roomAudienceMemberSql("room", "instructor")}
          AND ${roomConversationAudienceSql("$1", "$2", instructor)}
          AND ${fullAccess(instructor)}
          AND NOT EXISTS (
            SELECT 1 FROM users reader
             WHERE ${roomAudienceMemberSql("room", "reader")}
               AND ${roomConversationAudienceSql("$1", "$2", "reader.id")}
               AND ${fullAccess("reader.id")} IS NOT TRUE
          )
          AND EXISTS (
            SELECT 1 FROM messages ref
             WHERE ref.space_id = $1 AND ref.session_id = $2
               AND (${wholeImportIdSql("ref")}) = source.id
               AND ${visibleMessagePathSql({ alias: "ref", spaceParam: "$1", sessionParam: "$2" })}
          )
     ), cursor_record AS (
       SELECT sequence, record.id FROM allowed
         JOIN imported_session_records record ON record.space_id = $1 AND record.imported_session_id = allowed.id
        WHERE record.id = $9::varchar
     ), page AS (
       SELECT record.id, record.sequence, record.kind, record.occurred_at AS at,
              CASE WHEN $5::text IS NULL THEN left(body.text, 8000)
                   ELSE substring(body.text FROM greatest(1, strpos(lower(body.text), lower($5)) - 160) FOR 520) END AS body,
              (record.truncated OR length(body.text) > 8000) AS record_clipped
         FROM allowed
         JOIN imported_session_records record ON record.space_id = $1 AND record.imported_session_id = allowed.id
         CROSS JOIN LATERAL (SELECT concat_ws(E'\\n', record.text, record.tool_name, record.tool_input, record.tool_output) AS text) body
        WHERE ($5::text IS NULL OR strpos(lower(body.text), lower($5)) > 0)
          AND ($6::timestamptz IS NULL OR record.occurred_at >= $6)
          AND ($7::timestamptz IS NULL OR record.occurred_at <= $7)
          AND ($8::varchar[] IS NULL OR record.id = ANY($8))
          AND ($9::varchar IS NULL OR (record.sequence, record.id) > (SELECT sequence, id FROM cursor_record))
        ORDER BY record.sequence, record.id
        LIMIT $10
     )
     SELECT EXISTS (SELECT 1 FROM allowed) AS permitted,
            ($9::varchar IS NULL OR EXISTS (SELECT 1 FROM cursor_record)) AS cursor_valid, page.*
       FROM (SELECT 1) anchor LEFT JOIN page ON true
      ORDER BY page.sequence, page.id`,
    [input.spaceId, input.sessionId, request.imported_session_id, input.runId, query,
      request.since ?? null, request.until ?? null, ids, cursor, limit + 1],
  );
  if (!result.rows[0]?.permitted) throw new HttpError(404, "Referenced import is unavailable to this conversation");
  if (!result.rows[0].cursor_valid) throw new HttpError(422, "The imported history page cursor is invalid");
  const rows = result.rows.filter(row => row.id !== null);
  const truncated = rows.length > limit;
  const kept = rows.slice(0, limit);
  if (search) {
    return {
      hits: kept.map(row => ({
        id: row.id, kind: row.kind, at: row.at, excerpt: fenced("Imported transcript excerpt", row.body ?? "", "external_untrusted"),
      })),
      truncated,
    };
  }
  // Each page advances after its last delivered record, including when the
  // total output budget stops it before the requested row limit.
  let remaining = 24_000;
  const records = [];
  for (const row of kept) {
    const text = row.body ?? "";
    if (text.length > remaining) break;
    remaining -= text.length;
    records.push({
      id: row.id, kind: row.kind, at: row.at, truncated: row.record_clipped,
      content: fenced("Imported transcript record", text, "external_untrusted"),
    });
  }
  const hasMore = truncated || records.length < kept.length;
  return { records, truncated: hasMore, next_after_record_id: hasMore ? records.at(-1)?.id ?? null : null };
}
