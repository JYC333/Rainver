import { NoteBlockReferenceSchema, SpaceObjectProfileListRequestSchema } from "@rainver/protocol";
import { csvQuery, HttpError, independentPoolOrNull, optionalString, parsePage, withQueryableTransaction, withReadSnapshot, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { givenOrSummary, MODEL_NARROWED, namedOnly, optionalPointer, ownGated, personReadEntry, pointerAt, type PersonReadInput, type ReadPointer } from "../systemActions/personReadEntry.js";
import { passageNumber, READER_BODY_TEXT_LIMIT, READER_BODY_TEXT_MAX, readerPassage } from "../reader/passage.js";
import { addressableNoteBlocks } from "./noteBlockIds.js";
import { pmBlocksText } from "./noteDocument.js";
import { PgKnowledgeRepository } from "./repository.js";
import type { ServerConfig } from "../../config.js";
import { optionalObject } from "../routeUtils/values.js";

const deps = (db: Queryable) => new PgKnowledgeRepository(db);
const citationTargets = {
  "source-item": ["source_item", "sourceItemBlockBacklinks"],
  task: ["task", "taskBlockBacklinks"],
  artifact: ["artifact", "artifactBlockBacklinks"],
  conversation: ["session", "conversationBlockBacklinks"],
  object: ["space_object", "objectBlockBacklinks"],
} as const;

function citationTarget(kind: string | undefined) {
  if (!kind || !Object.hasOwn(citationTargets, kind)) throw new HttpError(404, "Not found");
  return citationTargets[kind as keyof typeof citationTargets];
}

/** A request validation failure's first issue, as the Knowledge routes report it (422). */
export function validationMessage(issues: Array<{ path: Array<string | number>; message: string }>): string {
  const issue = issues[0];
  if (!issue) return "Invalid request body";
  const path = issue.path.length ? `${issue.path.join(".")}: ` : "";
  return `${path}${issue.message}`;
}

/** The tree's page size: 1000 when absent, as the browser always reads it; otherwise an integer from 1 to 1000. */
function treeLimit(value: string | undefined): number {
  if (value === undefined || value === "") return 1000;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new HttpError(422, "limit must be an integer between 1 and 1000");
  return limit;
}
/** A Note's revision page: 20 when absent; otherwise an integer from 1 to 50, as the history keeps at most 50. */
function revisionLimit(value: string | undefined): number {
  if (value === undefined || value === "") return 20;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new HttpError(422, "limit must be an integer between 1 and 50");
  return limit;
}
const noteId = (params: Record<string, string | undefined>) => params.noteId ?? "";

/** Graph node keys distinguish block/citation nodes from their canonical records. */
function noteGraphPointer(node: unknown): ReadPointer | null {
  const row = optionalObject(node);
  if (!row || typeof row.id !== "string") return null;
  const kind = row.kind;
  if (kind === "note") {
    const path = optionalObject(row.metadata)?.path;
    // The repository emits this path for both whole Notes and their block
    // nodes. Read its canonical Note ID rather than recording the graph key.
    if (typeof path !== "string") return pointerAt("space_object", node);
    const match = /^\/knowledge\/notes\/([^/#?]+)(?:#note-(?:block|version)-.*)?$/.exec(path);
    if (!match) return null;
    try {
      return pointerAt("space_object", { id: decodeURIComponent(match[1]!) });
    } catch {
      return null;
    }
  }
  if (kind === "knowledge_item" || kind === "inquiry_thread" || kind === "claim" || kind === "source") {
    return pointerAt("space_object", node);
  }
  if (kind !== "conversation" && kind !== "task" && kind !== "artifact" && kind !== "source_item") return null;
  try {
    const key: unknown = JSON.parse(row.id);
    return Array.isArray(key) && key.length === 2 && key[0] === kind
      ? pointerAt(kind === "conversation" ? "session" : kind, { id: key[1] })
      : null;
  } catch {
    return null;
  }
}

/** The browser may supply a cache validator. The Assistant always receives the checked body. */
export function readNoteBlock(
  db: Queryable,
  identity: SpaceUserIdentity,
  { params, query: { block_id, version }, redisplay }: PersonReadInput,
  validator?: string,
) {
  const pointer = NoteBlockReferenceSchema.safeParse({
    noteId: params.noteId,
    sourceBlockId: block_id,
    version: version === undefined ? null : typeof version === "string" && /^\d+$/.test(version) ? Number(version) : NaN,
  });
  if (!pointer.success) throw new HttpError(400, "Invalid note block reference");
  return withQueryableTransaction(db, async tx => {
    if (independentPoolOrNull(db)) await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    return new PgKnowledgeRepository(tx).readNoteBlockReference(identity, pointer.data, {
      validator,
      logRead: !redisplay,
    });
  });
}

/**
 * A link row (`noteLinkAsEntityLinkOut`) carries both endpoints' titles: the
 * link itself (`object_relation`, as a Thread's Note links are keyed) and the
 * two objects it joins.
 */
const linkPointers = (row: unknown) => [
  pointerAt("object_relation", row), pointerAt("space_object", row, "source_id"), pointerAt("space_object", row, "target_id"),
];

/** A relation row between two Knowledge objects names both ends by id (`from`/`to` keys). */
const relationPointers = (from: string, to: string) => (row: unknown) => [
  pointerAt("object_relation", row), pointerAt("space_object", row, from), pointerAt("space_object", row, to),
];

/** Typed references that name a managed record of the same canonical type. */
const REF_RECORD_TYPES = new Set(["activity", "artifact", "extracted_evidence", "source_snapshot", "source_item"]);

/**
 * A claim's evidence row quotes its source: the claim, the source object, the
 * Source connection it came through, and the record its typed reference names
 * (a `run_event` by the Run it belongs to, `source_ref_run_id`; an
 * `external_pointer` names nothing managed beyond its connection). The claim
 * is named only: the row carries the evidence, not the claim's text. A
 * reference of another kind, or a Run event without its Run, cannot be
 * attributed.
 */
const claimSourcePointers = (row: unknown, claimKey = "claim_id"): Array<ReadPointer | null> => {
  const source = optionalObject(row);
  const refType = typeof source?.source_ref_type === "string" && source.source_ref_type ? source.source_ref_type : null;
  const ref = !refType ? [] : REF_RECORD_TYPES.has(refType) ? [pointerAt(refType, row, "source_ref_id")]
    : refType === "run_event" ? [pointerAt("run", row, "source_ref_run_id")]
    : refType === "external_pointer" && source?.source_connection_id ? []
    : [null];
  return [
    // The row belongs to the claim but carries none of its text, so the claim's own Source lineage is not the row's.
    namedOnly(pointerAt("space_object", row, claimKey)),
    ...optionalPointer("space_object", row, "source_object_id"),
    ...optionalPointer("source_connection", row, "source_connection_id"),
    ...ref,
  ];
};

/**
 * A Knowledge item's provenance (`source_refs`) names each source by type and
 * id; its evidence carries an excerpt of the item's own content.
 */
const itemPointers = (row: unknown): Array<ReadPointer | null> => {
  const refs = optionalObject(row)?.source_refs;
  return [
    pointerAt("space_object", row),
    // A provenance that is not a list cannot be attributed.
    ...(Array.isArray(refs) ? refs.flatMap(ref => {
      const type = optionalObject(ref)?.source_type;
      return typeof type === "string" && type ? [pointerAt(type, ref, "source_id")] : [null];
    }) : [null]),
  ];
};

const itemId = (params: Record<string, string | undefined>) => params.itemId ?? "";
/**
 * The item a backlink read is confined to. Backlinks filter by it, so a
 * missing or blank id would widen one item's backlinks to the whole Space's
 * links; it is refused instead.
 */
const backlinkTarget = (params: Record<string, string | undefined>) => {
  if (!params.itemId?.trim()) throw new HttpError(422, "itemId is required");
  return params.itemId;
};
const claimId = (params: Record<string, string | undefined>) => params.claimId ?? "";

/**
 * A Knowledge item's source link quotes the Source it cites (`quote`,
 * `locator`, `note`, withheld unless both are readable in full): the item and
 * that Source object.
 */
const itemSourcePointers = (row: unknown) => [pointerAt("space_object", row, "knowledge_item_id"), pointerAt("space_object", row, "source_id")];

/**
 * Whether an item's source links recorded a read: exactly the links read in
 * full (`content_withheld: false`) are recorded, whether or not their quote,
 * locator or note holds anything.
 */
const itemSourcesRecorded = (body: unknown) => Array.isArray(body) && body.some(row => optionalObject(row)?.content_withheld === false);

/**
 * A relation row with a summary (`objectRelationOut`, an item's or claim's
 * relation) joins two objects and names the claim or object it was drawn
 * from, which its `evidence_summary` restates. The relation's own pointer
 * carries that Source lineage too, so a row is attributed alike whichever of
 * the three reads returned it.
 */
const summarizedRelationPointers = (from: string, to: string) => (row: unknown) => [
  ...relationPointers(from, to)(row),
  ...optionalPointer("space_object", row, "source_claim_id"),
  ...optionalPointer("space_object", row, "source_object_id"),
];
const objectRelationPointers = summarizedRelationPointers("from_object_id", "to_object_id");

/**
 * The model's batch of Notes is drawn from at most this many candidate Notes of the browser's own list (or tree) for the
 * same query, in its order, whether the model may receive them or not (`notesModelPage`): the bound on the Notes read,
 * judged by their lineage and judged for release, counting those the browser's view itself leaves out (a body match or
 * tree Note whose Source lineage the reader cannot read).
 */
export const NOTE_MODEL_SCAN = 800;
const NOTE_MODEL_SCAN_BATCH = 100;

const noteListFilters = (q: PersonReadInput["query"]) => ({
  status: optionalString(q.status),
  projectId: optionalString(q.project_id),
  collectionId: optionalString(q.collection_id),
  collectionIds: csvQuery(q.collection_ids),
  includeProjectNotes: q.include_project_notes === "true",
  q: optionalString(q.q),
});

type Releasable = (rows: readonly unknown[]) => Promise<readonly boolean[]>;

/**
 * The model reads only a first batch: a query asking for a later one (`cursor`, `after`, or an `offset` past the
 * first) is refused alike for the list and the tree, saying which filters narrow that view.
 */
function refuseLaterBatch(q: PersonReadInput["query"]) {
  const offset = optionalString(q.offset);
  if (!optionalString(q.cursor) && !optionalString(q.after) && (offset === undefined || Number(offset) === 0)) return;
  throw new HttpError(422, q.view === "tree"
    ? "Notes are given as one first batch with no next page (cursor, after and offset are refused): narrow the tree by collection_ids or note_id"
    : "Notes are given as one first batch with no next page (cursor, after and offset are refused): narrow the list by q, collection_id, collection_ids, project_id, status or include_project_notes");
}

/**
 * The Notes the Web personal Assistant's model receives (`PersonReadEntry.modelPage`): one first batch, never a page
 * to read on from. Of the first `NOTE_MODEL_SCAN` candidates of the browser's own list or tree for the same query, in
 * its order, read `NOTE_MODEL_SCAN_BATCH` at a time with no count of the matches (`noteListModelBatch`,
 * `noteTreeModelBatch`), each Note the view shows is judged by what the model may receive (the Note's own read gate,
 * as the person, and its Source lineage for this Run's Agent and destination), and the batch holds the first `limit`
 * of those it may. A Note it may not
 * receive neither takes a place in the batch nor is told of (`skipsUntold`): the batch carries no cursor, total, offset
 * or position, and nothing in it changes with how many Notes were passed over — only which Notes fall within the scan
 * does. A Note past it is reached by narrowing the query, never by a later batch (`refuseLaterBatch`).
 *
 * `skipped` counts the Notes the browser would show that the batch passed over, up to its last Note when it is full,
 * else to the scan's end: the person's card alone tells of them.
 */
async function notesModelPage(repository: PgKnowledgeRepository, identity: SpaceUserIdentity, q: PersonReadInput["query"], releasable: Releasable) {
  refuseLaterBatch(q);
  return q.view === "tree" ? noteTreeModelPage(repository, identity, q, releasable) : noteListModelPage(repository, identity, q, releasable);
}

/**
 * The first `limit` rows `releasable` admits, judged batch by batch until `next` says the scan ended (`null`); a batch
 * whose every candidate the view left out is empty, and the scan goes on. `skipped` counts the rows it passed over.
 */
async function firstReleasable<T>(limit: number, next: () => Promise<T[] | null>, releasable: Releasable) {
  const items: T[] = [];
  let skipped = 0;
  for (let batch = await next(); batch; batch = await next()) {
    if (!batch.length) continue;
    const verdicts = await releasable(batch);
    for (const [index, row] of batch.entries()) {
      if (!verdicts[index]) { skipped += 1; continue; }
      items.push(row);
      if (items.length === limit) return { items, skipped };
    }
  }
  return { items, skipped };
}

async function noteListModelPage(repository: PgKnowledgeRepository, identity: SpaceUserIdentity, q: PersonReadInput["query"], releasable: Releasable) {
  const { limit } = parsePage(q);
  const filters = noteListFilters(q);
  let at = 0, ended = false;
  const { items, skipped } = await firstReleasable<unknown>(limit, async () => {
    if (ended || at >= NOTE_MODEL_SCAN) return null;
    const size = Math.min(NOTE_MODEL_SCAN_BATCH, NOTE_MODEL_SCAN - at);
    const { items: batch, scanned } = await repository.noteListModelBatch(identity, { ...filters, limit: size, offset: at });
    at += scanned;
    // The list's end: fewer candidates than asked for.
    ended = scanned < size;
    return batch;
  }, releasable);
  return { page: { items, limit }, skipped };
}

async function noteTreeModelPage(repository: PgKnowledgeRepository, identity: SpaceUserIdentity, q: PersonReadInput["query"], releasable: Releasable) {
  const limit = treeLimit(q.limit);
  const collections = csvQuery(q.collection_ids), noteFilter = optionalString(q.note_id);
  // The tree in Note id order, from its start.
  // Every Note read counts, one the tree leaves out (its lineage unreadable) included: a tree dense with them ends the
  // scan at its budget, never reads on past it.
  let after: string | null = null, scanned = 0, ended = false;
  const { items, skipped } = await firstReleasable<{ id: string }>(limit, async () => {
    if (ended || scanned >= NOTE_MODEL_SCAN) return null;
    const size = Math.min(NOTE_MODEL_SCAN_BATCH, NOTE_MODEL_SCAN - scanned);
    const batch = await repository.noteTreeModelBatch(identity, collections, after, noteFilter, size);
    scanned += batch.scanned;
    // The tree's end: fewer Notes than asked for.
    ended = batch.scanned < size;
    after = batch.last;
    return batch.items;
  }, releasable);
  return { page: { items }, skipped };
}

/** Where the model's passage of a Note's text starts, how long it may be, and the Note version it continues. */
const NOTE_TEXT_KEYS = ["text_offset", "text_limit", "text_version"] as const;
const NOTE_TEXT_CHANGED = "This Note changed since the passage that gave this text_version: read it again from text_offset 0 without text_version";

/**
 * The model's passage selector of one Note (`notes.get` with `text_offset`, `text_limit` or `text_version`), or null for
 * the whole Note. Refused (422) when malformed: whole numbers, a limit of 1 to `READER_BODY_TEXT_MAX`, and — for a
 * passage after the first — the `text_version` (the Note's `version`) its previous passage gave.
 */
function notePassageQuery(query: PersonReadInput["query"]): { offset: number; limit: number; version: number | null } | null {
  if (!NOTE_TEXT_KEYS.some(key => query[key] !== undefined)) return null;
  const offset = passageNumber(query, "text_offset", 0, 0, Number.MAX_SAFE_INTEGER), limit = passageNumber(query, "text_limit", READER_BODY_TEXT_LIMIT, 1, READER_BODY_TEXT_MAX);
  const raw = query.text_version;
  const version = raw === undefined || raw === "" ? null : /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : NaN;
  if (Number.isNaN(version)) throw new HttpError(422, "text_version must be the text_version a previous passage gave, unchanged");
  if (offset > 0 && version === null) throw new HttpError(422, "text_version is required with a text_offset above 0: pass the text_version of the passage you read on from");
  return { offset, limit, version };
}

/**
 * The exact range and blocks a model `notes.get` passage of `note` releases for `offset`/`limit`: `readerPassage`'s
 * whole characters, ended earlier where the block spans run out of room. Pure, so a caller planning a read of the same
 * Note version can know beforehand where the gate will cut it.
 */
export function notePassageRange(note: Record<string, unknown>, offset: number, limit: number) {
  const text = noteText(note);
  const { start, end: limitEnd } = readerPassage(text, offset, limit);
  return { text, start, ...passageBlocks(note, text, start, limitEnd) };
}

/** A Note's text as the model reads it in passages: its plain text, or — none stored — its blocks' text. */
export function noteText(note: Record<string, unknown>): string {
  if (typeof note.plain_text === "string" && note.plain_text) return note.plain_text;
  return note.content_json ? pmBlocksText(note.content_json).join("\n\n") : "";
}

/** Only locate exact spans of the released text. Stored plain text can
 * differ from the document, so never guess an index from line numbers. */
function passageBlocks(note: Record<string,unknown>, text: string, start: number, end: number) {
  const spans = [];
  // Leave room beside a full 16k serialized passage for the Note and selector.
  let remaining = 5_000;
  let cursor = 0, topEnd = 0, childCursor = 0;
  for (const block of addressableNoteBlocks(note.content_json)) {
    if (!block.text) { if (block.top) topEnd = 0; continue; }
    const offset = text.indexOf(block.text, block.top ? cursor : childCursor);
    if (block.top) {
      childCursor = offset < 0 ? 0 : offset;
      topEnd = offset < 0 ? 0 : offset + block.text.length;
      if (offset >= 0) cursor = topEnd;
    }
    const blockEnd = offset + block.text.length;
    if (offset < 0 || (!block.top && blockEnd > topEnd)) continue;
    if (!block.top) childCursor = blockEnd;
    if (offset >= end) break;
    if (!block.id || blockEnd <= start) continue;
    const span = {block_id:block.id,text_offset:offset,text_end:blockEnd};
    const cost = JSON.stringify(span).length + 1;
    if (spans.length === 64 || cost > remaining) {
      // Continue at this block, so pagination never skips a usable id.
      // A malformed oversized id alone cannot stall the text cursor.
      if (offset > start) return {blocks:spans,end:offset};
      continue;
    }
    spans.push(span);
    remaining -= cost;
  }
  return {blocks:spans,end};
}

/** Beside a Note on the model read alone: the passage asked for continues a version other than the Note's own. */
const NOTE_TEXT_STALE = "model_note_text_stale";

/** The person's Notes, shared by their browser routes and the Web personal Assistant. */
export const knowledgePersonReads = {
  notes: personReadEntry({
    // The model's Notes are its own first batch (`notesModelPage`): only Notes it may receive, with no cursor or total.
    id: "notes.list", resource: "note", limitQuery: true, url: "/api/v1/knowledge/notes", deps,
    read: (repository, identity, { query: q }) => {
      // Titles and folders only (no excerpt or body), a page of `limit` (up to 1000, the default) by `after`.
      if (q.view === "tree") {
        return repository.listNoteTreeEntries(identity, csvQuery(q.collection_ids), optionalString(q.after), optionalString(q.note_id), treeLimit(q.limit));
      }
      const { limit, offset } = parsePage(q);
      return repository.listNotes(identity, { ...noteListFilters(q), limit, offset });
    },
    // The launch refuses a later batch before any Note is read, and reads only the model's batch (`modelSelector`).
    modelSelector: ({ query: q }) => refuseLaterBatch(q),
    modelPage: (repository, identity, { query: q }, releasable) => notesModelPage(repository, identity, q, releasable),
    skipsUntold: true, retiredModelCursor: true,
  }),
  /**
   * One Note (`GET /api/v1/knowledge/notes/:noteId`). The browser and the person's card read it whole, as before. The
   * model is given it through the Note's own formal gate as the person alone (`ownGated`, or `givenOrSummary` at summary
   * level for a reader who sees its summary alone; pinned to its level and grant generation), so a share revoked, made
   * private, narrowed or deleted — even re-granted since — withholds a new read and stops a continued context at the
   * queue, the bind and history. A Note too large to give whole is withheld (`too_large`) with `retry_with.query`
   * `text_offset=0`: the model then reads its text one passage at a time (`text_offset`, `text_limit` as Reader passages
   * count them, whole characters, 8,000 by default and 16,000 at most), each naming the Note's `version` as its
   * `text_version` and, while text remains, `next_text_offset`. A passage after the first must pass that `text_version`
   * and is refused (409) once the Note was edited since — told only after every gate released the Note.
   */
  note: personReadEntry({
    id: "notes.get", resource: "note", url: "/api/v1/knowledge/notes/:noteId", deps, recordsReads: true,
    read: async (repository, identity, { params, query, model, redisplay }) => {
      const passage = model ? notePassageQuery(query) : null;
      const editor = query.editor === "true" ? "personal" : query.editor === "project" ? "project" : undefined;
      const note = await repository.getNote(identity, noteId(params), {
        logRead: !redisplay, editor: model || redisplay ? undefined : editor,
        textAsFallback: query.plain_text === "fallback", withoutBody: query.body === "omit",
      });
      if (!note) throw new HttpError(404, "Note not found");
      if (model && !passage && query.include_metadata === "true" && note.can_read_content === true) {
        note.metadata = await repository.getAgentNoteMetadata(identity, noteId(params));
      }
      return passage?.version != null && passage.version !== note.version ? { ...note, [NOTE_TEXT_STALE]: true } : note;
    },
    pointers: row => [givenOrSummary(optionalObject(row)?.can_read_content === false, pointerAt("space_object", row))],
    passageRetry: { query: { text_offset: "0" }, keys: NOTE_TEXT_KEYS },
    modelRefusal: row => optionalObject(row)?.[NOTE_TEXT_STALE] === true ? { status: 409, detail: NOTE_TEXT_CHANGED } : null,
    modelRow: (row, input) => {
      const note = optionalObject(row) ?? {};
      const passage = notePassageQuery(input.query);
      if (!passage) return note;
      const { text, start, end, blocks } = notePassageRange(note, passage.offset, passage.limit);
      return {
        id: note.id, space_id: note.space_id, title: note.title, status: note.status,
        blocks,
        text: text.slice(start, end), text_offset: start, text_end: end, text_length: text.length, text_version: String(note.version),
        ...(end < text.length && { next_text_offset: end }),
        ...((start > 0 || end < text.length) && { [MODEL_NARROWED]: true }),
      };
    },
    modelNarrowed: row => !!(row && typeof row === "object" && (row as Record<symbol, unknown>)[MODEL_NARROWED]),
  }),
  blockReference: personReadEntry({
    id: "notes.block_reference", resource: "space_object", url: "/api/v1/knowledge/notes/:noteId/block-reference",
    deps: (db: Queryable) => db, recordsReads: true,
    // A block of the Note's body, given through the Note's own formal gate in full (`ownGated`, as `notes.get`).
    pointers: (_row, { params }) => [ownGated(pointerAt("space_object", params, "noteId"))],
    read: async (db, identity, input) => (await readNoteBlock(db, identity, input)).body,
  }),
  relationGraph: personReadEntry({
    id: "notes.relation_graph", resource: "space_object", url: "/api/v1/knowledge/notes/:noteId/relation-graph",
    cacheControl: "private, no-store",
    deps: (db: Queryable, config?: ServerConfig) => ({ db, origin: config?.frontendUrl }),
    pointers: row => {
      const nodes = optionalObject(row)?.nodes;
      return Array.isArray(nodes) ? nodes.map(noteGraphPointer) : null;
    },
    read: ({ db, origin }, identity, { params }) => withReadSnapshot(db, tx =>
      new PgKnowledgeRepository(tx).noteRelationGraph(identity, noteId(params), origin)),
  }),
  links: personReadEntry({
    id: "notes.links", resource: "object_relation", url: "/api/v1/knowledge/notes/:noteId/links", deps, pointers: linkPointers,
    read: (repository, identity, { params }) => repository.noteLinks(identity, noteId(params)),
  }),
  backlinks: personReadEntry({
    id: "notes.backlinks", resource: "object_relation", url: "/api/v1/knowledge/notes/:noteId/backlinks", deps, pointers: linkPointers,
    read: (repository, identity, { params }) => repository.noteLinks(identity, noteId(params), true),
  }),
  // Every revision is a whole body of the Note, newest first (up to `limit`, 20 by default, at most 50); it names the
  // Run that wrote it (`created_by_run_id`) only when the reader may read that Run's body.
  revisions: personReadEntry({
    id: "notes.revisions", resource: "space_object", limitQuery: true, url: "/api/v1/knowledge/notes/:noteId/revisions", deps, recordsReads: true,
    // Whole bodies of the Note: through its own formal gate in full (`ownGated`, as `notes.get`).
    pointers: (row, { params }) => [ownGated(pointerAt("space_object", { id: noteId(params) })), ...optionalPointer("run", row, "created_by_run_id")],
    read: (repository, identity, { params, query: q, redisplay }) => {
      if (q.version !== undefined && (!/^[1-9]\d{0,9}$/.test(q.version) || Number(q.version) > 2147483647)) {
        throw new HttpError(422, "Invalid note version");
      }
      return repository.listNoteRevisions(identity, noteId(params), revisionLimit(q.limit), {
        logRead: !redisplay, ...(q.version && { version: Number(q.version) }),
      });
    },
  }),
  // Blocks of other Notes linking to this one: each carries its own Note's excerpt, and names the Note it links to.
  blockBacklinks: personReadEntry({
    id: "notes.block_backlinks", resource: "space_object", url: "/api/v1/knowledge/notes/:noteId/block-backlinks",
    deps: (db: Queryable, config?: ServerConfig) => ({ repository: new PgKnowledgeRepository(db), origin: config?.frontendUrl }),
    pointers: (row, { params }) => [pointerAt("space_object", row, "note_id"), namedOnly(pointerAt("space_object", { id: noteId(params) }))],
    read: ({ repository, origin }, identity, { params }) => repository.readNoteBlockBacklinks(identity, noteId(params), origin),
  }),
  citationBacklinks: personReadEntry({
    id: "knowledge.block_backlinks", resource: "space_object", url: "/api/v1/knowledge/block-backlinks/:kind/:id",
    cacheControl: "private, no-store",
    deps: (db: Queryable, config?: ServerConfig) => ({ db, origin: config?.frontendUrl }),
    pointers: (row, { params }) => [
      pointerAt("space_object", row, "note_id"),
      namedOnly(pointerAt(citationTarget(params.kind)[0], params)),
    ],
    read: ({ db, origin }, identity, { params }) => {
      if (!params.id) throw new HttpError(404, "Not found");
      const [, method] = citationTarget(params.kind);
      const id = params.id;
      return withReadSnapshot(db, tx => new PgKnowledgeRepository(tx)[method](identity, id, origin));
    },
  }),
  // The Knowledge items promoted from the Note: each item, its preview withheld unless its own lineage is readable.
  promoted: personReadEntry({
    id: "notes.promoted", resource: "space_object", url: "/api/v1/knowledge/notes/:noteId/promoted", deps,
    // Each item, and the Note it names as its origin (the list says which items came from it, not its body).
    pointers: (row, { params }) => [pointerAt("space_object", row), namedOnly(pointerAt("space_object", { id: noteId(params) }))],
    read: (repository, identity, { params }) => repository.knowledgeItemsPromotedFromNote(identity, noteId(params)),
  }),
  // The Projects the Note is shared into that the reader may read: the share names the Note, not its body.
  shares: personReadEntry({
    id: "notes.shares", resource: "project", url: "/api/v1/knowledge/notes/:noteId/shares", deps,
    pointers: (row, { params }) => [namedOnly(pointerAt("space_object", { id: noteId(params) })), pointerAt("project", row, "project_id")],
    read: (repository, identity, { params }) => repository.listNoteProjectShares(identity, noteId(params)),
  }),
  collections: personReadEntry({
    id: "notes.collections", resource: "note_collection", url: "/api/v1/notes/collections", deps,
    read: (repository, identity) => repository.listNoteCollections(identity),
  }),
  items: personReadEntry({
    id: "knowledge.items.list", resource: "space_object", limitQuery: true, sourceGatedPage: true, url: "/api/v1/knowledge/items", deps,
    read: (repository, identity, { query: q }) => {
      const { limit, offset } = parsePage(q);
      return repository.listItems(identity, {
        knowledgeKind: optionalString(q.knowledge_kind),
        status: q.status === "all" ? null : optionalString(q.status) ?? "active",
        visibility: optionalString(q.visibility),
        projectId: optionalString(q.project_id),
        projectFolderId: optionalString(q.project_folder_id),
        q: optionalString(q.q),
        limit,
        offset,
      });
    },
  }),
  item: personReadEntry({
    id: "knowledge.items.get", resource: "space_object", url: "/api/v1/knowledge/items/:itemId", deps, pointers: itemPointers,
    read: async (repository, identity, { params }) => {
      const item = await repository.getItem(identity, itemId(params));
      if (!item) throw new HttpError(404, "Knowledge item not found");
      return item;
    },
  }),
  itemRelations: personReadEntry({
    id: "knowledge.items.relations", resource: "object_relation", url: "/api/v1/knowledge/items/:itemId/relations", deps,
    pointers: summarizedRelationPointers("from_item_id", "to_item_id"),
    read: (repository, identity, { params }) => repository.itemRelations(identity, itemId(params)),
  }),
  itemBacklinks: personReadEntry({
    id: "knowledge.items.backlinks", resource: "object_relation", url: "/api/v1/knowledge/items/:itemId/backlinks", deps,
    pointers: relationPointers("source_id", "target_id"),
    read: (repository, identity, { params }) => repository.entityLinks(identity, { target_type: "knowledge_item", target_id: backlinkTarget(params) }),
  }),
  claims: personReadEntry({
    id: "knowledge.claims.list", resource: "space_object", limitQuery: true, sourceGatedPage: true, url: "/api/v1/knowledge/claims", deps,
    read: (repository, identity, { query: q }) => {
      const { limit, offset } = parsePage(q);
      return repository.listClaims(identity, {
        claimKind: optionalString(q.claim_kind),
        status: optionalString(q.status) ?? "active",
        subjectObjectId: optionalString(q.subject_object_id),
        q: optionalString(q.q),
        limit,
        offset,
      });
    },
  }),
  claim: personReadEntry({
    id: "knowledge.claims.get", resource: "space_object", url: "/api/v1/knowledge/claims/:claimId", deps,
    pointers: row => {
      const sources = optionalObject(row)?.sources;
      return [pointerAt("space_object", row), ...(Array.isArray(sources) ? sources.flatMap(source => claimSourcePointers(source)) : [null])];
    },
    read: async (repository, identity, { params }) => {
      const claim = await repository.getClaim(identity, claimId(params));
      if (!claim) throw new HttpError(404, "Claim not found");
      return claim;
    },
  }),
  claimSources: personReadEntry({
    id: "knowledge.claims.sources", resource: "space_object", url: "/api/v1/knowledge/claims/:claimId/sources", deps,
    pointers: row => claimSourcePointers(row),
    read: (repository, identity, { params }) => repository.claimSources(identity, claimId(params)),
  }),
  // Source records (`sources`): each row is the Source object, whose own lineage is the connections its metadata names.
  sources: personReadEntry({
    id: "knowledge.sources.list", resource: "space_object", limitQuery: true, sourceGatedPage: true, url: "/api/v1/knowledge/sources", deps,
    read: (repository, identity, { query: q }) => {
      const { limit, offset } = parsePage(q);
      return repository.listSources(identity, {
        sourceType: optionalString(q.source_type), status: optionalString(q.status), q: optionalString(q.q), limit, offset,
      });
    },
  }),
  source: personReadEntry({
    // Recorded only when its body was released: one withheld for its lineage records nothing, so the card's first
    // display after the reader may read it records it then (`firstDisplay`).
    id: "knowledge.sources.get", resource: "space_object", url: "/api/v1/knowledge/sources/:sourceId", deps,
    recordsReads: body => optionalObject(body)?.lineage_withheld === false,
    read: async (repository, identity, { params, redisplay }) => {
      const source = await repository.getSource(identity, params.sourceId ?? "", { logRead: !redisplay });
      if (!source) throw new HttpError(404, "Source not found");
      return source;
    },
  }),
  // The Knowledge items citing a Source: the same link rows an item's own Source list returns, from the Source's side.
  sourceItems: personReadEntry({
    id: "knowledge.sources.items", resource: "space_object", url: "/api/v1/knowledge/sources/:sourceId/items", deps,
    pointers: itemSourcePointers, recordsReads: itemSourcesRecorded,
    read: (repository, identity, { params, redisplay }) => repository.listSourceItems(identity, params.sourceId ?? "", { logRead: !redisplay }),
  }),
  itemSources: personReadEntry({
    id: "knowledge.items.sources", resource: "space_object", url: "/api/v1/knowledge/items/:itemId/sources", deps,
    pointers: itemSourcePointers, recordsReads: itemSourcesRecorded,
    read: (repository, identity, { params, redisplay }) => repository.listItemSources(identity, itemId(params), { logRead: !redisplay }),
  }),
  entityLinks: personReadEntry({
    id: "knowledge.entity_links", resource: "object_relation", url: "/api/v1/knowledge/entity-links", deps,
    pointers: relationPointers("source_id", "target_id"),
    read: (repository, identity, { query }) => repository.entityLinks(identity, query),
  }),
  objectRelations: personReadEntry({
    id: "knowledge.object_relations", resource: "object_relation", url: "/api/v1/knowledge/object-relations", deps,
    pointers: objectRelationPointers,
    read: (repository, identity, { query }) => repository.objectRelations(identity, query),
  }),
  // The Space's object-kind registry (`space_object_profiles`): schema definitions every member reads, carrying no Source
  // content. A row names the proposals that created or last changed it only by id, so it points at itself alone.
  objectProfiles: personReadEntry({
    id: "knowledge.object_profiles.list", resource: "space_object_profile", limitQuery: true, url: "/api/v1/knowledge/object-schema/profiles", deps,
    read: (repository, identity, { query: q }) => {
      const { limit, offset } = parsePage(q);
      const body = SpaceObjectProfileListRequestSchema.safeParse({
        ...(optionalString(q.base_object_type) ? { base_object_type: optionalString(q.base_object_type) } : {}),
        ...(optionalString(q.status) ? { status: optionalString(q.status) } : {}),
        limit,
        offset,
      });
      if (!body.success) throw new HttpError(422, validationMessage(body.error.issues));
      return repository.listObjectProfiles(identity, {
        baseObjectType: body.data.base_object_type ?? null, status: body.data.status ?? null, limit: body.data.limit, offset: body.data.offset,
      });
    },
  }),
  objectProfile: personReadEntry({
    id: "knowledge.object_profiles.get", resource: "space_object_profile", url: "/api/v1/knowledge/object-schema/profiles/:profileId", deps,
    read: async (repository, identity, { params }) => {
      const profile = await repository.getObjectProfile(identity, params.profileId ?? "");
      if (!profile) throw new HttpError(404, "Object kind not found");
      return profile;
    },
  }),
  // The reverse of a jot: what Notes cite this object (`notes.backlinks` is Note-keyed on both sides).
  objectNoteLinks: personReadEntry({
    id: "knowledge.objects.note_links", resource: "object_relation", url: "/api/v1/knowledge/objects/:objectId/note-links", deps,
    pointers: linkPointers,
    read: (repository, identity, { params }) => repository.notesLinkingToObject(identity, params.objectId ?? ""),
  }),
  claimRelations: personReadEntry({
    id: "knowledge.claims.relations", resource: "object_relation", url: "/api/v1/knowledge/claims/:claimId/relations", deps,
    pointers: summarizedRelationPointers("from_claim_id", "to_claim_id"),
    read: (repository, identity, { params }) => repository.claimRelations(identity, claimId(params)),
  }),
};
