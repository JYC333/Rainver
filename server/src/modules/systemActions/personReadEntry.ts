import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { PERSON_READ_CATALOG, type PersonReadId } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { sendRouteError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { resolveContentResourceType } from "../ontology/entities.js";
import type { RowPassage } from "./rowTextPassage.js";

/** The path params and query values exactly as the browser route receives them. */
export interface PersonReadInput {
  params: Record<string, string | undefined>;
  query: Record<string, string | undefined>;
  /**
   * The person's card showing again a result whose read was already recorded
   * (the conversation view re-reads on every refresh). A read that records
   * each read (`recordsReads`) records nothing for it; the card decides,
   * from its receipt, which display is the first successful one.
   */
  redisplay?: true;
  /**
   * For a read that records each row it serves (`recordsRowReads`), the card's
   * display that records the rows its receipts do not record yet: the rows
   * named here are not recorded again.
   */
  recordedRows?: ReadonlySet<string>;
  /**
   * A model page's scan (`releasablePage`) of a read that drops rows after its own `limit`/`offset` (a Run list's domain
   * gate, `listRuns`): the read reports how far it advanced among all rows, so the scan continues from there rather
   * than ending at a short page. `raw`: the rows it read before dropping any; `at`: each returned row's index among them.
   */
  scan?: ScanProgress;
  /**
   * A model page's scan (`releasablePage`) of an account read (`modelSpaces`): the Spaces whose rows the model may
   * receive now. The read returns rows of these Spaces alone, so rows of a Space whose switch is off are never scanned
   * and the page is chosen among the others as if those rows did not exist. The browser's read never sets it.
   */
  spaces?: readonly string[];
  /**
   * The personal Assistant's read for its model (the launch's read and its model page's scan, `releasablePage`), never
   * the browser's or the person's card: a read whose model copy must not rest on the Space's oversight at all (a Task's
   * evaluations, judged by the Task as the person alone before anything of it is queried) or must not leave a trace of
   * the person's own reading (a Reader document opened) reads so here.
   */
  model?: true;
  /**
   * The model read alone: what this entry's `prepareModelRead` did before the read's transaction opened (a Reader body
   * kept in a file, read outside any transaction and sealed). The read judges every gate again and may use nothing else.
   */
  prepared?: unknown;
}

/** What a model read's preparation may ask before it reads anything (`PersonReadEntry.prepareModelRead`). */
export interface ModelPreparationGates {
  /**
   * Whether a row of the read's Space carrying exactly these pointers, delivering its Source items through `gates`, would
   * be released to this launch's model now: judged by the delivery's own release (each object's own gate as the person
   * alone, its whole Source lineage to this destination) without its locks held past the statement, recording nothing.
   */
  released(pointers: readonly ReadPointer[], gates?: readonly DeliveredSourceGate[]): Promise<boolean>;
}

/** How far a read advanced among all its rows, before dropping any it does not return (`PersonReadInput.scan`). */
export interface ScanProgress { raw?: number; at?: number[] }

/**
 * Marks the model's copy of a row its `modelBody` left something of the person's card out of (a Task's work view
 * without a link or event the person sees): a symbol, so it is never serialized into what the model receives. The
 * delivery counts such rows for the receipt alone (`PersonReadEntry.modelNarrowed`), so the card never says the row was
 * given in full.
 */
export const MODEL_NARROWED: unique symbol = Symbol("model_narrowed");

/**
 * The rows of a list body as the model path annotates them (`PersonReadEntry.modelBody`): a bare array's elements, or
 * those of the model's own page of it (`{ items, ... }`, a releasable page) — null for any other body (one object).
 * One traversal for every annotation of a page that may come either way.
 */
export function modelBodyRows(body: unknown): unknown[] | null {
  if (Array.isArray(body)) return body;
  const items = body && typeof body === "object" ? (body as { items?: unknown }).items : undefined;
  return Array.isArray(items) ? items : null;
}

/**
 * One person read, shared by its browser route and the Web personal
 * Assistant. `read` is the route's whole body: parsing, the owning module's
 * access-checked query and its refusals (thrown `HttpError`). The route and the
 * Assistant differ only in where the identity and dependencies come from.
 */
/**
 * One managed object a released result carries, by its canonical content key
 * where it has one. `carriesContent: false` marks an object the row only names
 * (the claim an evidence row belongs to): it is attributed like any other,
 * but its Source lineage is not the row's.
 */
export interface ReadPointer {
  resource_type: string; id: string; carriesContent?: false;
  /**
   * The row gives the model none of this object's content — its id (and at most its state) alone, as a reduced
   * Proposal link names its writing Run (`referenceOnly`). It is attributed in the egress ledger and the members'
   * notice like any other pointer, but the content-read audits (the owner's Agent read log, B11 context injection)
   * do not count it as read.
   */
  contentRead?: false;
  /**
   * The row delivered this object through the object's own read gate (a Run listed by its Run ACL), not
   * another object's (a Plan's text through its source Task): the delivery is pinned to the level and grant
   * generation the reader holds on it, and a continuation judges it by them (`personalSourceRelease`). With
   * `contentRead: false` the row gave it at summary level there (`ownGatedSummary`), and it is pinned at that level.
   */
  ownGate?: true;
  /**
   * With `ownGate` and `contentRead: false`: the row gives this object's id alone — no name, state or text of it
   * (`ownGatedId`). It is pinned through its own gate at summary level as `ownGatedSummary` pins it, and what the row
   * gave was copied from none of the object's own record: an Activity's record is then no internal origin of it, so
   * only the other Sources it carries are judged by their gates (`personalSourceRelease`).
   */
  idOnly?: true;
  /**
   * An object the row's own content was derived from (an upstream Run whose output a Run's text drew on, a Decision
   * Case's source Thread): carried and attributed like the row's other content, but never the row's own root — a
   * notice of the row is announced by what was read, with this beside it as far as each recipient may read it
   * (`egressGroup`).
   */
  input?: true;
  /**
   * The read served the row only while the reader reads this Task at this level through the Task's own read gate,
   * though the row may carry none of its content: a Plan through its source Task and a Task's Runs through the Task
   * (`summary`), a Task's work history and the Tasks its events name (`full`). The release pins each Task a delivered
   * row was served through — this one at this level, a Task whose content the row gives at the level the reader holds —
   * with the reader's grant generation (`personalSourceRelease`'s `task_gates`), and a continuation judges it again
   * there. Read for Tasks alone.
   */
  gateLevel?: "full" | "summary";
}

/**
 * How a row delivered a Source item or a Project's Source item link: the read
 * gate it passed — the Library's subscription listing (`library`), the item's
 * own read (`item`), the item's own read as the person alone (`own`: no
 * oversight, and every internal origin its text was copied from read in full as
 * the person alone, each pinned to its generation), the Reader's document gate
 * as the person alone in full (`reader`: as `own`, but admitting a consent-listed
 * reader whether subscribed or not, as the Reader does — a Reader body alone,
 * `reader.documents.get`), or the Project's item list
 * (`project_link`; the link and the item it carries) — and the level of the body
 * it carried. A continuation judges the delivered object again by exactly that
 * gate and level.
 */
export interface DeliveredSourceGate {
  resource_type: "source_item" | "project_source_item_link";
  id: string;
  gate: "library" | "item" | "own" | "reader" | "project_link";
  level: "full" | "summary";
}

/** The same pointer, naming its object without carrying its content. */
export const namedOnly = (pointer: ReadPointer | null): ReadPointer | null => pointer && { ...pointer, carriesContent: false };

/** The same pointer, naming its object by reference alone: no content of it is given, so it is never audited as read. */
export const referenceOnly = (pointer: ReadPointer | null): ReadPointer | null =>
  pointer && { ...pointer, carriesContent: false, contentRead: false };

/** The same Task pointer, as the Task its read served the row through at `level` (`ReadPointer.gateLevel`). */
export const servedThrough = (level: "full" | "summary", pointer: ReadPointer | null): ReadPointer | null =>
  pointer && { ...pointer, gateLevel: level };

/** The same pointer, given through its object's own read gate: the delivery is pinned to the reader's level and generation there. */
export const ownGated = (pointer: ReadPointer | null): ReadPointer | null => pointer && { ...pointer, ownGate: true };

/**
 * The same pointer given at summary level through its object's own read gate: the row gives the model what that gate
 * serves at any level — an object's name, status and kind, or the fact that a relation ties two objects — and none of
 * what its owner wrote. It is attributed in the ledger and the notice like any other pointer, never counted as read
 * (`contentRead: false`), and its delivery is pinned to that gate at level `summary` with the reader's generation there
 * (`personalSourceRelease`): a revocation or re-grant, a deletion, archive or a relation ended stops a continued
 * context; a demotion to summary does not.
 */
export const ownGatedSummary = (pointer: ReadPointer | null): ReadPointer | null =>
  pointer && { ...pointer, ownGate: true, contentRead: false };

/**
 * The same pointer given by its id alone through its object's own read gate (`ReadPointer.idOnly`): pinned there at
 * summary level as `ownGatedSummary` pins it, never counted as read, and judged by the Sources it carries other than its
 * own record (a Relations source link's Activity).
 */
export const ownGatedId = (pointer: ReadPointer | null): ReadPointer | null =>
  pointer && { ...pointer, ownGate: true, contentRead: false, idOnly: true };

/**
 * The object a read's path names (the paper whose authors or citations are listed, the Run whose latest evaluation is
 * read): the read's gate, its continuation and its notice, but none of the row's content. It is pinned at summary level
 * through its own gate like `ownGatedSummary`, attributed in the ledger and named beside the row's root in the notice,
 * never counted as read, and lends the row no Source lineage (`carriesContent: false`): what the row gives is judged by
 * the objects it actually comes from.
 */
export const pathGated = (pointer: ReadPointer | null): ReadPointer | null =>
  pointer && { ...pointer, carriesContent: false, contentRead: false, ownGate: true };

/** The same pointer given through its own gate in full, or — what its owner wrote withheld — at summary level there. */
export const givenOrSummary = (withheld: boolean, pointer: ReadPointer | null): ReadPointer | null =>
  withheld ? ownGatedSummary(pointer) : ownGated(pointer);

/**
 * Judges each set of pointers as the delivery's release judges a row carrying exactly them — the Space, each object's own
 * gate as the person alone, its Source lineage to this model's destination — without delivering or recording anything:
 * true where such a row would be released. Given to `PersonReadEntry.modelBody` on the model path.
 */
export type ModelReleased = (pointerSets: ReadonlyArray<readonly ReadPointer[]>) => Promise<boolean[]>;

export interface PersonReadEntry<Deps = unknown, Identity extends { userId: string } = SpaceUserIdentity> {
  id: PersonReadId;
  /** What one returned row is, as an ontology entity type. */
  resource: string;
  /**
   * The objects one returned row (an element of a list result, or the whole
   * object) carries, read from the route's actual body: its own id and every
   * nested object whose content it includes (cards, attention items, steps).
   * These are the egress ledger pointers, the B11 keys and the owner's read
   * log. `null` when the row does not have the pointers its shape promises,
   * in which case nothing of the result is released. Defaults to the row's
   * own `id` as `resource`.
   */
  pointers?(row: unknown, input: PersonReadInput): Array<ReadPointer | null> | null;
  /**
   * The gate and body level of each Source item and Project Source item link
   * one returned row delivers, read from the route's actual body. An item a
   * row only cites (no body of it delivered) is judged by its lineage alone.
   */
  sourceGates?(row: unknown): DeliveredSourceGate[];
  /**
   * Arrays nested in an object result that the `limit` query pages (a list
   * result pages by `limit` itself), so a smaller page can replace one too
   * large for the model.
   */
  pagedArrays?: readonly string[];
  /**
   * The paged arrays, or a list result's rows, are returned oldest first after
   * the newest `limit` rows were taken (an Inquiry problem projection, a Room
   * transcript), so a smaller page at the same `offset` keeps their tail: the
   * size of a retried page is measured on that tail.
   */
  pagedKeepsNewest?: true;
  /**
   * A single object read whose body may be too large to give whole (a long Note): the model's query that reads it one
   * passage at a time instead (`query`, offered as `retry_with.query` with a `too_large` withholding), and the query keys
   * that already name a passage (`keys`), for which nothing is offered.
   */
  passageRetry?: { query: Readonly<Record<string, string>>; keys: readonly string[] };
  /**
   * A list read one of whose rows may be too large to give even alone (a long Agent reply, a long quote): the model reads
   * that row by its id (`idQuery`, honoured by the read on the model path and the person's card alone) one passage of its
   * text (`field`) at a time (`rowTextPassage`: `text_offset`, `text_limit`, `text_version`, refused with 409 once the
   * text changed). A page no smaller size of which fits, because its row that a page of one keeps does not, is withheld
   * `too_large` with that row offered this way (`retry_with.query`: its id and `text_offset=0`). A passage carries the
   * row's bounded `fields` alone beside its text, cut shorter where the whole result would not fit its budget as
   * serialized (`fittedRowPassages`), so every row can be read to its end however large its other fields are.
   */
  rowPassage?: RowPassage;
  /**
   * The read is the person's own activity (where they are in a document), not a Space's content: its model receives it
   * only from their Personal Space. From any other Space everything the read returned — a row, an empty body, a refusal —
   * is withheld whole as `personal_activity` before any Space gate is consulted (`entryDelivery`), so it never reaches a
   * Team's egress ledger or its members' notice, and the model learns nothing of it from how it was withheld. The
   * person's browser route and card are unchanged.
   */
  personalSpaceOnly?: true;
  /** The browser route's path; the catalog names it and the inventory test checks it. */
  url: string;
  /** Older spellings of the same route (a trailing slash), served by the same read. */
  aliases?: string[];
  cacheControl?: string;
  /** The read pages with a `limit` query, so a smaller page can replace one too large for the model. */
  limitQuery?: true;
  /** Off-page rows have their own model Source gates, so a partial page cannot release its total or cursor. */
  sourceGatedPage?: true;
  /**
   * The read is paged by a cursor naming the last row of a page by its `id`, passed back as this query parameter
   * (`after_thread_id`): the model's page is then chosen from the rows it may receive and continued by a sealed
   * `next_page_token`, offered only while the read may hold more (`entryDelivery`'s releasable page).
   */
  modelCursor?: { query: string };
  /**
   * The read returns a bare array paged by `limit` and `offset` queries (the Run lists, the Plan list), parsed as the
   * read parses them (`page`): the model's page is chosen from the rows it may receive as an offset page is, and given
   * as one (`{ items, limit, offset, next_page_token }`). The browser's body stays the bare array.
   */
  modelOffsetPage?: { page(query: Readonly<Record<string, string | undefined>>): { limit: number; offset: number } };
  /**
   * An account read that confines its rows to `PersonReadInput.spaces` when given: the model's page scans only the
   * Spaces whose switch is on, so rows of the others neither cost the scan nor shape the page.
   */
  modelSpaces?: true;
  /**
   * Each row is a link between a Task and an Inquiry Thread, which the browser serves only to a reader of the Thread's
   * content and the Task in full: the Task and Thread it links. A member notice of a released row announces it only to
   * a member who reads that whole link (`EgressGroup.association`); the row's Task pointer is served through the Task at
   * `full` (`servedThrough`).
   */
  taskInquiryLink?(row: unknown, input: PersonReadInput): { task: string; thread: string } | null;
  /**
   * The Task–Inquiry Thread links a row carries beside its own object (a Task's work view, `tasks.work`), or null when
   * one cannot be named. The model is given each only as a link read gives it — released while the reader reads that
   * whole link, pinned with its generation and judged again on every continuation — and a member notice announces each
   * as its own link group, the row's own group naming none of their Threads.
   */
  taskInquiryLinks?(row: unknown, input: PersonReadInput): Array<{ task: string; thread: string }> | null;
  /**
   * The row tells nothing but the links it carries (`taskInquiryLinks`; a Task's link event, `task.entity_linked`): a
   * member notice announces it only as those whole links, each group naming every pointer of the row, and has no group
   * of the row's own — a member who does not read a link is not told the row was given either.
   */
  linkOnly?(row: unknown): boolean;
  /**
   * For each `linkOnly` row, the link record (`task_entity_links` id) it records, read in the release's transaction, or
   * null when that record no longer links its ends. The row's notice names that record alone (`EgressAssociation.records`):
   * another record linking the same ends in another role neither keeps it shown once its own is removed nor counts it as
   * told. A row with none is announced to no one.
   */
  linkOnlyRecords?(db: Queryable, spaceId: string, input: PersonReadInput, rows: readonly unknown[]): Promise<ReadonlyArray<string | null>>;
  /**
   * The read records each successful read (a B11 detail read, a Memory access
   * trace and count) unless `redisplay` says it was already recorded. The
   * person's card records its first successful display once
   * (`readPersonalAccountResults`). A function says whether a successful
   * body recorded anything: a read that answers what the reader may not see
   * with an empty body records nothing, so its card's first display that
   * shows rows is the one recorded.
   */
  recordsReads?: true | ((body: unknown) => boolean);
  /**
   * The read records each row it serves on its own (a Project's Decision Cases, a B11 `list_read` of each Case served
   * in full): the rows a successful body recorded. The card keeps them on its receipt and records, at a display, only
   * the rows its receipts do not name yet (`recordedRows`), so a row served in full only since is recorded at its
   * first display, once, and a row already recorded is never recorded again (`readPersonalAccountResults`).
   */
  recordsRowReads?: (body: unknown) => string[];
  /**
   * Read-only dependencies over `db`; the route may build richer ones for the
   * same read. `config` is the server configuration the browser route runs
   * with, for reads whose body depends on it.
   */
  deps(db: Queryable, config?: ServerConfig): Deps;
  read(deps: Deps, identity: Identity, input: PersonReadInput): Promise<unknown>;
  /**
   * The page the model receives in place of the browser's, for a cursor-paged read whose rows have their own
   * Source gates (or an object read whose nested references each have their own, judged one by one: a linked Task
   * result's Artifacts): the same read and refusals, keeping only rows `releasable` admits (judged by this entry's
   * `pointers` and the model release), with a cursor naming the last of them, offered only when another
   * releasable row follows. A withheld row then neither drops the older rows' cursor nor is told of by one.
   * `skipped` counts the rows the browser would show in the range the page covers that it leaves out. A read whose
   * browser order depends on a field the model is not given for every row (a paper's publication date) may instead
   * return the same query's window in an order chosen by what the model is given, skipping none; its rows are then
   * judged as any page's. A read whose cursor would have to carry a position the model may not be told of (a place in
   * the browser's order, which counts rows left out) gives one first batch instead, with no cursor (Notes).
   */
  modelPage?(deps: Deps, identity: Identity, input: PersonReadInput,
    releasable: (rows: readonly unknown[]) => Promise<readonly boolean[]>): Promise<{
      page: unknown; skipped: number;
      /**
       * Of the `skipped` rows, those `releasable` judged and refused, whose own refusal says why on the receipt. Absent,
       * every row it refused is one of the page's. A page that judges rows past the person's own (a Task's history scan)
       * names them, so a refusal the card never shows does not explain the rows it does.
       */
      withheld?: readonly unknown[];
      /**
       * Why rows were left out that `releasable` did not refuse: an object the page cannot attribute, or a Task's event
       * the person sees only through the Space's oversight or naming a Task–Inquiry link no longer current
       * (`readDeliverableTaskHistory`). For the person's receipt alone.
       */
      reason?: "unverifiable_source" | "oversight_or_removed_link";
    }>;
  /**
   * The model's read of this entry is its `modelPage` alone: the launch judges the model's selector here before
   * anything is read (a refusal throws and reads nothing), and never runs the browser's `read` for it
   * (`ModuleReadScopes.account.model`). A refusal of the model page itself is given to the model as the browser's read
   * would have been (`entryDelivery`). The browser route and the person's card read as before.
   */
  modelSelector?(input: PersonReadInput): void;
  /**
   * The Assistant's model read alone, in the Space its selector reads (`identity.spaceId`: the Personal Space or a Team or
   * Household the launch admitted — the person's membership and that Space's model egress judged first): work no
   * transaction may hold, done before the read's snapshot opens (a Reader body kept in a file, read and sealed), never
   * for the browser or the card. It
   * gates nothing — the read judges every gate again inside the snapshot — and its result reaches `read` as
   * `PersonReadInput.prepared`; undefined prepares nothing. `db` is the read's own connection, before its transaction
   * opens. `gates.released`: whether a row carrying these pointers would be released to this launch's model now
   * (unlocked) — what is read only for a model that may receive it is read only then.
   */
  prepareModelRead?(db: Queryable, config: ServerConfig, identity: SpaceUserIdentity, input: PersonReadInput,
    gates: ModelPreparationGates): Promise<unknown>;
  /**
   * The model's pages of this read once read on by a sealed `cursor` query its browser route does not know (Notes,
   * before they became one first batch). A card of such a selector is not re-read: the browser would show its first
   * rows in place of the page the model asked for (`readPersonalAccountResults`).
   */
  retiredModelCursor?: true;
  /**
   * The rows `modelPage` leaves out are never told to the model: its result carries no count, reason or pointer of
   * them, so it reads the same as a page that never had them (the Knowledge items a count leaves out). The receipt
   * still records them as withheld, for the person's card alone.
   */
  skipsUntold?: true;
  /**
   * The copy of one released row the model receives, for a read whose browser rows carry what the model
   * channel neither releases nor attributes (a Run's contract snapshot, an id kept for attribution only).
   * `pointers`, `sourceGates` and the release judge the browser row; only this projection is delivered, and
   * the result's size is measured on it. Defaults to the row itself.
   */
  modelRow?(row: unknown, input: PersonReadInput): unknown;
  /**
   * Whether the model's copy of a delivered row (`modelRow`'s) leaves out what the person's card shows of it: a Plan
   * given as its own record alone (`text_withheld`), a Task's work view without a link or event (`MODEL_NARROWED`). The
   * receipt counts such rows (`model_delivery.narrowed`), so the card says what was given only in part; the model is
   * never told.
   */
  modelNarrowed?(modelRow: unknown): boolean;
  /**
   * The model path's step before the result is judged: the body with what only the model channel needs to
   * attribute it recorded on its rows (a Run row's input closure, `annotateRunModelInputs`), read as the
   * person over the same connection. `pointers`, `sourceGates` and `modelRow` read it; the browser route never
   * runs this, so its body is unchanged, and `modelRow` never delivers it. `released` judges what a row would carry
   * as the delivery's own release does (`ModelReleased`), so a reference the release would refuse is left out of its
   * row here (and the row given in part) rather than withholding the whole row there.
   */
  modelBody?(db: Queryable, identity: { spaceId: string; userId: string }, body: unknown, input: PersonReadInput, released?: ModelReleased): Promise<unknown>;
  /**
   * Why one row (as `modelBody` annotated it) may never reach the model, before any gate or release judges it: a Reader
   * annotation of a Source item whose quote no proven body version attributes (`unverifiable_source`). Only that row is
   * withheld — counted on the receipt with this reason, never attributed, ledgered or announced; the read's other rows
   * are judged as usual. The browser route never runs this.
   */
  modelRowWithheld?(row: unknown): "unverifiable_source" | null;
  /**
   * Whether one row its Space, own gates and whole Source release let through still cannot be given because the read
   * could not verify its content (a Reader body kept in a file the preparation could not read, or never read because a
   * gate was closed when it ran): withheld then as `unverifiable_source`, never delivered. Judged only after the release
   * (`entryDelivery`), so a row the release withholds is withheld for that reason whether or not its content was
   * readable: the model never learns of a file it may not receive.
   */
  modelRowUnverified?(row: unknown): boolean;
  /**
   * The refusal the model is given instead of one row whose every gate released it (`entryDelivery`): a Reader passage
   * continuing a `text_version` of a text that changed since (409). Judged only after the row's Space, its own gates,
   * its pointers and the whole Source release let it through, and before its dependencies are collected, so a refusal
   * says nothing the model could not have read, and nothing is delivered, ledgered, announced or logged as read. A row
   * any gate withholds is withheld as any other (never refused). The browser route never runs this.
   */
  modelRefusal?(row: unknown, input: PersonReadInput): { status: number; detail: string } | null;
  /**
   * The row as it stands when what it carries beyond its own record cannot reach this destination (a Run whose
   * text the release refuses: `source_not_released`): the same browser row reduced to what its own read gate
   * delivers (the Run's status and timing, its text withheld), judged again by `pointers` and the release on its
   * own. A row with no such reduction, or whose reduction is refused too, stays on the card.
   */
  modelWithoutBody?(row: unknown): unknown;
  /**
   * Set when `modelWithoutBody` reduces a row to its own record alone (pointers naming only the row's own object),
   * a projection proven safe whatever the row carried: a row whose carried content cannot be attributed
   * (`unverifiable_source`, an origin deleted since) is then judged again as that reduction, like one the release
   * refuses, instead of withholding the whole result. A reduction still unverifiable withholds the result as before.
   */
  reducesUnverifiable?: true;
  /**
   * The browser route's response from the read's body, when the body holds a
   * field only its attribution needs (`pointers`): the public DTO is sent
   * without it, so the route's wire contract does not change for it.
   * Defaults to the body itself.
   */
  browserBody?(body: unknown): unknown;
}

/** The canonical B11 key of an entity type (`inquiry_thread` is gated as `space_object`), or the type itself. */
export const canonicalResourceType = (type: string) => resolveContentResourceType(type) ?? type;

const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown) => typeof value === "string" && value.length > 0 ? value : null;

/** The pointer at `key` of a row, or null when the row has none. */
export function pointerAt(type: string, row: unknown, key = "id"): ReadPointer | null {
  const id = text(record(row)?.[key]);
  return id ? { resource_type: canonicalResourceType(type), id } : null;
}

/**
 * The pointer at `key` when the row names an object there; none when the field
 * is empty (null or absent). A value that is not an id cannot be attributed.
 */
export function optionalPointer(type: string, row: unknown, key: string): Array<ReadPointer | null> {
  const value = record(row)?.[key];
  return value === null || value === undefined ? [] : [pointerAt(type, row, key)];
}

/** Pointers of every element of the array at `key`; a single null when the row has no such array. */
export function pointersOf(type: string, row: unknown, key: string, idKey = "id"): Array<ReadPointer | null> {
  const items = record(row)?.[key];
  return Array.isArray(items) ? items.map(item => pointerAt(type, item, idKey)) : [null];
}

/** The Project a read is confined to by its path, as the read itself verified it. */
export const projectParam = (input: PersonReadInput): ReadPointer | null =>
  // Trimmed as the read's own `requiredString` resolves it, so one Project has one pointer.
  input.params.projectId?.trim() ? { resource_type: "project", id: input.params.projectId.trim() } : null;

/**
 * Every pointer of one row, or null when any expected pointer is missing:
 * a released row that cannot be attributed is never released.
 */
export function rowPointers(entry: PersonReadEntry<any>, row: unknown, input: PersonReadInput): ReadPointer[] | null {
  const found = entry.pointers ? entry.pointers(row, input) : [pointerAt(entry.resource, row)];
  if (!found || !found.length || found.some(pointer => pointer === null)) return null;
  return found as ReadPointer[];
}

export function personReadEntry<Deps, Identity extends { userId: string } = SpaceUserIdentity>(
  entry: PersonReadEntry<Deps, Identity>,
): PersonReadEntry<Deps, Identity> {
  const listed = PERSON_READ_CATALOG.find(item => item.id === entry.id);
  if (listed?.route !== `GET ${entry.url}`) throw new Error(`Person read ${entry.id} does not match its catalog route`);
  return entry;
}

/**
 * Registers the entry's browser route. The owning module supplies its own
 * identity resolution and dependencies so existing route seams stay in place;
 * `config.personRead` lets the route inventory see which reads are shared.
 */
export function registerPersonReadRoute<Deps, Identity extends { userId: string } = SpaceUserIdentity>(
  app: FastifyInstance,
  entry: PersonReadEntry<Deps, Identity>,
  resolve: (request: FastifyRequest, reply: FastifyReply) => Promise<Identity | null>,
  deps: () => Deps,
): void {
  for (const url of [entry.url, ...entry.aliases ?? []]) app.get(url, { config: { personRead: entry.id } }, async (request, reply) => {
    if (entry.cacheControl) reply.header("cache-control", entry.cacheControl);
    const identity = await resolve(request, reply);
    if (!identity) return reply;
    try {
      const result = await entry.read(deps(), identity, {
        params: request.params as PersonReadInput["params"],
        query: (request.query ?? {}) as PersonReadInput["query"],
      });
      return reply.send(entry.browserBody ? entry.browserBody(result) : result);
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });
}
