import { createHash } from "node:crypto";
import type { ServerConfig } from "../../config.js";
import { HttpError, optionalString, parsePage, type Queryable } from "../routeUtils/common.js";
import { MODEL_NARROWED, namedOnly, optionalPointer, personReadEntry, pointerAt, pointersOf, referenceOnly, type PersonReadInput } from "../systemActions/personReadEntry.js";
import { roomMessageTextWindow } from "./modelTranscript.js";
import { RoomService } from "./service.js";

type RoomReads = Pick<RoomService, "listRooms" | "getRoom" | "listConversations" | "listConversationRecords" | "listMessages" | "listModelMessages">;

const deps = (db: Queryable, config?: ServerConfig): RoomReads => {
  if (!config) throw new Error("Room reads require the server configuration");
  return new RoomService(config, db);
};

const record = (value: unknown) => value && typeof value === "object" ? value as Record<string, unknown> : null;

/** User pointers naming each id of a list; a single null (nothing released) when it is not a list of ids. */
const userIds = (value: unknown) => Array.isArray(value) && value.every(id => typeof id === "string" && id.length > 0)
  ? value.map(id => namedOnly({ resource_type: "user", id: id as string }))
  : [null];

/**
 * Everyone and everything a Room record names besides itself: its Project, its
 * folder, the person who created it and the one it is personal to, and each
 * Agent its conversation defaults list (`publicRoom` keeps their ids). The
 * row is attributed to each, though it carries none of their content.
 */
const roomRecordPointers = (room: unknown) => [
  namedOnly(pointerAt("project", room, "project_id")),
  ...optionalPointer("project_folder", room, "project_folder_id").map(namedOnly),
  namedOnly(pointerAt("user", room, "created_by_user_id")),
  ...optionalPointer("user", room, "personal_for_user_id").map(namedOnly),
  ...(Array.isArray(record(room)?.conversation_defaults_json) ? record(room)!.conversation_defaults_json as unknown[] : [])
    .map(item => namedOnly(pointerAt("agent", item, "agent_id"))),
];

/**
 * A Room row carries its title and conversation participation defaults and
 * names its Project, creator and default Agents. The detail adds each user
 * member by id, each Agent member with its name and runtime Host status, and
 * the audience's names with their ids. The ids serve attribution only: the
 * browser receives the public `RoomDetail` without them.
 */
export const roomPersonReads = {
  list: personReadEntry<RoomReads>({
    id: "rooms.list", resource: "room", url: "/api/v1/rooms", deps, limitQuery: true,
    pointers: row => [pointerAt("room", row), ...roomRecordPointers(row)],
    read: (rooms, identity, { query }) =>
      rooms.listRooms(identity, { ...parsePage(query, 50), project_id: optionalString(query.project_id) }),
  }),
  get: personReadEntry<RoomReads>({
    id: "rooms.get", resource: "room", url: "/api/v1/rooms/:roomId", deps,
    pointers: row => {
      const room = record(row)?.room;
      return [
        pointerAt("room", room), ...roomRecordPointers(room),
        ...pointersOf("user", row, "user_members", "user_id").map(namedOnly),
        // Everyone the detail names: the audience (a mainline reader without a roster row too) and the members a
        // private Agent is shared with, from the ids the same query produced.
        ...userIds(record(row)?.other_member_ids),
        ...pointersOf("agent", row, "agent_members", "agent_id"),
        ...(Array.isArray(record(row)?.agent_members) ? (record(row)!.agent_members as unknown[]) : [])
          .flatMap(member => userIds(record(member)?.private_shared_user_ids ?? [])),
      ];
    },
    read: (rooms, identity, { params }) => rooms.getRoom(identity, params.roomId ?? "", { attribution: true }),
    browserBody: body => {
      const { other_member_ids: _ids, ...detail } = body as Record<string, unknown>;
      return detail;
    },
  }),
};

/** A refusal the Room routes answer as `sendRoomError` does: a schema error is a 422 with its message. */
async function roomRead<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof Error && error.name === "ZodError") throw new HttpError(422, error.message);
    throw error;
  }
}

/** `?status=archived` or `?status=deleted` (the recycle bin); anything else is the active list. */
function conversationListStatus(value: unknown): { status?: "archived" | "deleted" } {
  return value === "archived" || value === "deleted" ? { status: value } : {};
}

/** The message page as the Room route reads it: `message_id` reads one exact message however old it is. */
const messagePage = (query: PersonReadInput["query"]) =>
  ({ ...parsePage(query, 200), ...(query.message_id ? { message_id: query.message_id } : {}) });

/**
 * A reader that sends `known_revision` (empty for none held) also gets the page's revision, a digest of everything it
 * was given, and is answered `unchanged`, without the content, while it would be given the same again. The page is
 * read and judged all the same: a revision saves the transfer, never an access check.
 */
function sinceRevision<Page extends { limit: number; offset: number }>(page: Page, known: unknown) {
  if (typeof known !== "string") return page;
  const revision = createHash("sha256").update(JSON.stringify(page)).digest("base64url");
  return revision === known
    ? { items: [], task_group_ids: [], limit: page.limit, offset: page.offset, revision, unchanged: true }
    : { ...page, revision };
}

/**
 * The active conversations of one Room (`GET /api/v1/rooms/:roomId/conversations`) and one conversation's transcript
 * (`.../conversations/:sessionId/messages`), shared with the personal Assistant. The browser routes and the person's
 * card read them exactly as before — the same refusals, paging, `known_revision` and recycle bin.
 *
 * The model reads its own page of the list (`modelSelector`): the active conversations alone, each as its own record
 * and who else reads it, in creation order (`RoomService.listConversationRecords`: id, Space, Room, Project,
 * `created_at` and audience). Never its title — an automatic title may be drawn from content the model is not given (a
 * withheld Gmail summary, an Agent's reply) — nor anything its messages or Runs move (`updated_at`, `last_message_at`,
 * `is_running`, `can_delete_empty`, the browser's activity order), nor a `total`: what the model is not given never
 * changes which conversations its page holds or what it says of them. The receipt names this projection
 * (`ROOM_CONVERSATION_PROJECTION`), and the person's card describes the model's page only by it. The row
 * gives none of the conversation's content, so its root (`room_conversation`) is given at summary level
 * (`contentRead: false`, kept on the release record's root) and judged again at the release and on every continuation
 * by the Room's own read gate (`rooms/releaseGate.ts`); its Room, Project and each person its audience names are named
 * beside it.
 *
 * Of a transcript (`ROOM_MESSAGE_PROJECTION`) the model reads its own pages (`RoomService.listModelMessages`): the same
 * Room and conversation gates and refusals as the browser's, read as the person, then chosen among the messages people
 * wrote on the visible transcript alone (`modelRoomMessageSql`, by what the server recorded when it wrote each — an
 * Agent reply, a notice, a copied reference or text shared from a private source is never among them; how the person
 * entered their text is not asked), so its `offset` and `limit` count only those and nothing left out shows on a page.
 * Each is given as its author, time and text, without attachments; a long text as one passage at a time
 * (`text_offset`, with `message_id`). A given message is attributed to itself (`room_message`), its author and Room, and
 * its conversation by reference at summary level; it is announced by its conversation (the row's root) with the
 * message beside it, and judged again at the release and on every continuation by the Room's read gate and the same
 * predicate (`readableRoomConversationRoots`).
 */
export const roomConversationPersonReads = {
  conversations: personReadEntry<RoomReads>({
    id: "rooms.conversations", resource: "room_conversation", url: "/api/v1/rooms/:roomId/conversations", deps, limitQuery: true,
    pointers: row => {
      const ids = record(row)?.audience_other_member_ids, names = record(record(row)?.audience)?.other_member_names;
      // The audience's names are attributed to exactly as many ids of the same query.
      if (!Array.isArray(ids) || !Array.isArray(names) || ids.length !== names.length) return null;
      const conversation = pointerAt("room_conversation", row);
      return [
        conversation && { ...conversation, contentRead: false }, namedOnly(pointerAt("room", row, "room_id")),
        namedOnly(pointerAt("project", row, "project_id")), ...userIds(ids),
      ];
    },
    read: (rooms, identity, { params, query }) => roomRead(() => rooms.listConversations(identity, params.roomId ?? "", {
      ...parsePage(query, 50), ...conversationListStatus(query.status),
      knownRevision: typeof query.known_revision === "string" ? String(query.known_revision) : undefined,
    })),
    modelSelector: ({ query }) => {
      parsePage(query, 50);
      if (conversationListStatus(query.status).status) {
        throw new HttpError(422, "The personal Assistant reads only a Room's active conversations");
      }
    },
    modelPage: async (rooms, identity, { params, query }) => ({
      page: await rooms.listConversationRecords(identity, params.roomId ?? "", parsePage(query, 50)),
      skipped: 0,
    }),
  }),
  messages: personReadEntry<RoomReads>({
    id: "rooms.conversation_messages", resource: "room_conversation", url: "/api/v1/rooms/:roomId/conversations/:sessionId/messages",
    // A page is the newest `limit` after `offset`, oldest first: a smaller page at the same `offset` is this page's tail.
    deps, limitQuery: true, pagedKeepsNewest: true,
    read: (rooms, identity, { params, query }) =>
      roomRead(async () => sinceRevision(await rooms.listMessages(identity, params.roomId ?? "", params.sessionId ?? "", messagePage(query)), query.known_revision)),
    // A message row is announced by its conversation (its root); the message, its author and Room are named beside it.
    pointers: row => [
      referenceOnly(pointerAt("room_conversation", row, "session_id")), pointerAt("room_message", row),
      namedOnly(pointerAt("room", row, "room_id")), namedOnly(pointerAt("user", row, "user_id")),
    ],
    modelSelector: ({ query }) => { messagePage(query); roomMessageTextWindow(query); },
    modelPage: async (rooms, identity, { params, query }, releasable) => {
      const body = await roomRead(() => rooms.listModelMessages(identity, params.roomId ?? "", params.sessionId ?? "",
        messagePage(query), roomMessageTextWindow(query)));
      const verdicts = body.items.length ? await releasable(body.items) : [];
      const kept = body.items.filter((_, index) => verdicts[index]);
      return { page: { items: kept, limit: body.limit, offset: body.offset }, skipped: body.items.length - kept.length };
    },
    // Nothing the page left out is told to the model; the receipt alone counts it.
    skipsUntold: true,
    // A message given without its attachments, or as one passage of its text: given in part, on the receipt alone.
    modelNarrowed: row => !!(row && typeof row === "object" && (row as Record<symbol, unknown>)[MODEL_NARROWED]),
  }),
};
