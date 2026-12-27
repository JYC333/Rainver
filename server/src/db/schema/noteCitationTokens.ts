/**
 * The words of a Note's links and pointers, as `ix_notes_citation_candidates` stores them. A query uses the index only
 * by this same expression, so both take it from here; `modules/knowledge/noteCitationCandidates.ts` is its one reader.
 *
 * A word is at most as long as an id (36); a longer run separates, as any other character does. Each run of `%` leaves
 * the word `encoded_url`, which finds the links whose ids only show once decoded.
 */
export const NOTE_CITATION_TOKENS_SQL = `regexp_split_to_array(
		jsonb_path_query_array(content_json, '$.**.attrs.noteId')::text || ' ' ||
		regexp_replace(jsonb_path_query_array(content_json, '$.**.attrs.href')::text, '%+', ' encoded_url ', 'g'),
		'[^a-zA-Z0-9_-]+|[a-zA-Z0-9_-]{37,}')`;

/**
 * Whether a Note's body holds a link, pointer or block reference at all: what `ix_notes_with_references` keeps, so that
 * reading the references of many Notes (`modules/knowledge/myNoteGraph.ts`) opens only the bodies that have some.
 *
 * The condition itself is the body of this function, in migration 0042 and nowhere else. A function so that it can say
 * what it costs: the planner takes looking through a body for next to nothing, and would read every Note instead. It is
 * PL/pgSQL because PostgreSQL would put the body of an SQL function in its place and lose that cost. Another condition
 * is another function under a new name with an index of its own: what an index holds does not follow a changed function.
 */
export const NOTE_HAS_REFERENCES_SQL = "rainver_note_has_references(content_json)";
