import { HttpError, type Queryable } from "../routeUtils/common.js";
import { readerPassage } from "../reader/passage.js";
import { visibleRoomTranscriptSql } from "../sessions/messagePath.js";
import { MODEL_NARROWED } from "../systemActions/personReadEntry.js";

/**
 * The message metadata keys a server writer sets on a person's message whose text it copied from a private source (a
 * Gmail result, digest or summary shared into the Room, `gmailSummaryShare`; a Source goal's request) rather than
 * taking it from the person's own input. Such a text follows that source's own rules, which a Room read cannot judge:
 * it is never given to the model.
 */
const SOURCE_MARKERS = [
  "gmail_result", "gmail_digest", "gmail_private_read", "shared_from", "source_project_id", "sensitive_reads", "sensitive_reads_version",
];

/**
 * Whether the Room message `alias` (a `messages` row) is one the personal Assistant's model may be given as text a
 * person wrote in the conversation, by what the server itself recorded when it wrote the message — never by what a
 * client declared about how the text was entered (`room_message_text_origins` describes the input alone): a person's
 * message (role `user`, no Agent sender, an author), with text, shown in the conversation (no `room_display` but its own),
 * and carrying no marker of text copied from a private source (`SOURCE_MARKERS`, any `source_goal_` key). Typed, pasted,
 * dictated, sent from WeChat, queued or written before any origin was recorded, it is the person's own message in the
 * Room, read as the Room shows it. An Agent reply, a notice, an internal instruction and a copied reference are not.
 * The model's pages (`listModelRoomMessages`), the release's final judgement and every continuation
 * (`readableRoomConversationRoots`) share it; the visible transcript and the reader's gate are judged beside it.
 */
export function modelRoomMessageSql(alias: string): string {
  const metadata = `COALESCE(${alias}.metadata_json, '{}'::jsonb)`;
  return `${alias}.role='user' AND ${alias}.sender_agent_id IS NULL AND ${alias}.user_id IS NOT NULL AND ${alias}.content <> ''
    AND COALESCE(${metadata}->>'room_display', 'conversation') = 'conversation'
    AND NOT (${metadata} ?| ARRAY[${SOURCE_MARKERS.map(key => `'${key}'`).join(",")}])
    AND NOT EXISTS (SELECT 1 FROM jsonb_object_keys(${metadata}) marker WHERE marker LIKE 'source\\_goal\\_%')`;
}

/** A text longer than this comes on a list page as its first passage (`rooms.conversation_messages`). */
export const ROOM_MESSAGE_PAGE_TEXT = 2_000;
/** One message's passage when the model reads on (`message_id` with `text_offset`): its default and its most. */
export const ROOM_MESSAGE_TEXT_LIMIT = 8_000, ROOM_MESSAGE_TEXT_MAX = 16_000;

/** What the model asked of one message's text: where its passage starts and how long it may be. */
export interface RoomMessageTextWindow { offset: number; limit: number }

const integerParam = (value: string | undefined, name: string, min: number, max: number): number | undefined => {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new HttpError(422, `${name} must be an integer from ${min} to ${max}`);
  }
  return Number(value);
};

/**
 * The text window the model asked for (`text_offset`, `text_limit`): only of one message (`message_id`), whose text it
 * reads on from where a passage ended. A list page gives each text's first passage (`ROOM_MESSAGE_PAGE_TEXT`).
 */
export function roomMessageTextWindow(query: Readonly<Record<string, string | undefined>>): RoomMessageTextWindow {
  const offset = integerParam(query.text_offset, "text_offset", 0, Number.MAX_SAFE_INTEGER);
  const limit = integerParam(query.text_limit, "text_limit", 1, ROOM_MESSAGE_TEXT_MAX);
  if ((offset !== undefined || limit !== undefined) && !query.message_id) {
    throw new HttpError(422, "text_offset and text_limit read on one message: pass its message_id");
  }
  return query.message_id
    ? { offset: offset ?? 0, limit: limit ?? ROOM_MESSAGE_TEXT_LIMIT }
    : { offset: 0, limit: ROOM_MESSAGE_PAGE_TEXT };
}

interface ModelMessageRow {
  id: string; space_id: string; session_id: string; user_id: string; content: string; created_at: unknown;
  author_display_name: string | null; has_input_parts: boolean;
}

/**
 * The model's page of one Room conversation the caller has just been admitted to (the Room's own gates, as the browser's
 * read applies them), chosen among the messages it may be given alone (`modelRoomMessageSql`) on the conversation's
 * visible transcript: the newest `limit` after `offset` of them, oldest first, as the browser's page is ordered, or the
 * one message `message_id` names. `offset` counts only such messages, so what is left out never moves a page, shortens
 * it or shows between its rows. Each is given as its id, conversation, Room, author, time and text — a text past its
 * window as one passage in whole characters (`readerPassage`), with where it starts and ends, its length and where to
 * read on. A message whose attachments are left out, or whose text is given as a passage, is marked given in part
 * (`MODEL_NARROWED`) for the person's receipt alone.
 */
export async function listModelRoomMessages(
  db: Queryable, spaceId: string, conversation: { id: string; room_id: string },
  page: { limit: number; offset: number; message_id?: string }, text: RoomMessageTextWindow,
): Promise<Array<Record<string | symbol, unknown>>> {
  const rows = (await db.query<ModelMessageRow>(
    `SELECT m.id, m.space_id, m.session_id, m.user_id, m.content, m.created_at,
            NULLIF(btrim(author.display_name), '') AS author_display_name,
            EXISTS (SELECT 1 FROM message_input_parts part WHERE part.space_id = m.space_id AND part.message_id = m.id) AS has_input_parts
       FROM (
         SELECT m.* FROM messages m
          WHERE m.session_id = $1 AND m.space_id = $2
            AND ${visibleRoomTranscriptSql({ alias: "m", spaceParam: "$2", sessionParam: "$1" })}
            AND ${modelRoomMessageSql("m")}
            AND ($5::varchar IS NULL OR m.id = $5)
          ORDER BY m.path_depth DESC, m.id DESC
          LIMIT $3 OFFSET $4
       ) m
       LEFT JOIN users author ON author.id = m.user_id
      ORDER BY m.path_depth ASC, m.id ASC`,
    [conversation.id, spaceId, page.limit, page.message_id ? 0 : page.offset, page.message_id ?? null],
  )).rows;
  return rows.map(row => {
    const { start, end } = readerPassage(row.content, text.offset, text.limit);
    const whole = start === 0 && end === row.content.length;
    return {
      id: row.id, space_id: row.space_id, session_id: conversation.id, room_id: conversation.room_id, role: "user",
      user_id: row.user_id, ...(row.author_display_name && { author_display_name: row.author_display_name }),
      created_at: row.created_at, content: row.content.slice(start, end),
      ...(!whole && {
        text_offset: start, text_end: end, text_length: row.content.length,
        ...(end < row.content.length && { next_text_offset: end }),
      }),
      ...((row.has_input_parts || !whole) && { [MODEL_NARROWED]: true }),
    };
  });
}
