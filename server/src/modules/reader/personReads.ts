import type { ReaderPosition } from "@rainver/protocol";
import { createHmac, hkdfSync } from "node:crypto";
import { loadConfig, type ServerConfig } from "../../config.js";
import { loadOrCreateModelProviderApiKeyMasterKey } from "../providers/secretRefCrypto.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { provenAnnotationBodyVersions, type AnnotationProofRow } from "../retrieval/objectSourceConnections.js";
import { ownGated, ownGatedSummary, personReadEntry, pointerAt, pointersOf, type DeliveredSourceGate, type PersonReadInput, type ReadPointer } from "../systemActions/personReadEntry.js";
import { rowTextWindow } from "../systemActions/rowTextPassage.js";
import { ReaderDocumentNotes } from "./documentNotes.js";
import { READER_BODY_TEXT_LIMIT, READER_BODY_TEXT_MAX, readerPassage } from "./passage.js";
import { ReaderPositionStore } from "./positions.js";
import { inlineReaderDocument, PgAnnotationRepository, PgCommentRepository, PgReaderRepository, prepareReaderFiles, ReaderFilePreparation } from "./repository.js";
import { ReaderSourceVersions } from "./sourceVersions.js";

/**
 * Each Reader document type by the object whose own read gate the release pins a position on: a Source item (its own
 * read, `sourceGates`), a research Note (`space_object`). A research report has no gate of its own there (its Reader
 * gate is its research call's), and a Source snapshot's Reader gate also reads the body Artifact and the Sources that
 * body copies, which no gate of the release pins as the Reader judges them: a position on either is never attributed
 * and never reaches the model.
 */
const DOCUMENT_OBJECTS: Readonly<Record<string, string>> = { source_item: "source_item", research_notebook: "space_object" };

/**
 * The selectors whose reading position, document Note or annotations never reach the model from any Space
 * (`readerPositionWithheld`): a Source snapshot's (its Reader gate also reads the body Artifact and the Sources it copies,
 * which no gate of the release pins as the Reader judges them) and a research report's (no gate of its own to pin
 * anything of it on). Their delivered receipts of earlier versions are never continued (`PROJECTED_READS`).
 */
export const WITHHELD_READER_DOCUMENTS = [
  { param: "documentType", value: "source_snapshot" },
  { param: "documentType", value: "research_report" },
] as const;

/**
 * Whether a Reader document read names a Source snapshot or a research report: from any Space its result — a document's
 * text, a position, none, annotations, an empty list or a refusal alike — is withheld whole before any gate (`entryDelivery`,
 * `snapshot_position`),
 * as the Reader's own document gate matches the type exactly, so the model learns neither whether the document exists
 * nor whether the person marked it. The browser route and the person's card keep it.
 */
export const readerPositionWithheld = (input: { params?: Readonly<Record<string, string>> }) =>
  WITHHELD_READER_DOCUMENTS.some(({ param, value }) => input.params?.[param] === value);

/**
 * Beside the body on the model path alone (`modelBody`): the document the path names, exactly as the read verified it
 * (the route passes the id untrimmed, so a body exists only for that id). `pointers` and `sourceGates` read it,
 * `modelRow` drops it; the browser never receives it.
 */
const DOCUMENT = "model_reader_document";
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const documentOf = (row: unknown): ReadPointer | null => {
  const document = record(record(row)?.[DOCUMENT]);
  const type = typeof document?.type === "string" && Object.hasOwn(DOCUMENT_OBJECTS, document.type) ? DOCUMENT_OBJECTS[document.type]! : null;
  return type && typeof document?.id === "string" && document.id ? { resource_type: type, id: document.id } : null;
};

/**
 * The person's own reading position in one Reader document (`GET /api/v1/reader/documents/:documentType/:documentId/position`):
 * the document's own Reader gate first, then their row alone (`ReaderPositionStore.get`), never anyone else's, and no
 * open, read status or reading origin recorded. The browser keeps its whole body.
 *
 * Where a person is in a document is their own activity: its model receives it only from their Personal Space
 * (`personalSpaceOnly`). From a Team Space nothing of it is released — a position, none, or a refusal alike — so the
 * Team's egress ledger and its members' notice never learn which document the person asked about; their card still
 * shows it. In the Personal Space the model receives how far the person is and when it was reported — never the place's
 * quote or the text before it (up to 280 characters of the document, possibly of a version it no longer has), its
 * structural offsets or the version hashes. It is attributed to the document through that document's own gate at
 * summary level (`ownGatedSummary`: never counted as read, its Source lineage judged, a revocation or deletion stops a
 * continued context). A Source snapshot's position never reaches it (`readerPositionWithheld`), nor a research report's.
 */
export const readerPositionPersonRead = personReadEntry({
  id: "reader.documents.position", resource: "reader_position", url: "/api/v1/reader/documents/:documentType/:documentId/position",
  personalSpaceOnly: true,
  deps: (db: Queryable) => new ReaderPositionStore(db),
  read: async (store, identity, { params }) =>
    ({ position: await store.get(identity, params.documentType ?? "", params.documentId ?? ""), accepted: true }),
  modelBody: async (_db, _identity, body, { params }) => ({ ...record(body), [DOCUMENT]: { type: params.documentType ?? null, id: params.documentId ?? null } }),
  pointers: row => [ownGatedSummary(documentOf(row))],
  sourceGates: (row): DeliveredSourceGate[] => {
    const document = documentOf(row);
    return document?.resource_type === "source_item" ? [{ resource_type: "source_item", id: document.id, gate: "item", level: "summary" }] : [];
  },
  modelRow: row => {
    const position = record(record(row)?.position) as ReaderPosition | null;
    return {
      position: position && {
        current: { progress: position.current.progress },
        furthest: position.furthest && { progress: position.furthest.progress },
        current_client_at: position.current_client_at, updated_at: position.updated_at,
      },
    };
  },
});

/** The person's own reads of one Reader document that the selector judges alike (`selectorWithheld`). */
export const READER_DOCUMENT_READS: ReadonlySet<string> = new Set([
  "reader.documents.position", "reader.documents.note", "reader.documents.annotations", "reader.documents.get",
]);

/**
 * Beside a document on the model and card reads alone: the version the Reader shows is a file-backed body not read — on
 * the card always, on the model's read when its sealed preparation could not read it or its pointer moved since.
 */
const BODY_IN_FILE = "model_reader_body_in_file";
/** Beside a document on the model read alone (`modelRow` gives it as `text_version`): the version of the text shown. */
const TEXT_VERSION_FIELD = "model_reader_text_version";
/** Beside a document on the model read alone: the passage asked for continues a `text_version` other than this text's. */
const TEXT_STALE = "model_reader_text_stale";
const TEXT_CHANGED = "This document's text changed since the passage that gave this text_version: read it again from text_offset 0 without text_version";
/**
 * Where the model's passage of a document starts (UTF-16 code units of its plain text), how long it may be, and the
 * version of the text a passage after the first continues (`text_version`, as its previous passage gave it).
 */
const TEXT_OFFSET = "text_offset", TEXT_LIMIT = "text_limit", TEXT_VERSION = "text_version";
/** A text version: hex, so the selector evidence keeps it unchanged. */
const VERSION_PATTERN = /^[0-9a-f]{32}$/;

/**
 * The model's passage selector, refused (422) when malformed: whole numbers, a limit of 1 to `READER_BODY_TEXT_MAX`, and
 * — for a passage after the first (`text_offset` above 0) — the `text_version` its previous passage gave.
 */
function passageQuery(query: PersonReadInput["query"]): { offset: number; limit: number; version: string | null } {
  const value = (name: string, fallback: number, min: number, max: number) => {
    const raw = query[name];
    if (raw === undefined || raw === "") return fallback;
    const parsed = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new HttpError(422, `${name} must be a whole number from ${min} to ${max}`);
    return parsed;
  };
  const offset = value(TEXT_OFFSET, 0, 0, Number.MAX_SAFE_INTEGER), limit = value(TEXT_LIMIT, READER_BODY_TEXT_LIMIT, 1, READER_BODY_TEXT_MAX);
  const version = query[TEXT_VERSION] === undefined || query[TEXT_VERSION] === "" ? null : query[TEXT_VERSION]!;
  if (version !== null && !VERSION_PATTERN.test(version)) throw new HttpError(422, `${TEXT_VERSION} must be the text_version a previous passage gave, unchanged`);
  if (offset > 0 && version === null) {
    throw new HttpError(422, `${TEXT_VERSION} is required with a ${TEXT_OFFSET} above 0: pass the text_version of the passage you read on from`);
  }
  return { offset, limit, version };
}

/**
 * The version of the text a Source item's Reader shows, as the model may name it back (`text_version`): keyed with the
 * instance's master key (HKDF, as personal account selectors are) over the item, the body version shown and that
 * version's revision — its Artifact's `access_revision` (advanced by every change of its content), a snapshot's, or the
 * excerpt's `excerpt_revision` — so it changes whenever the text may, and says nothing of the ids or hashes it covers.
 */
async function textVersion(
  db: Queryable, config: ServerConfig | undefined, spaceId: string, document: Record<string, unknown>, fileDigest?: string,
): Promise<string> {
  if (!config) throw new HttpError(503, "The document's text version cannot be read now.");
  let version: unknown[];
  if (document.document_type === "research_notebook") {
    // A research Note section: the Note's own edit counter (`notes.version`, advanced by every write of its body).
    const { rows: [note] } = await db.query<{ version: number }>("SELECT version FROM notes WHERE space_id=$1 AND object_id=$2", [spaceId, document.document_id]);
    version = ["research_notebook", document.document_id, note?.version ?? null];
  } else {
    const artifact = typeof document.artifact_id === "string" ? document.artifact_id : null;
    const snapshot = typeof document.source_snapshot_id === "string" ? document.source_snapshot_id : null;
    const { rows: [revisions] } = await db.query<{ excerpt: number | null; artifact: number | null; snapshot: number | null }>(
      `SELECT (SELECT excerpt_revision FROM source_items WHERE space_id=$1 AND id=$2) AS excerpt,
              (SELECT access_revision FROM artifacts WHERE space_id=$1 AND id=$3) AS artifact,
              (SELECT access_revision FROM source_snapshots WHERE space_id=$1 AND id=$4) AS snapshot`,
      [spaceId, document.document_id, artifact, snapshot]);
    version = [document.document_id, artifact, revisions?.artifact ?? null, snapshot, revisions?.snapshot ?? null,
      artifact || snapshot ? null : revisions?.excerpt ?? null,
      // A body read from its file: the file's text too, which a row revision alone does not name.
      ...fileDigest ? [fileDigest] : []];
  }
  const masterKey = await loadOrCreateModelProviderApiKeyMasterKey(config.rainverHome);
  const key = Buffer.from(hkdfSync("sha256", masterKey, Buffer.alloc(0), "reader-text-version-v1", 32));
  return createHmac("sha256", key).update(JSON.stringify(version), "utf8").digest("hex").slice(0, 32);
}

/**
 * What a Source item's Reader body rests on for the model: the item, and the body version shown — its Artifact and the
 * snapshot it fell back to — each through its own gate in full (`ownGated`). The model read's row and its preparation's
 * check before a version's file is opened (`prepareModelRead`) judge the same pointers.
 */
function bodyPointers(item: string, artifactId: string | null, snapshotId: string | null = null): ReadPointer[] {
  return [
    { resource_type: "source_item", id: item },
    ...artifactId ? [ownGated(pointerAt("artifact", { id: artifactId }))!] : [],
    ...snapshotId ? [ownGated(pointerAt("source_snapshot", { id: snapshotId }))!] : [],
  ];
}
/**
 * The item through the Reader's own document gate, read as the person alone in full (`reader`: no oversight, a
 * consent-listed reader admitted whether subscribed or not, as the Reader admits them), every internal origin its text
 * was copied from with it. The model read, its file preparation and a continued context all judge it so.
 */
const itemGates = (item: string): DeliveredSourceGate[] => [{ resource_type: "source_item", id: item, gate: "reader", level: "full" }];

/** The document types whose text the model may be given: a Source item's shown body, a research Note section. */
const MODEL_DOCUMENTS: ReadonlySet<unknown> = new Set(["source_item", "research_notebook"]);

/**
 * One Reader document as the Reader resolves it (`GET /api/v1/reader/documents/:documentType/:documentId`): the
 * document's own Reader gate (its full content decision, Source read consent), then the version the Reader shows — a
 * Source item's extracted body, else its latest readable extracted snapshot, else its excerpt. The browser route keeps
 * its whole body and its effect: reading marks a Source item opened (read status and, by `origin`, interest evidence).
 *
 * The personal Assistant's model read and the person's card (`PersonReadInput.model`, `redisplay`) read the same
 * document without marking it opened and never read a file inside the read's transaction (`inlineReaderDocument`): the
 * card from inline bodies alone; the model also from a body kept in a file, read on the pool and sealed before the read's
 * transaction opens (`prepareModelRead`, `prepareReaderFiles` — the Reader writers' preparation). The card is re-read through that gate so it sees a revocation, and is given the document's type,
 * id and title alone — the only thing it shows — never its text. The model receives a document from any Space the person
 * is an active member of whose own model egress setting is on — the Personal Space, a Team or a Household alike (ADR 0013,
 * 2026-12-06 amendment: the person's own Reader gate and that Space's existing switch, judged live at each read, with no
 * disclosure); a non-Personal Space's document is recorded in its egress ledger, announced to its members under its live
 * notification setting and pinned with its reader authority, as any read of that Space is — and only a Source item's or
 * a research Note section's: a Source snapshot or research report selector is withheld before anything is read (`readerPositionWithheld`),
 * a Source item whose shown body file the preparation could not read, or whose body pointer moved after it (the read
 * could only give another version), is withheld (`modelRowWithheld`, `unverifiable_source`); a file body's
 * `text_version` names the file's text as well, so a file rewritten in place refuses reading on. A research Note section is the Note's own text (the Reader's Note gate,
 * its Project and its Source lineage, as Knowledge's Note detail reads it), pinned on the Note through its own gate in
 * full as the person alone (`ownGated` `space_object`, its Source lineage judged by the release), its version the Note's
 * edit counter (`notes.version`). It is given the document's type, id and title and one passage of its
 * plain text in whole characters (`readerPassage`: `text_offset`, `text_limit` in UTF-16 code units, 8,000 by default and
 * 16,000 at most, cut shorter where its escaped form would outgrow the result budget, at least one character), with
 * where the passage starts and ends, the text's length, the text's version (`text_version`) and, while text remains,
 * where the next passage starts. A passage after the first names the version it continues: one whose text changed since
 * is refused (409) rather than given another text's passage, so the model never joins passages of two texts — told
 * only after the document's own Reader gate, its body version's own gates and the whole Source release let the document
 * through (`modelRefusal`), so a stale or made-up `text_version` of a document the model may not read is withheld as
 * any read of it is, and the refusal neither delivers, records nor announces anything. It is
 * never given the text's structured content, hashes, version ids, Source URI or reading state. It rests on the Source item
 * read through the Reader's own document gate as the person alone in full (`sourceGates` `reader`: no oversight — no
 * Space admin admission through the Source's consent either — a reader the Source's consent names admitted whether
 * subscribed or not, as the Reader admits them, every internal origin its text was copied from read in full as the
 * person alone, pinned to their generation on the item by that admission and each origin, and to the excerpt's
 * revision, which its writers overwrite in place) and on the body version shown, each through its own gate in full
 * (`ownGated` artifact and snapshot, judged without oversight, pinned to their revision), so the item's or the version's
 * access revoked, narrowed or re-granted alone, the text it gave changed (even if later restored), or a Source whose
 * policy no longer releases it to this model, withholds the document and stops a continued context.
 */
export const readerDocumentPersonRead = personReadEntry({
  id: "reader.documents.get", resource: "reader_document", url: "/api/v1/reader/documents/:documentType/:documentId",
  deps: (db: Queryable, config?: ServerConfig) => ({ db, config }),
  // The model's read of a Source item whose shown body may be kept in a file: that file read on the pool and sealed
  // before the read's transaction (`prepareReaderFiles`, the Reader writers' preparation), as the browser's Reader would
  // read it, in the Space the selector reads (`identity.spaceId`; its egress and the person's membership judged first by
  // the launch); nothing is marked opened. A malformed passage selector, another document type or a document it cannot
  // resolve prepares nothing (reading no file): the read refuses or withholds it inside its snapshot as before. Bounded:
  // one document, each file read at most once (`ReaderFilePreparation`) and at most `READER_BODY_FILE_MAX_BYTES`.
  prepareModelRead: async (db, config, identity, { params, query }, gates) => {
    const item = params.documentType === "source_item" ? params.documentId : undefined;
    if (!item) return undefined;
    try { passageQuery(query); } catch (error) { if (error instanceof HttpError) return undefined; throw error; }
    // Only for a model the item may reach: an item closed to it reads no file, and its row is withheld for that.
    if (!(await gates.released(bodyPointers(item, null), itemGates(item)))) return undefined;
    // Each version's file only once that very version — its Artifact and snapshot through their own gates as the person
    // alone, with their whole Source lineage — is released to this model as the read's row would carry it
    // (`bodyPointers`): a version closed to it reads no file and stops the preparation, and the read's row names that
    // version so the release withholds it for its Source whether its file exists, is missing or the body is inline.
    // Kept sealed even when the item resolves to no document (a version it refused and nothing inline to fall back on):
    // the read settled on it names that refused version as the Reader resolves it, never an earlier version it gave.
    return prepareReaderFiles(db, config, identity, "source_item", item, {
      stopAtUnreadable: true,
      admit: candidate => gates.released(bodyPointers(item, candidate.artifactId, candidate.snapshotId), itemGates(item)),
    }, { unresolved: "keep" }).catch((error: unknown) => {
      if (error instanceof HttpError) return undefined;
      throw error;
    });
  },
  read: async ({ db, config }, identity, { params, query, model, redisplay, prepared }) => {
    const type = params.documentType ?? "", id = params.documentId ?? "";
    const passage = model ? passageQuery(query) : null;
    if (!model && !redisplay) {
      // `origin=serendipity` says the reader came from the digest's serendipity section, so this open is not interest
      // evidence (B54).
      const origin = query.origin === "project" ? "project" as const : query.origin === "serendipity" ? "serendipity" as const : "library" as const;
      const document = await new PgReaderRepository(db, config ?? loadConfig({})).getDocument(identity, type, id, { origin });
      if (!document) throw new HttpError(404, "Document not found or not accessible");
      return document;
    }
    // The model reads a file-backed body only as its preparation sealed it; the card never reads one.
    const files = model && prepared instanceof ReaderFilePreparation ? prepared : undefined;
    const { document, inFile, candidate, fileDigest, title } = await inlineReaderDocument(db, identity, type, id, files);
    // The card shows the title alone: it is given nothing more — a Source item whose shown body is kept in a file and
    // that has no excerpt to fall back on included (`title`: the item's own, after the same Reader gates).
    if (!model && (document || inFile)) return { document_type: type, document_id: id, ...(document ? { title: document.title } : title !== undefined && { title }) };
    // The version whose file was not given, as this read resolved it: the release judges it as it would a body it gave.
    if (inFile) return {
      document_type: type, document_id: id, ...(document && { title: document.title }), [BODY_IN_FILE]: true,
      ...(candidate && { artifact_id: candidate.artifactId, source_snapshot_id: candidate.snapshotId }),
    };
    if (!document) throw new HttpError(404, "Document not found or not accessible");
    if (!MODEL_DOCUMENTS.has(document.document_type)) return document;
    const version = await textVersion(db, config, identity.spaceId, document as unknown as Record<string, unknown>, fileDigest);
    // A passage continuing another text's version is refused (`modelRefusal`) only once every gate released this
    // document: until then nothing tells whether it exists, changed, or which version it has.
    return { ...document, [TEXT_VERSION_FIELD]: version, ...(passage?.version && passage.version !== version && { [TEXT_STALE]: true }) };
  },
  modelRefusal: row => record(row)?.[TEXT_STALE] === true ? { status: 409, detail: TEXT_CHANGED } : null,
  modelRowWithheld: row => {
    const document = record(row);
    return !document || !MODEL_DOCUMENTS.has(document.document_type) ? "unverifiable_source" : null;
  },
  // A body kept in a file the preparation did not read: withheld only once the item's gates and Source release let it
  // through, so a Source closed to this model withholds it for that reason whether or not the file exists or reads.
  modelRowUnverified: row => record(row)?.[BODY_IN_FILE] === true,
  pointers: row => {
    const document = record(row);
    const item = typeof document?.document_id === "string" && document.document_id ? document.document_id : null;
    // A research Note section: the Note through its own gate in full (its Source lineage judged by the release).
    if (document?.document_type === "research_notebook") return item ? [ownGated(pointerAt("space_object", { id: item }))] : null;
    const text = (key: string) => typeof document?.[key] === "string" && document[key] ? document[key] as string : null;
    // A body in a file the read did not give: the item and the version this read's own snapshot resolved — also when
    // its pointer moved since the preparation (`ReaderPreparationStale`) — judged as a body it gave would be
    // (`modelRowUnverified` then withholds it).
    if (item && document?.[BODY_IN_FILE] === true) return bodyPointers(item, text("artifact_id"), text("source_snapshot_id"));
    // A version the document names must be well-formed, or the row cannot be attributed.
    if (!item || (document!.artifact_id !== null && !text("artifact_id")) || (document!.source_snapshot_id !== null && !text("source_snapshot_id"))) return null;
    return bodyPointers(item, text("artifact_id"), text("source_snapshot_id"));
  },
  sourceGates: (row): DeliveredSourceGate[] => {
    const document = record(row), item = document?.document_id;
    return document?.document_type === "source_item" && typeof item === "string" && item ? itemGates(item) : [];
  },
  modelRow: (row, input) => {
    const document = record(row) ?? {};
    const text = typeof document.plain_text === "string" ? document.plain_text : "";
    const { offset, limit } = passageQuery(input.query);
    const { start, end } = readerPassage(text, offset, limit);
    return {
      document_type: document.document_type, document_id: document.document_id, title: document.title,
      text: text.slice(start, end), text_offset: start, text_end: end, text_length: text.length,
      text_version: document[TEXT_VERSION_FIELD],
      ...(end < text.length && { next_text_offset: end }),
    };
  },
});

/**
 * The Note the person keeps for one Reader document (`GET /api/v1/reader/documents/:documentType/:documentId/note`): the
 * document's own Reader gate first, then their own association alone and the Note through its canonical read
 * (`ReaderDocumentNotes.get`) — its id, Space and status, or null; a Note they can no longer read is refused (409). No
 * article text, title or annotation is in it. The browser keeps its whole body.
 *
 * Which documents a person keeps notes on is their own activity, as their place in one is: the model receives it only
 * from their Personal Space (`personalSpaceOnly`; from any other Space it is withheld whole, so no Team's ledger or
 * notice names the document), and never a Source snapshot's (`readerPositionWithheld`, the same selector judgement as a
 * position's). There it gets the Note's id and status alone — never its Space id, title or text — attributed to the
 * document and to the Note, each through its own gate at summary level (`ownGatedSummary`: never counted as read, its
 * Source lineage judged, a revocation or deletion stops a continued context). A Note held in another Space than the one
 * read (written where the person's content was created then) is not found by its gate there: the result is withheld.
 */
export const readerDocumentNotePersonRead = personReadEntry({
  id: "reader.documents.note", resource: "reader_document_note", url: "/api/v1/reader/documents/:documentType/:documentId/note",
  personalSpaceOnly: true,
  deps: (db: Queryable) => new ReaderDocumentNotes(db),
  read: (notes, identity, { params }) => notes.get(identity, params.documentType ?? "", params.documentId ?? ""),
  modelBody: async (_db, _identity, body, { params }) => ({ ...record(body), [DOCUMENT]: { type: params.documentType ?? null, id: params.documentId ?? null } }),
  pointers: row => {
    const note = record(record(row)?.note);
    return [ownGatedSummary(documentOf(row)), ...note ? [ownGatedSummary(pointerAt("space_object", note))] : []];
  },
  sourceGates: (row): DeliveredSourceGate[] => {
    const document = documentOf(row);
    return document?.resource_type === "source_item" ? [{ resource_type: "source_item", id: document.id, gate: "item", level: "summary" }] : [];
  },
  modelRow: row => {
    const note = record(record(row)?.note);
    return { note: note && { id: note.id, status: note.status } };
  },
});

/** The most annotations one asked-for page holds (`reader.documents.annotations` with `limit`). */
const ANNOTATION_PAGE_MAX = 200;
/**
 * A page of a document's annotations, when `limit` or `offset` asks for one (an integer `limit` of 1 to
 * `ANNOTATION_PAGE_MAX`, 50 when only `offset` is given; a non-negative `offset`), else null: the whole list.
 */
function annotationPage(query: PersonReadInput["query"]): { limit: number; offset: number } | null {
  if (query.limit === undefined && query.offset === undefined) return null;
  const limit = query.limit === undefined ? 50 : /^\d+$/.test(query.limit) ? Number(query.limit) : NaN;
  const offset = query.offset === undefined ? 0 : /^\d+$/.test(query.offset) ? Number(query.offset) : NaN;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > ANNOTATION_PAGE_MAX) throw new HttpError(422, `limit must be between 1 and ${ANNOTATION_PAGE_MAX}`);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new HttpError(422, "offset must be non-negative");
  return { limit, offset };
}

/**
 * Beside each annotation on the model path alone (`modelBody`): the Source item body version its quote was taken on, as
 * stored when the quote was written (`reader_annotations.body_version_json`), or null when none was proven. `pointers`
 * and `modelRowWithheld` read it, `modelRow` drops it; the browser never receives it.
 */
const BODY = "model_reader_body";
const bodyOf = (row: unknown): { artifact_id: string | null; snapshot_id: string | null } | null => {
  const body = record(record(row)?.[BODY]);
  return body && (typeof body.artifact_id === "string" || body.artifact_id === null) && (typeof body.snapshot_id === "string" || body.snapshot_id === null)
    ? { artifact_id: body.artifact_id as string | null, snapshot_id: body.snapshot_id as string | null } : null;
};

/** An annotation's document as its own row names it (the read matched it exactly), by the object whose gate pins it. */
const annotationDocument = (row: unknown): ReadPointer | null => {
  const annotation = record(row);
  const type = typeof annotation?.document_type === "string" && Object.hasOwn(DOCUMENT_OBJECTS, annotation.document_type)
    ? DOCUMENT_OBJECTS[annotation.document_type]! : null;
  return type && typeof annotation?.document_id === "string" && annotation.document_id ? { resource_type: type, id: annotation.document_id } : null;
};

/**
 * The person's annotations of one Reader document (`GET /api/v1/reader/documents/:documentType/:documentId/annotations`):
 * the document's own Reader gate first, then each active annotation the reader may see (`PgAnnotationRepository.
 * listAnnotations`), oldest first. The browser keeps its whole body.
 *
 * What a person marks in what they read is their own activity, as their place in it is: the model receives it only from
 * their Personal Space (`personalSpaceOnly`; from any other Space it is withheld whole, so no Team's ledger or notice
 * names the document), never a Source snapshot's or a research report's (`readerPositionWithheld`, the same selector
 * judgement as a position's, so not even an empty list says whether any exist), and only while that Space's model
 * egress is open. There each annotation is a row of its own, judged and
 * released alone: given as its type, the quoted text, its label and colour, its anchor's state and its times — never
 * its anchor (offsets and the text around the quote), Space, Project, owner or sharing — and only while the person reads
 * it in full through its own gate (`ownGated`: the B11 decision as the person alone, no oversight, pinned to its
 * `access_revision` and their grant generation, so a deletion, a narrowed share or a revocation and re-grant stops a
 * continued context). The quote is the document's text: the document is pinned through its own gate in full too (a
 * Source item through its own read, `sourceGates`; a research Note through its content gate), and the annotation's
 * Source lineage is its document's (`objectSourceLineage`), so a Source whose policy does not release it to this model
 * withholds the annotation. A Source item's quote is of the body version the person saw when they made or re-anchored
 * it (`reader_annotations.body_version_json`, migration 0052: its extracted Artifact, or the extracted snapshot the
 * Reader fell back on, or neither for the item's excerpt), recorded as a proof bound to the quote only when the client's
 * claim names the version the server actually parses and shows them and the quote is that body's text at its range
 * (`annotationBodyVersionOf`); an earlier build's proof, which compared the quote with a `slice` that truncates or clips
 * its range, is judged again on the inline body of the version it names (`provenAnnotationBodyVersions`), and proves
 * nothing where that version cannot be shown to be the body it was checked on. That version is pinned through its own gates in full as well (`ownGated` artifact and
 * snapshot), and the annotation's lineage closes over it (an Artifact's `reading_history_refs` included), so a body
 * whose Source refuses this model, or the person losing that version alone, withholds or stops it. An annotation with
 * no proof — written before versions were recorded, or with a version recorded before quotes were checked on their
 * body, or a proof of another quote — cannot prove which body it quotes and is withheld (`modelRowWithheld`,
 * `unverifiable_source`). One held only at summary level is withheld.
 */
export const readerDocumentAnnotationsPersonRead = personReadEntry({
  id: "reader.documents.annotations", resource: "reader_annotation", url: "/api/v1/reader/documents/:documentType/:documentId/annotations",
  personalSpaceOnly: true,
  deps: (db: Queryable) => new PgAnnotationRepository(db),
  // Paged only when asked (`limit`, `offset`: the browser asks for none and keeps its whole list), oldest first: a list too
  // large for the model is offered the page size that fits, and read on by its releasable page's continuation. An
  // annotation whose quote is too long to give even alone is offered by its `annotation_id`, read one passage of its quote
  // at a time (`rowPassage`): the model path and the person's card alone honour `annotation_id` — that one annotation of
  // the same list, through the same document and annotation gates — so the browser route's contract is unchanged.
  limitQuery: true,
  rowPassage: { idQuery: "annotation_id", field: "quote_text", fields: ["id", "annotation_type", "label", "color", "anchor_state", "created_at", "updated_at"] },
  read: async (annotations, identity, { params, query, model, redisplay }) => {
    const one = (model || redisplay) && query.annotation_id !== undefined;
    if (one && model) rowTextWindow(query, "annotation_id");
    const page = one ? null : annotationPage(query);
    const items = await annotations.listAnnotations(identity, params.documentType ?? "", params.documentId ?? "");
    if (one) return { items: items.filter(item => (item as { id?: unknown }).id === query.annotation_id) };
    return page ? { items: items.slice(page.offset, page.offset + page.limit), limit: page.limit, offset: page.offset } : { items };
  },
  modelBody: async (db, identity, body) => {
    const items = record(body)?.items;
    if (!Array.isArray(items)) return body;
    const ids = items.flatMap(item => typeof record(item)?.id === "string" ? [record(item)!.id as string] : []);
    // The proof binds the quote it was checked with: a quote that differs from the one listed is not proven.
    // An earlier build's proof is judged again on the version it names (`provenAnnotationBodyVersions`).
    const stored = ids.length ? (await db.query<AnnotationProofRow & { document_type: string }>(
      "SELECT id, document_type, document_id, quote_text, anchor_json, body_version_json FROM reader_annotations WHERE space_id=$1 AND id=ANY($2::varchar[])",
      [identity.spaceId, ids])).rows : [];
    const proven = await provenAnnotationBodyVersions(db, identity.spaceId, stored.filter(row => row.document_type === "source_item"));
    const versions = new Map(stored.map(row => [row.id, { quote: row.quote_text, version: proven.get(row.id) ?? null }]));
    return { ...record(body), items: items.map(item => {
      const stored = versions.get(record(item)?.id as string);
      return { ...record(item), [BODY]: stored && stored.quote === record(item)?.quote_text ? stored.version : null };
    }) };
  },
  // A Source item annotation whose quote no proven body version attributes (no proof, an unchecked earlier record, or a
  // proof of another quote): its quote cannot be judged by the Sources it was taken from, so it is withheld.
  modelRowWithheld: row => annotationDocument(row)?.resource_type === "source_item" && !bodyOf(row) ? "unverifiable_source" : null,
  pointers: row => {
    const document = annotationDocument(row);
    const body = document?.resource_type === "source_item" ? bodyOf(row) : null;
    return [
      ownGated(pointerAt("reader_annotation", row)), document?.resource_type === "space_object" ? ownGated(document) : document,
      // The body version the quote was taken on, each through its own read gate in full as the person alone, pinned to
      // its generation: an Artifact or snapshot revoked, narrowed or deleted since withholds the row and stops a context.
      ...body?.artifact_id ? [ownGated(pointerAt("artifact", { id: body.artifact_id }))] : [],
      ...body?.snapshot_id ? [ownGated(pointerAt("source_snapshot", { id: body.snapshot_id }))] : [],
    ];
  },
  sourceGates: (row): DeliveredSourceGate[] => {
    const document = annotationDocument(row);
    return document?.resource_type === "source_item" ? [{ resource_type: "source_item", id: document.id, gate: "item", level: "full" }] : [];
  },
  modelRow: row => {
    const annotation = record(row) ?? {};
    return {
      id: annotation.id, annotation_type: annotation.annotation_type, quote_text: annotation.quote_text, label: annotation.label,
      color: annotation.color, anchor_state: annotation.anchor_state, created_at: annotation.created_at, updated_at: annotation.updated_at,
    };
  },
});

/**
 * The discussion threads on one annotation (`GET /api/v1/reader/annotations/:annotationId/threads`): the annotation's
 * own read gate and its document's Reader gate first (`PgCommentRepository.listThreads`), then each thread that is not
 * archived with its active comments, oldest first. The browser keeps its whole body.
 *
 * A discussion is part of what the person marks in what they read, as the annotation is: its model receives it only from
 * their Personal Space (`personalSpaceOnly`, as `reader.documents.annotations`), never one on a Source snapshot's or a
 * research report's annotation (withheld row by row, `unverifiable_source`, as nothing of those documents reaches it),
 * and only while that Space's model egress is open. Each thread is a row of its own, given as its status, times and its
 * comments' text and times — never their authors, Space or the annotation's anchor — and only while the person reads the
 * annotation in full through its own gate (`ownGated`: the B11 decision as the person alone, pinned to its
 * `access_revision` and their grant generation) and its document through its own gate (a Source item through the
 * Reader's document gate, `sourceGates` `reader`; a research Note through its content gate) — so a deletion, a narrowed
 * share or a revocation and re-grant of either stops a continued context at the queue, the bind and history. The thread
 * and each comment it gives are pinned as themselves too (`reader_comment_thread`, `reader_comment`, named on the
 * receipt by `READER_DISCUSSION_PROJECTION`), so archiving that thread alone or that comment alone through its writer
 * stops exactly the contexts given it (`readableReaderDiscussionRoots`) while the annotation stays readable. The
 * annotation's Source lineage is its document's (`objectSourceLineage`): a Source whose policy does not release it to
 * this model withholds the discussion.
 */
const THREAD_ANNOTATION = "model_reader_thread_annotation";
const threadAnnotation = (row: unknown): { id: string; document: ReadPointer | null } | null => {
  const annotation = record(record(row)?.[THREAD_ANNOTATION]);
  return annotation && typeof annotation.id === "string" ? { id: annotation.id, document: annotationDocument(annotation) } : null;
};
export const readerAnnotationThreadsPersonRead = personReadEntry({
  id: "reader.annotations.threads", resource: "reader_annotation", url: "/api/v1/reader/annotations/:annotationId/threads",
  personalSpaceOnly: true,
  deps: (db: Queryable) => ({ db, comments: new PgCommentRepository(db) }),
  read: async ({ comments }, identity, { params }) => ({ items: await comments.listThreads(identity, params.annotationId ?? "") }),
  // The annotation the threads are on, as stored (its document by type and id), beside each thread: `pointers` and
  // `modelRowWithheld` read it, `modelRow` drops it.
  modelBody: async (db, identity, body, { params }) => {
    const items = record(body)?.items;
    if (!Array.isArray(items)) return body;
    const { rows: [annotation] } = await db.query<{ id: string; document_type: string; document_id: string }>(
      "SELECT id, document_type, document_id FROM reader_annotations WHERE space_id=$1 AND id=$2", [identity.spaceId, params.annotationId ?? ""]);
    return { ...record(body), items: items.map(item => ({ ...record(item), [THREAD_ANNOTATION]: annotation ?? null })) };
  },
  // A thread on an annotation of a document whose text never reaches the model (a Source snapshot, a research report).
  modelRowWithheld: row => threadAnnotation(row)?.document ? null : "unverifiable_source",
  pointers: row => {
    const annotation = threadAnnotation(row);
    if (!annotation || record(row)?.annotation_id !== annotation.id) return null;
    const document = annotation.document;
    return [
      ownGated(pointerAt("reader_annotation", { id: annotation.id })), document?.resource_type === "space_object" ? ownGated(document) : document,
      // The thread itself and each comment it gives, as themselves: archiving that thread or that comment alone stops a
      // context given it (`readableReaderDiscussionRoots`), though the annotation stays readable.
      pointerAt("reader_comment_thread", row), ...pointersOf("reader_comment", row, "comments"),
    ];
  },
  sourceGates: (row): DeliveredSourceGate[] => {
    const document = threadAnnotation(row)?.document;
    return document?.resource_type === "source_item" ? [{ resource_type: "source_item", id: document.id, gate: "reader", level: "summary" }] : [];
  },
  modelRow: row => {
    const thread = record(row) ?? {};
    return {
      id: thread.id, annotation_id: thread.annotation_id, status: thread.status, created_at: thread.created_at, updated_at: thread.updated_at,
      comments: (Array.isArray(thread.comments) ? thread.comments : []).map(comment => {
        const value = record(comment) ?? {};
        return { id: value.id, body: value.body, created_at: value.created_at, updated_at: value.updated_at };
      }),
    };
  },
});

/** Beside each version on the model path alone (`modelBody`): its Source item (the path's) and its body Artifact. */
const VERSION_OF = "model_reader_version_of";
const versionOf = (row: unknown): { item: string; artifact: string } | null => {
  const of = record(record(row)?.[VERSION_OF]);
  return of && typeof of.item === "string" && of.item && typeof of.artifact === "string" && of.artifact ? { item: of.item, artifact: of.artifact } : null;
};

/**
 * The retained versions of one Source item (`GET /api/v1/reader/source-items/:itemId/versions`): the item's Reader gate
 * first, then its extracted snapshots whose snapshot and body Artifact the person reads in full, newest first, 25 a page
 * from `offset` with the next page's `next_offset`. The browser keeps its whole body; browsing marks nothing opened.
 *
 * The model receives the list from any Space whose model egress is on (as `reader.documents.get`): each version's
 * snapshot id, when it was captured and whether it is the body the Reader shows now — never its text. Each is attributed
 * to the Source item through the Reader's document gate and to its snapshot and body Artifact through their own gates,
 * all at summary level (`ownGatedSummary`: never counted as read, their Source lineage judged), so a version revoked or
 * a Source closed to this model withholds it and stops a continued context. `next_offset` counts the person's own list:
 * it is kept only while every version of the page is given.
 */
export const readerSourceVersionsPersonRead = personReadEntry({
  id: "reader.source_versions.list", resource: "source_snapshot", url: "/api/v1/reader/source-items/:itemId/versions",
  deps: (db: Queryable, config?: ServerConfig) => ({ db, config }),
  read: async ({ db, config }, identity, { params, query }) => {
    const offset = Number(query.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new HttpError(422, "Invalid offset");
    return new ReaderSourceVersions(db, config ?? loadConfig({})).list(identity, params.itemId ?? "", offset);
  },
  modelBody: async (db, identity, body, { params }) => {
    const items = record(body)?.items;
    if (!Array.isArray(items)) return body;
    const ids = items.flatMap(item => typeof record(item)?.snapshot_id === "string" ? [record(item)!.snapshot_id as string] : []);
    const artifacts = new Map(ids.length ? (await db.query<{ id: string; artifact_id: string | null }>(
      "SELECT id, artifact_id FROM source_snapshots WHERE space_id=$1 AND id=ANY($2::varchar[])", [identity.spaceId, ids])).rows
      .map(row => [row.id, row.artifact_id]) : []);
    return { ...record(body), items: items.map(item => ({ ...record(item),
      [VERSION_OF]: { item: params.itemId ?? null, artifact: artifacts.get(record(item)?.snapshot_id as string) ?? null } })) };
  },
  pointers: row => {
    const version = record(row), of = versionOf(row);
    if (typeof version?.snapshot_id !== "string" || !version.snapshot_id || !of) return null;
    return [
      { resource_type: "source_item", id: of.item }, ownGatedSummary(pointerAt("source_snapshot", { id: version.snapshot_id })),
      ownGatedSummary(pointerAt("artifact", { id: of.artifact })),
    ];
  },
  // The item through the Reader's own document gate as the person alone, at summary level: none of its text is given.
  sourceGates: (row): DeliveredSourceGate[] => {
    const of = versionOf(row);
    return of ? [{ resource_type: "source_item", id: of.item, gate: "reader", level: "summary" }] : [];
  },
  modelRow: row => {
    const version = record(row) ?? {};
    return { snapshot_id: version.snapshot_id, captured_at: version.captured_at, is_current: version.is_current };
  },
});

/**
 * Beside a version on the model and card reads alone: its Source item (the path's), so its pointers and gates name it.
 */
const VERSION_ITEM = "model_reader_version_item";

/**
 * One retained version of a Source item (`GET /api/v1/reader/source-items/:itemId/versions/:snapshotId`): the item's
 * Reader gate, then the snapshot only when it is one of this item's (extracted, or its analysis summary), then that
 * snapshot as the Reader shows it (its full read, its connection's read consent, its body Artifact). The browser keeps
 * its whole body; browsing marks nothing opened and never moves the item's current pointer.
 *
 * The model receives it from any Space whose model egress is on, as a Source item's Reader text (`reader.documents.get`):
 * the item's title and capture time and one passage of the version's plain text in whole characters (`text_offset`,
 * `text_limit`), with where it starts and ends, the text's length, its `text_version` and `next_text_offset`; a passage
 * after the first names the `text_version` it continues and is refused (409) once that version's text changed — told
 * only after every gate released it. It rests on the very version shown: the item through the Reader's own document
 * gate as the person alone (`sourceGates` `reader`), and the snapshot and its body Artifact each through its own gate in
 * full with its whole Source context (`ownGated`, as a Reader body's version is judged), so the version or the item
 * revoked, narrowed or re-granted, its text changed, or a Source whose policy does not release it to this model withholds
 * it and stops a continued context at the queue, the bind and history; a non-Personal Space's read is recorded in its
 * egress ledger and announced to its members as a Reader body (the item, Artifact and snapshot judged by the Reader body
 * gates). A body kept in a file is read on the pool and sealed before the read's transaction (`prepareReaderFiles`),
 * only once that version is released to this model; one that could not be read is withheld (`unverifiable_source`).
 * The card is given the version's title and capture time alone.
 */
export const readerSourceVersionPersonRead = personReadEntry({
  id: "reader.source_versions.get", resource: "reader_document", url: "/api/v1/reader/source-items/:itemId/versions/:snapshotId",
  deps: (db: Queryable, config?: ServerConfig) => ({ db, config }),
  prepareModelRead: async (db, config, identity, { params, query }, gates) => {
    const item = params.itemId, snapshot = params.snapshotId;
    if (!item || !snapshot) return undefined;
    try { passageQuery(query); } catch (error) { if (error instanceof HttpError) return undefined; throw error; }
    if (!(await versionOfItem(db, identity.spaceId, item, snapshot))) return undefined;
    if (!(await gates.released([{ resource_type: "source_item", id: item }], versionGates(item)))) return undefined;
    return prepareReaderFiles(db, config, identity, "source_snapshot", snapshot, {
      stopAtUnreadable: true,
      admit: candidate => gates.released(bodyPointers(item, candidate.artifactId, candidate.snapshotId), versionGates(item)),
    }, { unresolved: "keep" }).catch((error: unknown) => {
      if (error instanceof HttpError) return undefined;
      throw error;
    });
  },
  read: async ({ db, config }, identity, { params, query, model, redisplay, prepared }) => {
    const item = params.itemId ?? "", snapshot = params.snapshotId ?? "";
    if (!model && !redisplay) return new ReaderSourceVersions(db, config ?? loadConfig({})).get(identity, item, snapshot);
    const passage = model ? passageQuery(query) : null;
    // The item's own Reader gate, never reading its body file; then the snapshot only as one of its versions.
    const parent = await inlineReaderDocument(db, identity, "source_item", item);
    if (!parent.document && !parent.inFile) throw new HttpError(404, "Document not found or not accessible");
    const captured = await versionOfItem(db, identity.spaceId, item, snapshot);
    const files = model && prepared instanceof ReaderFilePreparation ? prepared : undefined;
    const { document, inFile, candidate, fileDigest, title } = captured ? await inlineReaderDocument(db, identity, "source_snapshot", snapshot, files)
      : { document: null, inFile: false } as Awaited<ReturnType<typeof inlineReaderDocument>>;
    if (!document && !inFile) throw new HttpError(404, "Version not found or not accessible");
    // The card shows the version's title and capture time alone: it is given nothing more.
    if (!model) return { document_type: "source_snapshot", document_id: snapshot, source_item_id: item, version_captured_at: captured,
      ...(document ? { title: document.title } : title !== undefined && { title }) };
    const shown = { document_type: "source_snapshot", document_id: snapshot, [VERSION_ITEM]: item, version_captured_at: captured };
    if (inFile) return {
      ...shown, ...(document && { title: document.title }), [BODY_IN_FILE]: true,
      ...(candidate && { artifact_id: candidate.artifactId, source_snapshot_id: candidate.snapshotId }),
    };
    const version = await textVersion(db, config, identity.spaceId, document as unknown as Record<string, unknown>, fileDigest);
    return { ...document, ...shown, [TEXT_VERSION_FIELD]: version, ...(passage?.version && passage.version !== version && { [TEXT_STALE]: true }) };
  },
  modelRefusal: row => record(row)?.[TEXT_STALE] === true ? { status: 409, detail: TEXT_CHANGED } : null,
  modelRowUnverified: row => record(row)?.[BODY_IN_FILE] === true,
  pointers: row => {
    const version = record(row);
    const item = typeof version?.[VERSION_ITEM] === "string" && version[VERSION_ITEM] ? version[VERSION_ITEM] as string : null;
    const text = (key: string) => typeof version?.[key] === "string" && version[key] ? version[key] as string : null;
    // The version shown: its body Artifact and the snapshot, each named, or the row cannot be attributed.
    if (!item || !text("artifact_id") || !text("source_snapshot_id")) return null;
    return bodyPointers(item, text("artifact_id"), text("source_snapshot_id"));
  },
  sourceGates: (row): DeliveredSourceGate[] => {
    const item = record(row)?.[VERSION_ITEM];
    return typeof item === "string" && item ? versionGates(item) : [];
  },
  modelRow: (row, input) => {
    const version = record(row) ?? {};
    const text = typeof version.plain_text === "string" ? version.plain_text : "";
    const { offset, limit } = passageQuery(input.query);
    const { start, end } = readerPassage(text, offset, limit);
    return {
      source_item_id: version[VERSION_ITEM], snapshot_id: version.document_id, title: version.title, version_captured_at: version.version_captured_at,
      text: text.slice(start, end), text_offset: start, text_end: end, text_length: text.length,
      text_version: version[TEXT_VERSION_FIELD],
      ...(end < text.length && { next_text_offset: end }),
    };
  },
});

/** The item through the Reader's own document gate as the person alone: a version's body is the snapshot's, not the item's. */
const versionGates = (item: string): DeliveredSourceGate[] => [{ resource_type: "source_item", id: item, gate: "reader", level: "summary" }];

/** When the snapshot was captured, if it is one of the item's versions the Reader browses (as `ReaderSourceVersions.get`). */
async function versionOfItem(db: Queryable, spaceId: string, item: string, snapshot: string): Promise<string | null> {
  const { rows: [row] } = await db.query<{ captured_at: Date | string }>(
    `SELECT captured_at FROM source_snapshots WHERE space_id=$1 AND source_item_id=$2 AND id=$3
        AND (snapshot_type='extracted' OR (snapshot_type='summary' AND reading_role='analysis'))`, [spaceId, item, snapshot]);
  return row ? new Date(row.captured_at).toISOString() : null;
}
