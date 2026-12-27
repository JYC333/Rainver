import { HttpError, optionalString, parsePage, type Queryable } from "../routeUtils/common.js";
import { givenOrSummary, ownGatedSummary, pathGated, personReadEntry, pointerAt, type PersonReadInput, type ReadPointer } from "../systemActions/personReadEntry.js";
import { relationsReleased, spaceObjectsHeldInFull } from "../agents/relationRoots.js";
import { AcademicRepository } from "./repository.js";
import { AcademicService } from "./service.js";
import { optionalObject } from "../routeUtils/values.js";

const deps = (db: Queryable) => new AcademicService(db, new AcademicRepository(db));

type Reader = { spaceId: string; userId: string };
const items = (body: unknown): unknown[] => (Array.isArray(body) ? body : optionalObject(body)?.items as unknown[] | undefined) ?? [];
const ids = (rows: readonly unknown[], key: string) =>
  rows.flatMap(row => typeof optionalObject(row)?.[key] === "string" ? [optionalObject(row)![key] as string] : []);

/**
 * Beside a row on the model path alone (`modelBody`): whether the model may be given what the row's owners recorded —
 * a paper held in full through its own formal gate as the person alone (`spaceObjectsHeldInFull`, where its delivery is
 * pinned), an author or citation row's relation released by Knowledge's own relation read and held through the
 * relation's own gate (`relationsReleased`). `pointers` and `modelRow` read it and `modelRow` drops it; the browser never
 * receives it. A row without it is not released.
 */
const MODEL = "model_content_released";
const released = (row: unknown) => optionalObject(row)?.[MODEL] === true;
/** The row's `object_relation`, kept for its attribution alone: neither the browser nor the model receives it. */
const RELATION = "object_relation_id";

/**
 * What a paper's owner or its Source recorded beyond its name, status and kind — the browser's paper fields
 * (`paperOut`), its record's timestamps among them — withheld from the model unless the paper is held in full.
 */
const PAPER_BODY = [
  "summary", "doi", "arxiv_id", "pmid", "openalex_id", "publication_date", "venue", "cited_by_count", "reference_count",
  "created_at", "updated_at",
];

/** The model path's mark on paper rows: released when the reader holds the paper in full through its own gate. */
async function paperModelBody(db: Queryable, reader: Reader, body: unknown) {
  // A list's rows, or the one paper a detail read returns.
  const list = !!optionalObject(body)?.items;
  const rows = list ? items(body) : [body];
  const full = await spaceObjectsHeldInFull(db, reader, ids(rows, "object_id"));
  const mark = (row: unknown) => ({ ...optionalObject(row), [MODEL]: full.has(optionalObject(row)?.object_id as string) });
  return list ? { ...optionalObject(body), items: rows.map(mark) } : mark(body);
}

/** A paper row as the model receives it: whole when released, else by its name, status and kind alone. */
const paperModelRow = (row: unknown) => {
  const { [MODEL]: _released, ...rest } = optionalObject(row) ?? {};
  if (released(row)) return rest;
  return { ...rest, ...Object.fromEntries(PAPER_BODY.filter(key => key in rest).map(key => [key, null])) };
};

/**
 * A paper (`space_object`): given through its own gate in full when released, else by its name, status and kind at
 * summary level there — pinned to that gate either way, and counted as read only when given in full.
 */
const paperPointers = (row: unknown): Array<ReadPointer | null> => [givenOrSummary(!released(row), pointerAt("space_object", row, "object_id"))];

/**
 * The model path's mark on author or citation rows: released when the relation each is read through is. The model's
 * order is by what it is given: a citation list keeps the browser's (by title); an author list (`positioned`) is
 * ordered by position over the authors whose position it receives, then the rest by name and id, so a withheld
 * position never orders a row.
 */
const relationModelBody = (positioned: boolean) => async (db: Queryable, reader: Reader, body: unknown) => {
  const rows = items(body);
  const releasedRelations = await relationsReleased(db, reader, ids(rows, RELATION));
  const marked = rows.map(row => ({ ...optionalObject(row), [MODEL]: releasedRelations.has(optionalObject(row)?.[RELATION] as string) }));
  if (!positioned) return marked;
  const position = (row: Record<string, unknown>) =>
    row[MODEL] === true && typeof row.author_position === "number" ? row.author_position : Number.POSITIVE_INFINITY;
  const name = (row: Record<string, unknown>) => `${String(row.title ?? "")}\u0000${String(row.person_object_id ?? "")}`;
  return marked.sort((a, b) => (position(a) - position(b) || 0) || (name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0));
};

/**
 * An author or citation row: the `object_relation` from or to the paper its path names (`objectId`), that paper and the
 * object at the other end (`end`), each by what the row actually gives of it. The path paper is the read's gate, its
 * continuation and its notice, never its content (`pathGated`: pinned at summary level, no lineage, never counted as
 * read). The tie and the other end's name are given at summary level (`ownGatedSummary`); what a released row adds is
 * counted as read where it comes from — an author's position and corresponding flag from the relation (`metadata`:
 * `authored_by`), a cited paper's identifiers from that paper (`cites`) — each through its own gate in full. A withheld
 * row gives only the names and the tie, every object pinned at summary level and none counted as read.
 */
const relationRowPointers = (end: string, metadata: boolean) => (row: unknown, { params }: PersonReadInput): Array<ReadPointer | null> => {
  const withheld = !released(row);
  return [
    (metadata ? givenOrSummary(withheld, pointerAt("object_relation", row, RELATION)) : ownGatedSummary(pointerAt("object_relation", row, RELATION))),
    pathGated(pointerAt("space_object", params, "objectId")),
    (metadata ? ownGatedSummary(pointerAt("space_object", row, end)) : givenOrSummary(withheld, pointerAt("space_object", row, end))),
  ];
};

/** The browser's row: without the relation it is attributed by. */
const withoutRelation = (row: unknown) => {
  const { [RELATION]: _relation, [MODEL]: _released, ...rest } = optionalObject(row) ?? {};
  return rest;
};
const browserRows = (body: unknown) => Array.isArray(body) ? body.map(withoutRelation) : body;

/** An author or citation row as the model receives it: the relation's and the other end's fields only when released. */
const relationModelRow = (withheld: readonly string[]) => (row: unknown) =>
  released(row) ? withoutRelation(row) : { ...withoutRelation(row), ...Object.fromEntries(withheld.map(key => [key, null])) };

/**
 * The Academic reads the browser and the personal Assistant share: the papers recorded in one Space (each a Space
 * object, its ACL, grants and level: `contentReadSql`), a paper's authors (its `authored_by` relations to readable
 * people) and its citations either way (its `cites` relations to readable papers), as the browser reads them; none
 * records a read, as the browser's does not. The model receives a paper's bibliographic fields only through the paper's
 * own formal gate, pinned to the level and generation the reader holds (`ownGate`), and an author's position or a cited
 * paper's identifiers only through the relation's own gate as well (`gate: "relation"`: active, both ends and the claim
 * or object it was drawn from read in full), so a demotion, revocation or re-grant, or the relation archived, stops a
 * continued context (`personalSourceRelease`). A row it cannot be pinned by in full reaches the model by name (and an
 * edge row by its tie) alone, pinned at summary level there (`ownGatedSummary`): a revocation, deletion or the tie
 * archived stops that continuation too. A paper materialized from Source items carries each of them
 * (`modelSourceLineage`). The model's page and order are chosen by what it is given (`modelPage`, `relationModelBody`).
 */
export const academicPersonReads = {
  papers: personReadEntry({
    id: "academic.papers.list", resource: "space_object", url: "/api/v1/academic/papers", deps,
    limitQuery: true, sourceGatedPage: true,
    pointers: paperPointers, modelBody: paperModelBody, modelRow: paperModelRow,
    read: (service, identity, { query: q }) => service.listPapers(identity, { q: optionalString(q.q), ...parsePage(q) }),
    // The same papers and page window, ordered by title and id — what every row gives — not by a publication date the
    // model is not given for a paper it does not hold in full: a withheld date never chooses which paper is on a page.
    modelPage: async (service, identity, { query: q }) => ({
      page: await service.listPapers(identity, { q: optionalString(q.q), ...parsePage(q), order: "title" }), skipped: 0,
    }),
  }),
  paper: personReadEntry({
    id: "academic.papers.get", resource: "space_object", url: "/api/v1/academic/papers/:objectId", deps,
    pointers: paperPointers, modelBody: paperModelBody, modelRow: paperModelRow,
    read: (service, identity, { params }) => service.getPaper(identity, objectId(params)),
  }),
  authors: personReadEntry({
    id: "academic.papers.authors", resource: "object_relation", url: "/api/v1/academic/papers/:objectId/authors", deps,
    pointers: relationRowPointers("person_object_id", true), modelBody: relationModelBody(true),
    modelRow: relationModelRow(["author_position", "is_corresponding"]), browserBody: browserRows,
    read: (service, identity, { params }) => service.listAuthors(identity, objectId(params)),
  }),
  citations: personReadEntry({
    id: "academic.papers.citations", resource: "object_relation", url: "/api/v1/academic/papers/:objectId/citations", deps,
    pointers: relationRowPointers("paper_object_id", false), modelBody: relationModelBody(false),
    modelRow: relationModelRow(["doi", "arxiv_id"]), browserBody: browserRows,
    read: (service, identity, { params }) => service.listCitations(identity, objectId(params)),
  }),
  citedBy: personReadEntry({
    id: "academic.papers.cited_by", resource: "object_relation", url: "/api/v1/academic/papers/:objectId/cited-by", deps,
    pointers: relationRowPointers("paper_object_id", false), modelBody: relationModelBody(false),
    modelRow: relationModelRow(["doi", "arxiv_id"]), browserBody: browserRows,
    read: (service, identity, { params }) => service.listCitedBy(identity, objectId(params)),
  }),
};

function objectId(params: PersonReadInput["params"]): string {
  const value = params.objectId;
  if (!value) throw new HttpError(422, "objectId is required");
  return value;
}
