import { HttpError, intQuery, optionalString, parsePage, type Queryable } from "../routeUtils/common.js";
import {
  givenOrSummary, optionalPointer, ownGatedId, ownGatedSummary, personReadEntry, pointerAt, referenceOnly,
  type DeliveredSourceGate, type PersonReadInput, type ReadPointer,
} from "../systemActions/personReadEntry.js";
import { relationsReleased, spaceObjectsHeldInFull as heldInFull } from "../agents/relationRoots.js";
import { RelationsRepository } from "./repository.js";
import { affiliationOut, RelationsService } from "./service.js";
import { optionalObject } from "../routeUtils/values.js";

const deps = (db: Queryable) => new RelationsService(db, new RelationsRepository(db));

type Reader = { spaceId: string; userId: string };
const items = (body: unknown): unknown[] => (Array.isArray(body) ? body : optionalObject(body)?.items as unknown[] | undefined) ?? [];
/** A list page's objects served in full: each recorded once per card (`recordsRowReads`). */
const fullObjects = (body: unknown) => items(body)
  .flatMap(row => optionalObject(row)?.effective_access_level === "full" && typeof optionalObject(row)?.object_id === "string" ? [optionalObject(row)!.object_id as string] : []);

/**
 * Beside a row on the model path alone (`modelBody`): whether the model may be given what the row's owners wrote — the
 * reader holds each object it carries in full through that object's own formal gate as the person alone
 * (`directContentRootGrants`, the gate its delivery is pinned to), and an affiliation's relation through its own
 * (`relationRootGrants`) as well as Knowledge's relation read (`readableRelationRows`). `pointers` and `modelRow`
 * read it and `modelRow` drops it; the browser never receives it. A row without it is not released.
 */
const MODEL = "model_content_released";
const released = (row: unknown) => optionalObject(row)?.[MODEL] === true;

/** The model path's mark on person or organization rows: released when served in full and held so (`MODEL`). */
async function objectModelBody(db: Queryable, reader: Reader, body: unknown) {
  // A list's rows, or the one object a detail read returns.
  const rows = Array.isArray(body) || optionalObject(body)?.items ? items(body) : [body];
  const full = await heldInFull(db, reader, rows.flatMap(row => typeof optionalObject(row)?.object_id === "string" ? [optionalObject(row)!.object_id as string] : []));
  const mark = (row: unknown) => ({
    ...optionalObject(row), [MODEL]: optionalObject(row)?.effective_access_level === "full" && full.has(optionalObject(row)?.object_id as string),
  });
  return optionalObject(body)?.items ? { ...optionalObject(body), items: rows.map(mark) } : mark(body);
}

/** A person or organization row as the model receives it: what its owner wrote only when released, else as a summary-level row. */
const objectModelRow = (row: unknown) => {
  const { [MODEL]: _released, ...rest } = optionalObject(row) ?? {};
  if (released(row)) return rest;
  // As the browser serves a summary-level row (`personOut`, `organizationOut`).
  const withheld = Object.fromEntries(["summary", "pronouns", "headline", "homepage_url"].filter(key => key in rest).map(key => [key, null]));
  return { ...rest, ...withheld, effective_access_level: "summary" };
};

/**
 * A person or organization row (`personOut`, `organizationOut`): the Space object it is, given as content only when
 * released (full level, and held in full through its own gate, where its delivery is pinned) — otherwise its name,
 * status and kind alone, as the browser's B11 read records only full rows, pinned through the object's own gate at
 * summary level (`ownGatedSummary`: a revocation, re-grant or deletion stops a continued context) — and the parent
 * organization it names by id alone.
 */
const objectRowPointers = (row: unknown): Array<ReadPointer | null> => [
  givenOrSummary(!released(row), pointerAt("space_object", row, "object_id")),
  ...(typeof optionalObject(row)?.parent_organization_object_id === "string"
    ? [referenceOnly(pointerAt("space_object", row, "parent_organization_object_id"))] : []),
];

/**
 * An identity or note list is read with the reader's level on the object its path names beside its rows
 * (`effective_access_level`): a full read is recorded whether or not it has rows, a summary-level one records nothing
 * (`recordsReads`). The browser receives the rows alone.
 */
const subResourceBody = (body: unknown) => optionalObject(body)?.items ?? body;

/** The model path's mark on an identity or note list: its rows released only when the object is held in full. */
async function subResourceModelBody(db: Queryable, reader: Reader, body: unknown, input?: PersonReadInput) {
  const objectId = input?.params.objectId;
  const full = optionalObject(body)?.effective_access_level === "full" && !!objectId && (await heldInFull(db, reader, [objectId])).has(objectId);
  return { ...optionalObject(body), effective_access_level: full ? "full" : "summary", items: items(body).map(row => ({ ...optionalObject(row), [MODEL]: full })) };
}

/**
 * A sub-resource row (an identity or note) of the object its path names, given as that object's content when released,
 * else what a summary-level row still gives of it (an identity's kind, a note's existence) pinned through the object's own
 * gate at summary level.
 */
const subResourcePointers = (row: unknown, { params }: PersonReadInput) =>
  [givenOrSummary(!released(row), pointerAt("space_object", params, "objectId"))];

const subResourceModelRow = (field: "id_value" | "body") => (row: unknown) => {
  const { [MODEL]: _released, ...rest } = optionalObject(row) ?? {};
  return released(row) ? rest : { ...rest, [field]: null };
};

/**
 * A source link of the object its path names: what its owner recorded the person or organization from. Its external
 * reference and note are what that owner wrote, given as the object's content when released (held in full through its
 * own gate, where the delivery is pinned), else withheld as the browser withholds them at summary level, the object
 * pinned through its own gate at summary level. The Activity, Source item or evidence it names — listed only while the
 * reader may read it (`listSourceLinks`) — is named by id alone, none of its content given, so it is never counted as
 * read; but the id is given only as that target is read now: through its own formal gate as the person alone at summary
 * level (`ownGatedId`; a Source item through its own read as the person alone with its internal origins,
 * `sourceLinkGates`), judged again under the release's locks and pinned to the reader's generation there, and with its
 * Source lineage released to the destination — an Activity or Source item held only through oversight, a target (or an
 * internal origin a Source item was copied from) revoked since the listing or one whose Source may not reach this
 * destination keeps the row on the card, and a revocation or re-grant stops a continued context. An Activity is judged
 * at summary level through its own gate alone, not as an origin copied from itself: only the other Sources it carries
 * are judged by their gates (`personalSourceRelease`).
 */
const sourceLinkPointers = (row: unknown, { params }: PersonReadInput): Array<ReadPointer | null> => [
  givenOrSummary(!released(row), pointerAt("space_object", params, "objectId")),
  ...optionalPointer("activity", row, "activity_id").map(ownGatedId),
  ...optionalPointer("source_item", row, "source_item_id").map(ownGatedSummary),
  ...optionalPointer("extracted_evidence", row, "evidence_id").map(ownGatedId),
];

/**
 * A linked Source item, delivered by id through its own read as the person alone at summary level (`own`: never through
 * oversight, which the listing's browser gate admits, and only while every internal origin its text was copied from is
 * read in full as the person alone, each pinned to its generation).
 */
const sourceLinkGates = (row: unknown): DeliveredSourceGate[] => typeof optionalObject(row)?.source_item_id === "string"
  ? [{ resource_type: "source_item", id: optionalObject(row)!.source_item_id as string, gate: "own", level: "summary" }] : [];

const sourceLinkModelRow = (row: unknown) => {
  const { [MODEL]: _released, ...rest } = optionalObject(row) ?? {};
  return released(row) ? rest : { ...rest, external_ref: null, note: null };
};

/** Each object's level beside an affiliation row, for its pointers alone (`browserBody` and `modelRow` drop it). */
const LEVELS = "endpoint_access_levels";
const withoutLevels = (row: unknown) => {
  const { [LEVELS]: _levels, [MODEL]: _released, ...rest } = optionalObject(row) ?? {};
  return rest;
};

/**
 * The model path's mark on affiliation rows: released only when Knowledge's own relation read would serve its metadata
 * (`readableRelationRows`: both ends and the claim or object it was drawn from read in full, and the lineage the
 * relation carries readable) and the reader holds the relation through its own gate as the person alone
 * (`relationRootGrants`, where its delivery is pinned). A private claim the reader cannot read gives no role.
 */
async function affiliationModelBody(db: Queryable, reader: Reader, body: unknown) {
  const rows = items(body);
  const ids = rows.flatMap(row => typeof optionalObject(row)?.id === "string" ? [optionalObject(row)!.id as string] : []);
  if (!ids.length) return body;
  const releasedIds = await relationsReleased(db, reader, ids);
  const marked = rows.map(row => {
    const fields = optionalObject(row)!;
    return { ...fields, [MODEL]: releasedIds.has(fields.id as string) };
  });
  // Preserve newest-first ordering for visible dates, and place redacted dates with the visible null dates.
  const start = (row: unknown) => released(row) ? String(optionalObject(row)?.start_date ?? "") : "";
  return marked.sort((a, b) => start(b).localeCompare(start(a))
    || String(optionalObject(b)?.created_at).localeCompare(String(optionalObject(a)?.created_at))
    || String(optionalObject(a)?.id).localeCompare(String(optionalObject(b)?.id)));
}

/**
 * The Relations reads the browser and the personal Assistant share: the people and organizations recorded in one
 * Space as Space objects (`space_object`, its ACL, grants and level: `contentReadSql`), and what their owners recorded
 * about them (identities, notes, source links), each withheld below full level as the browser withholds it. A read records its B11 read as the
 * browser's does, except a card's redisplay of what it already recorded (`recordsReads`; a list card by each object
 * served in full, `recordsRowReads`). The model receives what an owner wrote only through
 * each object's own formal gate, pinned to the level and generation the reader holds (`ownGate`), so a demotion,
 * revocation or re-grant of the object stops a continued context (`personalSourceRelease`); a row it cannot be pinned
 * by reaches the model as the browser serves a summary-level one.
 */
export const relationPersonReads = {
  people: personReadEntry({
    id: "relations.people.list", resource: "space_object", url: "/api/v1/relations/people", deps,
    pointers: objectRowPointers, modelBody: objectModelBody, modelRow: objectModelRow,
    recordsRowReads: fullObjects,
    read: (service, identity, { query: q, redisplay, recordedRows }) =>
      service.listPeople(identity, { q: optionalString(q.q), ...parsePage(q) }, { record: !redisplay, recorded: recordedRows }),
  }),
  person: personReadEntry({
    id: "relations.people.get", resource: "space_object", url: "/api/v1/relations/people/:objectId", deps,
    pointers: objectRowPointers, modelBody: objectModelBody, modelRow: objectModelRow,
    recordsReads: body => optionalObject(body)?.effective_access_level === "full",
    read: (service, identity, { params, redisplay }) => service.getPerson(identity, objectId(params), { record: !redisplay }),
  }),
  organizations: personReadEntry({
    id: "relations.organizations.list", resource: "space_object", url: "/api/v1/relations/organizations", deps,
    pointers: objectRowPointers, modelBody: objectModelBody, modelRow: objectModelRow,
    recordsRowReads: fullObjects,
    read: (service, identity, { query: q, redisplay, recordedRows }) =>
      service.listOrganizations(identity, { q: optionalString(q.q), ...parsePage(q) }, { record: !redisplay, recorded: recordedRows }),
  }),
  organization: personReadEntry({
    id: "relations.organizations.get", resource: "space_object", url: "/api/v1/relations/organizations/:objectId", deps,
    pointers: objectRowPointers, modelBody: objectModelBody, modelRow: objectModelRow,
    recordsReads: body => optionalObject(body)?.effective_access_level === "full",
    read: (service, identity, { params, redisplay }) => service.getOrganization(identity, objectId(params), { record: !redisplay }),
  }),
  identities: personReadEntry({
    id: "relations.identities", resource: "space_object", url: "/api/v1/relations/:objectId/identities", deps,
    pointers: subResourcePointers, recordsReads: body => optionalObject(body)?.effective_access_level === "full",
    modelBody: subResourceModelBody, modelRow: subResourceModelRow("id_value"), browserBody: subResourceBody,
    read: (service, identity, { params, redisplay }) => service.readIdentities(identity, objectId(params), { record: !redisplay }),
  }),
  notes: personReadEntry({
    id: "relations.notes", resource: "space_object", url: "/api/v1/relations/:objectId/notes", deps,
    pointers: subResourcePointers, recordsReads: body => optionalObject(body)?.effective_access_level === "full",
    modelBody: subResourceModelBody, modelRow: subResourceModelRow("body"), browserBody: subResourceBody,
    read: (service, identity, { params, redisplay }) => service.readNotes(identity, objectId(params), { record: !redisplay }),
  }),
  sourceLinks: personReadEntry({
    id: "relations.source_links", resource: "space_object", url: "/api/v1/relations/:objectId/source-links", deps,
    pointers: sourceLinkPointers, sourceGates: sourceLinkGates, recordsReads: body => optionalObject(body)?.effective_access_level === "full",
    modelBody: subResourceModelBody, modelRow: sourceLinkModelRow, browserBody: subResourceBody,
    read: (service, identity, { params, redisplay }) => service.readSourceLinks(identity, objectId(params), { record: !redisplay }),
  }),
  /**
   * An affiliation is an `object_relation` between a person and an organization. Its role and title — what the
   * person's owner recorded about the tie — are served to the browser when both ends are read in full, and only then
   * are both ends read as content (as the browser's B11 read records them). The model receives the relation's
   * metadata (role, title, dates, how it was recorded) only when it is released (`affiliationModelBody`: the claim or
   * object it was drawn from read in full too), through the relation's and both ends' own gates; otherwise the row
   * gives the tie and both ends by id, each pinned through its own gate at summary level.
   */
  affiliations: personReadEntry({
    id: "relations.affiliations", resource: "object_relation", url: "/api/v1/relations/affiliations", deps,
    pointers: row => {
      const levels = optionalObject(optionalObject(row)?.[LEVELS]);
      if (!levels) return [null];
      const withheld = !released(row) || levels.person !== "full" || levels.organization !== "full";
      const relation = pointerAt("object_relation", row);
      // Withheld, the row still gives the tie and both ends' names: each pinned through its own gate at summary level
      // (the relation held while active and both ends pass theirs, `relationRootGrants`), so a revocation, re-grant,
      // deletion or the tie archived stops a continued context.
      return [
        givenOrSummary(withheld, relation),
        givenOrSummary(withheld, pointerAt("space_object", row, "person_object_id")),
        givenOrSummary(withheld, pointerAt("space_object", row, "organization_object_id")),
      ];
    },
    // Both ends of each row served in full are recorded once per card (`recordsRowReads`).
    recordsRowReads: body => (Array.isArray(body) ? body : []).flatMap(row => {
      const levels = optionalObject(optionalObject(row)?.[LEVELS]);
      return levels?.person === "full" && levels.organization === "full"
        ? [optionalObject(row)!.person_object_id, optionalObject(row)!.organization_object_id].filter((id): id is string => typeof id === "string") : [];
    }),
    modelBody: affiliationModelBody,
    modelRow: row => released(row) ? withoutLevels(row)
      : { ...withoutLevels(row), role: null, title: null, start_date: null, end_date: null, source: null },
    browserBody: body => Array.isArray(body) ? body.map(withoutLevels) : body,
    read: async (service, identity, { query: q, redisplay, recordedRows }) =>
      (await service.readAffiliations(identity, {
        personObjectId: optionalString(q.person_object_id),
        organizationObjectId: optionalString(q.organization_object_id),
      }, { record: !redisplay, recorded: recordedRows })).map(row => ({
        ...affiliationOut(row),
        [LEVELS]: { person: levelOf(row.person_access_level), organization: levelOf(row.organization_access_level) },
      })),
  }),
  /**
   * The people and organizations whose name matches, by name: what the reader may see of any of them at any level
   * (a name, its kind), so the browser records no B11 read and the model is given each by name alone, pinned through
   * its own gate at summary level as a summary-level list row is.
   */
  search: personReadEntry({
    id: "relations.search", resource: "space_object", url: "/api/v1/relations/search", deps,
    pointers: row => [givenOrSummary(true, pointerAt("space_object", row, "object_id"))],
    read: (service, identity, { query: q }) => {
      const term = optionalString(q.q);
      if (!term) throw new HttpError(422, "q is required");
      return service.search(identity, term, intQuery(q.limit, 20) ?? 20);
    },
  }),
};

/** The browser's level vocabulary: `full`, or `summary` for anything less. */
const levelOf = (level: unknown) => level === "full" ? "full" : "summary";

function objectId(params: PersonReadInput["params"]): string {
  const value = params.objectId;
  if (!value) throw new HttpError(422, "objectId is required");
  return value;
}
