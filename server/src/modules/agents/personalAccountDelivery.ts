import type { ServerConfig } from "../../config.js";
import { PERSON_READ_CATALOG, type PersonalAccountReadResult } from "@rainver/protocol";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { listReadableSpaces } from "../access/readableSpaces.js";
import { personReads, readPersonEntry } from "../systemActions/personReads.js";
import { canonicalResourceType, MODEL_NARROWED, namedOnly, pointerAt, rowPointers, type DeliveredSourceGate, type ModelReleased, type PersonReadEntry, type ReadPointer } from "../systemActions/personReadEntry.js";
import { focusAreaModelObjects } from "../focusAreas/personReads.js";
import { READER_DOCUMENT_READS, readerPositionWithheld } from "../reader/modelReadPolicy.js";
import type { SourceVerdict } from "./sourceSpaceEgress.js";
import { activityModelHeld } from "../activity/personReads.js";
import type { ScanProgress } from "../systemActions/personReadEntry.js";
import { fittedRowPassages, rowTextPassage, rowTextRefusal, rowTextWindow, type RowTextWindow } from "../systemActions/rowTextPassage.js";
import { MODEL_PAGE_TOKEN_CHARS, MODEL_PAGE_TOKEN_QUERY, modelPageScope, openModelPage, sealModelPage, type ModelPagePosition } from "./personalModelPageToken.js";

/** Upper bound of one result's JSON in the model's context; a larger result is withheld, never cut. */
export const MAX_MODEL_RESULT_CHARS = 24_000;

/**
 * `personal_activity`: the person's own activity outside their Personal Space (`PersonReadEntry.personalSpaceOnly`);
 * `snapshot_position`: a reading position in a Source snapshot, never given to the model (`readerPositionWithheld`);
 * `outside_personal_space_and_source`: a notifications summary whose withheld alerts are both of other Spaces and of
 * the Personal Space, withheld by their own Activity gate or Source (`personalAlertDelivery`);
 * `oversight_or_removed_link`: a Task's history event the person sees only through the Space's oversight, or one naming
 * a Task–Inquiry link removed (or removed and made again) since, which the model's history never examines
 * (`readDeliverableTaskHistory`) — for the person's receipt alone, never told to the model.
 */
export type WithheldReason = NonNullable<SourceVerdict> | "outside_personal_space" | "unverifiable_source" | "source_not_released" | "too_large" | "personal_activity" | "snapshot_position"
  | "outside_personal_space_and_source" | "oversight_or_removed_link";

/** Why one source Space's rows may not reach the model, or null when they may. */
export type SourceGate = (spaceIds: readonly string[]) => Promise<Map<string, WithheldReason | null>>;

/**
 * Why each released row may not reach the model by the Source connections its
 * objects carry content of (`personalSourceRelease.ts`), or null when it may:
 * `unverifiable_source` when a pointed object's Source cannot be resolved,
 * `source_not_released` when a connection does not let this Run's Agent read
 * it or this Run's model destination receive it.
 */
export type SourceRelease = (
  /** `gates`: how the row delivers a Source item or link (`PersonReadEntry.sourceGates`), recorded with it. */
  rows: ReadonlyArray<{
    space: string; pointers: ReadPointer[]; gates?: readonly DeliveredSourceGate[];
    /**
     * The Task–Inquiry Thread links the row is or carries (`PersonReadEntry.taskInquiryLink`, `taskInquiryLinks`):
     * released only while the reader reads each whole link as the browser serves it, pinned with its generation and
     * judged again whenever the context is continued (`task_inquiry_links`).
     */
    links?: ReadonlyArray<{ task: string; thread: string }>;
  }>,
  /**
   * `collect`: these rows are delivered, so their Source dependencies are
   * recorded for the retained context. Without it the rows are only judged
   * (a page's candidates, its probe row), and nothing of them is recorded.
   */
  options?: { collect?: boolean },
) => Promise<Array<WithheldReason | null>>;

export type Delivery =
  | {
    delivered: true;
    result: unknown;
    /** Rows actually in `result`; the read log and receipt count exactly these. */
    count: number;
    /** Rows read for the person's card but not released, on this page. */
    withheld: number;
    withheldReason?: WithheldReason;
    /**
     * Of `count`, the rows whose model copy leaves out what the person's card shows of them (`PersonReadEntry.modelNarrowed`:
     * a Plan given as its own record alone, a Task's work view without a link or event): kept on the receipt for the
     * card, never told to the model.
     */
    narrowed?: number;
    /**
     * Of `withheld`, the rows left out without telling the model — those the entry's `modelPage` left out
     * (`skipsUntold`), and the Spaces and Projects an account summary withholds: kept on the receipt for the person's
     * card, never counted, explained or pointed to in the model's result.
     */
    untold?: number;
    /** Canonical pointers of the released rows and the objects nested in them, by source Space. */
    sources: Map<string, ReadPointer[]>;
    /**
     * The same pointers row by row, by source Space, with the row's own type
     * (`root`, the read's resource): what one released row holds together, so
     * a notice announces a row only to a member who may read the row itself.
     * Absent, each pointer is a row of its own.
     */
    rows?: Map<string, DeliveredRow[]>;
    /** Source Spaces whose rows were released, including an empty page: the model learned what they hold. */
    consulted?: string[];
    /**
     * The model was given the read's refusal (status and detail), not a page: its receipt says so, so a card never
     * reads it as an empty page whatever its re-read shows now.
     */
    refused?: true;
    /** A Notes search's Spaces whose Notes were given, with how many each (`notesSearchDelivery`), for its receipt. */
    modelSpaces?: Array<{ space_id: string; count: number }>;
    notesSearch?: NotesSearchCoverage;
  }
  | {
    delivered: false; reason: WithheldReason; retryLimit?: number; notesSearch?: NotesSearchCoverage;
    /** A single result too large to give whole, read instead one passage at a time from this query (`passageRetry`). */
    retryQuery?: Readonly<Record<string, string>>;
    /**
     * The source Spaces a withholding told the model something of, with the pointers of the rows it was judged on
     * (`notesSearchDelivery`'s `too_large` and offered `limit`, measured on the Spaces' actual batches; a row offered by its
     * id to be read in passages, `entryDelivery`'s `retryQuery`, judged and collected as a delivered row is), or `null` for
     * a Space whose rows no Source dependency can be stated for: recorded for the retained context and pinned as a
     * release's are (`consulted`), the `null` ones with unverifiable Source dependencies; never ledgered, announced or
     * logged as read — no row was given.
     */
    dependsOn?: Map<string, ReadPointer[] | null>;
  };

/**
 * One released row's pointers, with the row's own type (`root`) and, for a Task–Inquiry Thread link, the link it is
 * (`PersonReadEntry.taskInquiryLink`): its notice is shown only to a member who reads that whole link.
 */
export interface DeliveredRow { root: string; pointers: ReadPointer[]; association?: { task: string; thread: string; records?: string[] } }

/** What a Notes search covered (`notesSearchDelivery`), for its receipt alone: never given to the model. */
export interface NotesSearchCoverage {
  /** The Spaces it searched, in order: the first `NOTES_SEARCH_MAX_SPACES` candidates whose gate let them reach the model. */
  searched: string[];
  /** Candidates whose gate let them reach the model, left past that bound: a count for the person's card. */
  notSearched: number;
}

type EntryResult = Extract<PersonalAccountReadResult, { kind: "entry" }>;

/** The rows a result is made of and how to rebuild it from a subset. */
function rowsOf(value: unknown, position: readonly string[] = ["limit", "offset"]): { rows: unknown[]; list: boolean; rebuild(rows: unknown[], drop?: boolean): unknown } {
  if (Array.isArray(value)) return { rows: value, list: true, rebuild: rows => rows };
  const record = value as Record<string, unknown> | null;
  if (record && typeof record === "object" && Array.isArray(record.items)) {
    return {
      rows: record.items, list: true,
      // `drop` keeps only the page position: totals and cursors aggregate rows that were not released. A releasable
      // page's own continuation (`releasablePage`) names only rows the model may receive, so it is kept with it.
      rebuild: (rows, drop) => drop
        ? { items: rows, ...pick(record, [...position]) }
        : { ...record, items: rows },
    };
  }
  return {
    rows: record === null ? [] : [record], list: false,
    rebuild: rows => rows[0] ?? null,
  };
}

function pick(record: Record<string, unknown>, keys: string[]) {
  return Object.fromEntries(keys.filter(key => key in record).map(key => [key, record[key]]));
}

const rowSpace = (row: unknown) => {
  const space = row && typeof row === "object" ? (row as { space_id?: unknown }).space_id : undefined;
  return typeof space === "string" ? space : null;
};

const size = (value: unknown) => JSON.stringify(value).length;

/**
 * Rows of the read one call of a releasable page may examine (`releasablePage`), never more: a page that reaches it before
 * its end is given with a continuation (`next_page_token`) from where the scan stopped, never as the read's end.
 */
export const MODEL_PAGE_SCAN = 2_000;
/** Rows a releasable page reads at a time, unless its own page is larger (at most the browser's 200). */
const MODEL_PAGE_BATCH = 50;
/**
 * The Task–Inquiry Thread links a row of `entry` is or carries, for the release (`SourceRelease`'s `links`): the link a
 * link read's row is (`taskInquiryLink`), or those a row carries beside its own object (`taskInquiryLinks`, a Task's
 * work view); undefined for a row of another read, null for a row whose link cannot be named (it cannot be released).
 */
const linkOf = (entry: PersonReadEntry<unknown>, row: unknown, input: { params: Record<string, string>; query: Record<string, string> }) => {
  if (entry.taskInquiryLink) {
    const link = entry.taskInquiryLink(row, input);
    return link ? [link] : null;
  }
  return entry.taskInquiryLinks ? entry.taskInquiryLinks(row, input) : undefined;
};

/** A row's identity for counting the browser's page against the model's (`releasablePage`'s receipt count). */
const rowKey = (row: unknown) => {
  const id = row && typeof row === "object" ? (row as { id?: unknown }).id : undefined;
  return typeof id === "string" ? `id:${id}` : `row:${JSON.stringify(row)}`;
};

/**
 * The result as the model is given it: its request without the `page_token` it passed, which the model already holds
 * and whose echo would only take room from the page (`MAX_MODEL_RESULT_CHARS`).
 */
const withoutToken = <T extends { query?: Record<string, string> }>(result: T): T => {
  if (!result.query || !(MODEL_PAGE_TOKEN_QUERY in result.query)) return result;
  const { [MODEL_PAGE_TOKEN_QUERY]: _token, ...query } = result.query;
  return { ...result, query };
};

/** The refusal of a `page_token` this read cannot continue by: the model reads again without it. */
const TOKEN_REFUSED = "page_token is not a continuation of this read: read again without it, or pass the next_page_token of its previous page unchanged";

/**
 * How one entry result is paged, when its model page is chosen from the rows the model may receive: an offset page
 * (`limit`, and `offset` counted among releasable rows), a cursor page (`param`, the row id it reads after), or a page of
 * no rows (`limit` 0), which is given as such, whatever the read holds. `token`: the model's continuation, if any.
 */
type Paging =
  | { kind: "offset"; limit: number; offset: number; token?: string }
  | { kind: "cursor"; limit: number; param: string; after: string | undefined; token?: string }
  | { kind: "empty"; offset: number };

/**
 * The paging of a result whose model page is chosen from releasable rows (`releasablePage`): a list read paged by
 * `limit` whose body states its `limit` and `offset` (an offset page), a bare array paged by `limit` and `offset`
 * queries as the read parses them (`modelOffsetPage`), or one declaring the cursor it continues by (`modelCursor`). Not
 * a read with its own model page (`modelPage`), nor one that records each row it serves (`recordsRowReads`), which a scan
 * past its page would record. Only with the running server's configuration, which seals its continuation.
 */
function pagingOf(entry: PersonReadEntry<unknown>, result: EntryResult, config: ServerConfig | undefined): Paging | null {
  if (!config || !entry.limitQuery || entry.modelPage || entry.recordsRowReads || "error" in result) return null;
  const body = result.result as Record<string, unknown> | null;
  const token = result.query?.[MODEL_PAGE_TOKEN_QUERY]?.trim() || undefined;
  if (entry.modelOffsetPage && Array.isArray(body)) return { kind: "offset", ...entry.modelOffsetPage.page(result.query ?? {}), ...(token && { token }) };
  if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray(body.items)) return null;
  if (entry.modelCursor) {
    const after = result.query?.[entry.modelCursor.query];
    const asked = Number(result.query?.limit);
    // Without a `limit` the read's own page size: the rows it returned, all of them when no cursor follows.
    const limit = Number.isInteger(asked) && asked > 0 ? asked : Math.max(body.items.length, 1);
    return { kind: "cursor", limit, param: entry.modelCursor.query, after: after?.trim() || undefined, ...(token && { token }) };
  }
  if (typeof body.limit === "number" && typeof body.offset === "number" && Number.isInteger(body.limit) && Number.isInteger(body.offset)) {
    // A page of no rows asked for (`limit=0`): no row is read or judged, and nothing of what the read counts is given.
    if (body.limit === 0) return { kind: "empty", offset: body.offset };
    if (body.limit > 0) return { kind: "offset", limit: body.limit, offset: body.offset, ...(token && { token }) };
  }
  return null;
}

/**
 * The withholding an entry selector alone decides, whatever its read would return: the launch judges it before reading
 * (`personalAccountRead.ts`), so nothing of the document, its body or the person's position there is queried for the
 * model, and `entryDelivery` judges it again on any result. The person's card re-reads the selector as before.
 *
 * - `personal_activity`: the person's own activity read in any Space but their Personal Space — a row, an empty body or
 *   a refusal alike — so nothing of it is released, consulted, ledgered or announced there, and its withholding tells
 *   nothing (`PersonReadEntry.personalSpaceOnly`). Judged first, so a Team keeps this reason for a snapshot too.
 * - `snapshot_position`: a reading position, the Note kept for a document or its annotations (`READER_DOCUMENT_READS`)
 *   in a Source snapshot or a research report from the Personal Space, or such a document's text from any Space — a
 *   row, none or a refusal alike — so nothing of the document, its body or the Sources it copies is judged or told, and
 *   no empty list signals there is none (`readerPositionWithheld`).
 */
export function selectorWithheld(
  request: { read: EntryResult["read"]; space_id?: string | null; params?: Readonly<Record<string, string>> },
  personalSpaceId?: string,
): "personal_activity" | "snapshot_position" | null {
  const scope = PERSON_READ_CATALOG.find(item => item.id === request.read)!.scope;
  if (personReads()[request.read].personalSpaceOnly && (scope !== "space" || !personalSpaceId || request.space_id !== personalSpaceId)) {
    return "personal_activity";
  }
  if (READER_DOCUMENT_READS.has(request.read) && readerPositionWithheld(request)) return "snapshot_position";
  return null;
}

/**
 * What of one catalog read may return to the launch. The browser card shows
 * the whole result; the model receives only rows whose trusted source — the
 * server-mapped `space_id` of the row, or the request Space of a read that is
 * confined to it — passes `gate`, and only rows whose pointers the entry can
 * read from the route's body (`PersonReadEntry.pointers`): a released row
 * that cannot be attributed withholds the result. A row whose objects carry
 * content of a Source connection that does not release it to this Run's
 * model (`release`) stays on the card. Aggregates over rows that did not
 * pass (totals, cursors) are dropped. A result that does not fit is
 * withheld whole, with a smaller page size the model may ask for instead, so
 * no row is lost between pages.
 */
export async function entryDelivery(
  db: Queryable, userId: string, result: EntryResult, gate: SourceGate, release: SourceRelease,
  /** The running server's configuration, for an entry whose dependencies need it (`PersonReadEntry.deps`). */
  config?: ServerConfig,
  /** The person's Personal Space (the launch's own): the only one a `personalSpaceOnly` read is delivered from. */
  personalSpaceId?: string,
  /**
   * `unsized`: the caller judges the size of the whole it gives this result in (`notesSearchDelivery`), so this read is
   * not withheld for its own size here.
   */
  options: { unsized?: true; noteCandidates?: (ids: string[]) => Promise<Set<string>> } = {},
): Promise<Delivery> {
  const scope = PERSON_READ_CATALOG.find(item => item.id === result.read)!.scope;
  const entry = personReads()[result.read];
  const fixed = selectorWithheld(result, personalSpaceId);
  if (fixed) return { delivered: false, reason: fixed };
  const refusal = async (refusedResult: EntryResult): Promise<Delivery> => {
    // A refusal of a Space whose rows may not reach the model (its egress off, the person no longer a member) is
    // withheld like its rows, so whether an object exists there is not told by a 404 beside a withheld row.
    const refused = scope === "space" && refusedResult.space_id ? (await gate([refusedResult.space_id])).get(refusedResult.space_id) : null;
    if (refused) return { delivered: false, reason: refused };
    // A released refusal still tells the model about that Space (an object it names is not there): it is consulted,
    // as an empty page of it is, so a later change to that Space's release is seen before the Session resumes.
    return {
      delivered: true, result: withoutToken(refusedResult), count: 0, withheld: 0, sources: new Map(), refused: true,
      ...(scope === "space" && refusedResult.space_id ? { consulted: [refusedResult.space_id] } : {}),
    };
  };
  if ("error" in result) return refusal(result);
  // One row of a list read by its id, one passage of its text at a time (`PersonReadEntry.rowPassage`): validated as the
  // read validated it, so a malformed window was refused there already.
  let rowWindow: RowTextWindow | null = null;
  if (entry.rowPassage) {
    try {
      rowWindow = rowTextWindow(result.query ?? {}, entry.rowPassage.idQuery);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      const { result: _unread, ...request } = result;
      return refusal({ ...request, error: { status: error.statusCode, detail: error.message } });
    }
  }
  // A continuation (`page_token`) is given only by a releasable page (`pagingOf`): a read with its own model page, or none,
  // refuses one rather than give its first page as if it were the one continued. A row read by its id is no page: a token
  // left beside its id (merged from an offered `retry_with`) positions nothing and is ignored.
  const token = rowWindow ? undefined : result.query?.[MODEL_PAGE_TOKEN_QUERY]?.trim() || undefined;
  const refuseToken = () => {
    const { result: _unread, ...request } = result as Extract<EntryResult, { result: unknown }>;
    return refusal({ ...request, error: { status: 422, detail: TOKEN_REFUSED } });
  };
  if (token && (entry.modelPage || !entry.limitQuery || entry.recordsRowReads)) return refuseToken();
  const input = { params: { ...result.params }, query: { ...result.query } };
  const requestSpace = result.space_id!;
  // What a row of this Space would be released carrying exactly these pointers, judged as the delivery's release judges
  // it and recording nothing (`PersonReadEntry.modelBody`'s `released`).
  const judgeReleased: ModelReleased = async sets => sets.length
    ? (await release(sets.map(pointers => ({ space: requestSpace, pointers: [...pointers] })))).map(verdict => verdict === null) : [];
  if (result.read === "focus_areas.contents") {
    const refused = (await gate([requestSpace])).get(requestSpace);
    if (refused !== null) return { delivered: false, reason: refused ?? "outside_personal_space" };
    const objects = await focusAreaModelObjects(db, { spaceId: requestSpace, userId }, input, async candidates => {
      const verdicts = await release(candidates.map(({ id }) => ({
        space: requestSpace, pointers: [{ resource_type: "space_object", id }],
      })));
      return verdicts.map(verdict => verdict === null);
    });
    result = { ...result, result: { ...result.result as Record<string, unknown>, ...objects } };
  }
  // A page chosen by what the model may receive (`PersonReadEntry.modelPage`), each candidate judged by its own
  // pointers and the release; the rows it leaves out are counted as withheld.
  let skipped = 0, skippedReason: WithheldReason | undefined;
  if (entry.modelPage && scope === "space") {
    const refused = (await gate([requestSpace])).get(requestSpace);
    if (refused !== null) return { delivered: false, reason: refused ?? "outside_personal_space" };
    // Why each candidate was refused, by the candidate itself: the receipt says why of the rows the page left out alone.
    const refusals = new Map<unknown, WithheldReason>();
    const chosen = await entry.modelPage(entry.deps(db, config), { spaceId: requestSpace, userId }, input, async candidates => {
      const found = candidates.map(row => rowPointers(entry, row, input));
      // Choose the bounded first page *inside* the conversation scope.
      const eligible = result.read === 'notes.list' && options.noteCandidates
        ? await options.noteCandidates(found.flatMap(group => group?.map(pointer => pointer.id) ?? [])) : null;
      const links = candidates.map(row => linkOf(entry, row, input));
      const verdicts = await release(candidates.map((row, index) => ({
        space: requestSpace, pointers: found[index] ?? [], gates: entry.sourceGates?.(row) ?? [], ...(links[index] && { links: links[index] }),
      })));
      return verdicts.map((verdict, index) => {
        const reason = found[index] === null || links[index] === null || (eligible && !found[index]?.every(p => eligible.has(p.id))) ? "unverifiable_source" : verdict;
        if (reason) refusals.set(candidates[index], reason);
        return reason === null;
      });
    }).catch((error: unknown) => {
      // An entry whose browser read the launch did not run (`modelSelector`): its page refuses the query (a limit, a
      // folder it cannot find) as that read would have, and the model is given that refusal.
      if (entry.modelSelector && error instanceof HttpError && error.statusCode < 500) {
        return { error: { status: error.statusCode, detail: error.message } } as const;
      }
      throw error;
    });
    if ("error" in chosen) {
      const { result: _unread, ...request } = result;
      return refusal({ ...request, error: chosen.error });
    }
    skipped = chosen.skipped;
    // A refusal of a row the page left out first (`withheld`: those of the person's own page it judged; absent, every
    // candidate is the page's), else the page's own reason; a refusal of a row past the person's page explains nothing.
    if (skipped > 0) {
      skippedReason = (chosen.withheld ? chosen.withheld.map(row => refusals.get(row)) : [...refusals.values()])
        .find((reason): reason is WithheldReason => !!reason) ?? chosen.reason;
    }
    result = { ...result, result: chosen.page };
  }
  // A paged list's model page, chosen from the rows the model may receive (`releasablePage`): its offset counts only
  // such rows and its cursor names the last row given, each offered only while another such row follows, so neither the
  // number of rows left out nor where they were is told by a page's position, size, fields or continuation. Its body
  // is always that page alone, whether or not any row was left out: no total, revision or other field of the browser's.
  const paging = pagingOf(entry, result, config);
  // A page this read does not give as a releasable one has no continuation to open.
  if (token && !paging) return refuseToken();
  let position: string[] | undefined;
  // The Spaces an account read confined to them (`modelSpaces`) scanned for its releasable page: those it consulted.
  let scanned: string[] | undefined;
  if (paging?.kind === "empty") {
    // A page of no rows continues nothing, but a token passed with it is still one of this read's own.
    if (token && !(await openModelPage(config!, modelPageScope(userId, result, ["offset"]), token))) return refuseToken();
    position = ["limit", "offset"];
    result = { ...result, result: { items: [], limit: 0, offset: paging.offset } };
  } else if (paging && (scope !== "space" || (await gate([requestSpace])).get(requestSpace) === null)) {
    // An account read that confines itself to given Spaces (`modelSpaces`) is scanned over the Spaces whose rows the
    // model may receive now, so rows of a Space whose switch is off are never read past; its continuation is bound to
    // that set, and a changed set refuses it (the model reads again from the start).
    const spaces = scope === "account" && entry.modelSpaces ? await (async () => {
      const readable = (await listReadableSpaces(db, userId)).map(space => space.id);
      const open = await gate(readable);
      // Why the browser's rows of the other Spaces were left out of the page read by its selector, for the receipt
      // alone: the scan never reads them. A continuation counts only the rows its own scan passed over, none of which
      // is of those Spaces, so their reason is not its own.
      if (!paging.token) {
        for (const row of rowsOf(result.result).rows) {
          const space = rowSpace(row);
          if (space && open.get(space)) skippedReason ??= open.get(space)!;
        }
      }
      return readable.filter(space => open.get(space) === null).sort();
    })() : undefined;
    // Where the page starts: the model's continuation, opened only for this person, read and selector; else the read's
    // start (an offset page passing over `offset` releasable rows) or the model's own cursor.
    const pageScope = modelPageScope(userId, result, paging.kind === "offset" ? ["offset"] : [paging.param], spaces);
    const start: ModelPagePosition | null = paging.token ? await openModelPage(config!, pageScope, paging.token)
      : paging.kind === "offset" ? { raw: 0, skip: paging.offset, taken: paging.offset } : { raw: paging.after ?? null, skip: 0, taken: 0 };
    if (!start) return refuseToken();
    // What only the model channel needs to attribute a candidate (a Run's input closure), on a copy: the page keeps the
    // browser's rows, annotated again below as any page's are.
    const annotate = async (body: unknown) => entry.modelBody && scope === "space"
      ? entry.modelBody(db, { spaceId: requestSpace, userId }, JSON.parse(JSON.stringify(body ?? null)), input, judgeReleased) : body;
    const chosen = await releasablePage(db, userId, result, paging, start, { config, spaces }, annotate, async candidates => {
      // Each candidate judged as a delivered row is below: its Space's gate, its pointers and the release, or as
      // its own record alone (`modelWithoutBody`) where that is what would be given.
      const sources = candidates.map(row => scope === "account" ? rowSpace(row) : (rowSpace(row) ?? requestSpace) === requestSpace ? requestSpace : null);
      const open = await gate([...new Set(sources.filter((space): space is string => !!space))]);
      const judge = async (rows: readonly unknown[], indexes: readonly number[]) => {
        const found = indexes.map(index => rowPointers(entry, rows[index], input));
        const links = indexes.map(index => linkOf(entry, rows[index], input));
        const verdicts = await release(indexes.map((index, at) => ({
          space: sources[index]!, pointers: found[at] ?? [], gates: entry.sourceGates?.(rows[index]) ?? [], ...(links[at] && { links: links[at] }),
        })));
        return verdicts.map((verdict, at) => found[at] === null || links[at] === null ? "unverifiable_source" as const : verdict);
      };
      // A row the entry withholds on its own (`modelRowWithheld`) is passed over with its reason, never judged.
      const ownReasons = candidates.map(row => entry.modelRowWithheld?.(row) ?? null);
      // A row that cannot be attributed (no Space of its own, or no pointers even as its own record) is never paged
      // past: the read keeps its whole-result judgement below, which withholds it (`unverifiable_source`).
      if (sources.some(space => !space)) return null;
      const judged = candidates.flatMap((_, index) => open.get(sources[index]!) === null && !ownReasons[index] ? [index] : []);
      // Why rows were left out, for the receipt alone: a closed Space's reason first, else the entry's own, else the release's.
      for (const [index, space] of sources.entries()) {
        if (!judged.includes(index)) skippedReason ??= open.get(space!) ?? ownReasons[index] ?? "outside_personal_space";
      }
      const verdicts = await judge(candidates, judged);
      const admitted = candidates.map(() => false);
      const again: number[] = [];
      judged.forEach((index, at) => {
        if (verdicts[at] === null) admitted[index] = true;
        else skippedReason ??= verdicts[at]!;
        if (verdicts[at] !== null && entry.modelWithoutBody && (verdicts[at] === "source_not_released"
          || (entry.reducesUnverifiable && verdicts[at] === "unverifiable_source"))) again.push(index);
      });
      const unverifiable = new Set(judged.filter((_, at) => verdicts[at] === "unverifiable_source"));
      if (again.length) {
        const reduced = candidates.map(row => row);
        for (const index of again) reduced[index] = entry.modelWithoutBody!(candidates[index]);
        (await judge(reduced, again)).forEach((verdict, at) => {
          if (verdict === null) { admitted[again[at]!] = true; unverifiable.delete(again[at]!); }
          else if (verdict === "unverifiable_source") unverifiable.add(again[at]!);
          else unverifiable.delete(again[at]!);
        });
      }
      return unverifiable.size ? null : admitted;
    });
    if (chosen === null) {
      // Abandoned for an unattributable row: the browser's page is judged whole below, as before — but a continuation
      // is not that page, and is given nothing.
      if (paging.token) return { delivered: false, reason: "unverifiable_source" };
    } else if ("error" in chosen) {
      const { result: _unread, ...request } = result;
      return refusal({ ...request, error: chosen.error });
    } else {
      skipped = chosen.skipped;
      position = chosen.position;
      scanned = spaces;
      const next = chosen.next && await sealModelPage(config!, pageScope, chosen.next);
      result = { ...result, result: { ...chosen.page as Record<string, unknown>, ...(next && { next_page_token: next }) } };
    }
  }
  // What only the model channel needs to attribute the rows (a Run's input closure), read before they are judged.
  if (entry.modelBody && scope === "space") result = { ...result, result: await entry.modelBody(db, { spaceId: requestSpace, userId }, result.result, input, judgeReleased) };
  const { rows, list, rebuild } = rowsOf(result.result, position);
  const sourceOf = (row: unknown) => scope === "account" ? rowSpace(row) : requestSpace;
  // A row of a Space-confined read that names another Space, or a row of an
  // account read that names none, cannot be attributed; nothing is released.
  if (rows.some(row => scope === "account" ? !rowSpace(row) : (rowSpace(row) ?? requestSpace) !== requestSpace)) {
    return { delivered: false, reason: "unverifiable_source" };
  }
  // The Spaces whose rows the result could hold: of an account read's releasable page confined to the open Spaces
  // (`modelSpaces`), the Spaces it scanned — what an empty or last page of it tells the model — else every Space the
  // person reads.
  const contributing = scope !== "account" ? [requestSpace]
    : scanned ?? (await listReadableSpaces(db, userId)).map(space => space.id);
  const rowSources = rows.map(row => sourceOf(row)!);
  const gates = await gate([...new Set([...contributing, ...rowSources])]);
  const spaceOpen = rows.flatMap((row, index) => gates.get(rowSources[index]!) === null ? [row] : []);
  // A row the entry withholds on its own (`modelRowWithheld`: a quote no proven version attributes) is never judged,
  // attributed or announced: it stays on the card, counted with its reason.
  const rowReasons = spaceOpen.map(row => entry.modelRowWithheld?.(row) ?? null);
  const spaceReleased = spaceOpen.filter((_, index) => !rowReasons[index]);
  // The reason is that of the Spaces whose rows were actually withheld, else of a row the entry withheld.
  const spaceReason = rowSources.map(space => gates.get(space)).find((reason): reason is WithheldReason => !!reason)
    ?? rowReasons.find((reason): reason is "unverifiable_source" => !!reason);
  if (!list && !spaceReleased.length && rows.length) return { delivered: false, reason: gates.get(requestSpace) ?? spaceReason ?? "outside_personal_space" };
  if (scope === "space" && gates.get(requestSpace) !== null) return { delivered: false, reason: gates.get(requestSpace)! };
  const spacePointers = spaceReleased.map(row => rowPointers(entry, row, input));
  if (spacePointers.some(found => found === null)) return { delivered: false, reason: "unverifiable_source" };
  // Each row's Source connections, by the objects it carries: an object whose Source cannot be resolved withholds the result.
  // Judged with the gates each row delivers its Source items through (`sourceGates`), as its delivery below is.
  const spaceLinks = spaceReleased.map(row => linkOf(entry, row, input));
  // A link row that cannot name its link cannot be released as one: nothing is released.
  if (spaceLinks.includes(null)) return { delivered: false, reason: "unverifiable_source" };
  const verdicts = await release(spaceReleased.map((row, index) => ({
    space: sourceOf(row)!, pointers: spacePointers[index]!, gates: entry.sourceGates?.(row) ?? [], ...(spaceLinks[index] && { links: spaceLinks[index] }),
  })));
  // An unverifiable row withholds the whole result, unless the entry's reduction is its own record alone
  // (`reducesUnverifiable`): then that row alone is judged again as the reduction below.
  if (verdicts.includes("unverifiable_source") && !entry.reducesUnverifiable) return { delivered: false, reason: "unverifiable_source" };
  // A row whose carried content this destination may not receive is offered as its own record alone
  // (`modelWithoutBody`), judged again on its own pointers; it is delivered only when that is released.
  const reducible = entry.modelWithoutBody ? spaceReleased.flatMap((_, index) => verdicts[index] === "source_not_released"
    || (entry.reducesUnverifiable && verdicts[index] === "unverifiable_source") ? [index] : []) : [];
  if (reducible.length) {
    const reduced = reducible.map(index => entry.modelWithoutBody!(spaceReleased[index]));
    const reducedPointers = reduced.map(row => rowPointers(entry, row, input));
    if (reducedPointers.every(found => found !== null)) {
      const again = await release(reduced.map((row, index) => ({
        space: sourceOf(row)!, pointers: reducedPointers[index]!, gates: entry.sourceGates?.(row) ?? [], ...(spaceLinks[reducible[index]!] && { links: spaceLinks[reducible[index]!]! }),
      })));
      reducible.forEach((index, at) => {
        if (again[at] !== null) return;
        spaceReleased[index] = reduced[at];
        spacePointers[index] = reducedPointers[at]!;
        verdicts[index] = null;
      });
    }
  }
  // A row every gate let through whose content the read could not verify (`modelRowUnverified`), only now.
  if (entry.modelRowUnverified) spaceReleased.forEach((row, index) => {
    if (verdicts[index] === null && entry.modelRowUnverified!(row)) verdicts[index] = "unverifiable_source";
  });
  if (verdicts.includes("unverifiable_source")) return { delivered: false, reason: "unverifiable_source" };
  const released = spaceReleased.filter((_, index) => verdicts[index] === null);
  const pointers = spacePointers.filter((_, index) => verdicts[index] === null);
  const links = spaceLinks.filter((_, index) => verdicts[index] === null);
  const sourceReason = verdicts.find((reason): reason is WithheldReason => !!reason);
  const withheldReason = spaceReason ?? sourceReason;
  if (!list && !released.length && rows.length) return { delivered: false, reason: withheldReason ?? "outside_personal_space" };
  // A released single row the entry refuses for the model (`modelRefusal`: a passage of a text changed since): told only
  // now that every gate let the row through, and before anything is collected, delivered or recorded.
  // So is one row of a list read by its id whose text changed since the passage the model reads on from (`rowTextRefusal`).
  const refused = released.length !== 1 ? null
    : !list ? entry.modelRefusal?.(released[0], input) ?? null
      : rowWindow ? rowTextRefusal(released[0], entry.rowPassage!.field, rowWindow) : null;
  if (refused) {
    const { result: _unread, ...request } = result as Extract<EntryResult, { result: unknown }>;
    return refusal({ ...request, error: refused });
  }
  const spaces = [...new Set([...contributing, ...rowSources])];
  const page = result.result as { total?: unknown } | null;
  // Every row the read can count would be released too: every page row released and every Space that can contribute
  // open (an account read's are all the Spaces the person reads, `contributing`, so one closed Space drops it). The model
  // then learned what those Spaces hold (`consulted`).
  const allReleased = released.length === rows.length && spaces.every(space => gates.get(space) === null);
  // A total or cursor aggregates rows outside the page, so it is kept only when every row it can count would be
  // released too, and — for an entry whose off-page rows have their own Source gates (`sourceGatedPage`) — this page
  // covers every match; a cursor without a total cannot prove that. A releasable page (`position`) never carries one.
  const aggregateReleased = !position && allReleased && (!entry.sourceGatedPage || page?.total === rows.length);
  // What the model receives of each released row (`PersonReadEntry.modelRow`); everything above judged the browser row.
  const shaped = entry.modelRow ? released.map(row => entry.modelRow!(row, input)) : released;
  const projectedOf = (rows: unknown[]): EntryResult => withoutToken({ ...result, result: rebuild(rows, !aggregateReleased) });
  // One row read by its id: its bounded fields and the passage of its text asked for, cut shorter where the whole result
  // as serialized would not fit its budget (`fittedRowPassages`); none fits, it is withheld below as too large.
  const modelRows = !rowWindow ? shaped
    : fittedRowPassages(shaped, entry.rowPassage!, rowWindow, rows => !!options.unsized || size(projectedOf(rows)) <= MAX_MODEL_RESULT_CHARS)
      ?? shaped.map(row => rowTextPassage(row, entry.rowPassage!, rowWindow!));
  const projected = projectedOf(modelRows);
  const narrowed = modelRows.filter(row => !!entry.modelNarrowed?.(row)
    || (!!rowWindow && !!row && typeof row === "object" && !!(row as Record<symbol, unknown>)[MODEL_NARROWED])).length;
  if (!options.unsized && size(projected) > MAX_MODEL_RESULT_CHARS) {
    // One object read whole that is too large (a long Note): offered as passages, unless it was already read as one.
    const passage = entry.passageRetry && !list && !entry.passageRetry.keys.some(key => result.query?.[key] !== undefined) ? entry.passageRetry.query : null;
    if (passage) return { delivered: false, reason: "too_large", retryQuery: passage };
    const smaller = retry(entry, projected, modelRows, list, rebuild, !aggregateReleased, !!position);
    if (smaller.retryLimit) return { delivered: false, reason: "too_large", ...smaller };
    // No smaller page fits, because the row a page of one keeps (its newest, for a read that keeps them at the tail) does
    // not fit alone: that row is offered by its id, to be read one passage of its text at a time (`rowPassage`).
    const index = entry.rowPassage && list && !rowWindow && modelRows.length ? (entry.pagedKeepsNewest ? modelRows.length - 1 : 0) : -1;
    const alone = index >= 0 ? modelRows[index] : undefined;
    const id = alone && typeof alone === "object" ? (alone as { id?: unknown }).id : undefined;
    if (typeof id !== "string" || !id) return { delivered: false, reason: "too_large" };
    // The offer tells the model that row's id, though none of its text: that row is judged again in the same snapshot and
    // under the same locks as a delivered one, and its Source dependencies are collected (`collect`) and recorded for the
    // retained context (`dependsOn`), so its chat archived, its own gate revoked or its Source's release turned off stops
    // a context holding the offer at the queue, the bind and history. Nothing is given, so nothing is ledgered, announced
    // or logged as read, and the receipt and result keep the withholding's contract.
    const space = sourceOf(released[index])!;
    const [verdict] = await release([{
      space, pointers: pointers[index]!, gates: entry.sourceGates?.(released[index]) ?? [], ...(links[index] && { links: links[index] }),
    }], { collect: true });
    if (verdict !== null) return { delivered: false, reason: "unverifiable_source" };
    return { delivered: false, reason: "too_large", retryQuery: { [entry.rowPassage!.idQuery]: id, text_offset: "0" },
      dependsOn: new Map([[space, [...pointers[index]!]]]) };
  }
  // Delivered: only now are the released rows' Source dependencies recorded, judged again in the same
  // snapshot and under the same locks (a different verdict cannot be attributed, so nothing is released).
  if (released.length) {
    const delivered = await release(released.map((row, index) => ({
      space: sourceOf(row)!, pointers: pointers[index]!, gates: entry.sourceGates?.(row) ?? [], ...(links[index] && { links: links[index] }),
    })), { collect: true });
    if (delivered.some(verdict => verdict !== null)) return { delivered: false, reason: "unverifiable_source" };
  }
  const sources = new Map<string, ReadPointer[]>();
  const rowGroups = new Map<string, DeliveredRow[]>();
  const root = canonicalResourceType(entry.resource);
  // The link record each row telling nothing but its link records (`linkOnlyRecords`), read under the release's locks:
  // its notice names that record alone.
  const linkOnly = released.map((row, index) => !!entry.linkOnly?.(row) && !!links[index]?.length);
  const onlyRecords = linkOnly.some(Boolean) && entry.linkOnlyRecords
    ? await entry.linkOnlyRecords(db, requestSpace, input, released) : released.map(() => null);
  for (const [index, row] of released.entries()) {
    const space = sourceOf(row)!;
    sources.set(space, [...sources.get(space) ?? [], ...pointers[index]!]);
    const groups: DeliveredRow[] = [];
    if (entry.taskInquiryLink) {
      // The link the row is (judged above), announced as one.
      groups.push({ root, pointers: pointers[index]!, ...(links[index]?.[0] && { association: links[index]![0]! }) });
    } else {
      // The links a row carries beside its own object (a Task's work view): each announced as its own link group — its
      // Task and Thread, shown only to a member who reads that whole link — and the row's own group without their
      // Threads, so a member who does not read a link is told neither it nor its Thread by the row.
      const carried = links[index] ?? [];
      const threads = new Set(carried.map(link => link.thread));
      // A row that tells nothing but its links (`linkOnly`, a Task's link event) is announced only as each whole link,
      // with every pointer it names: no group of its own tells a member who does not read the link that it was given.
      // Named by the link record it records (`linkOnlyRecords`), it is that one link's alone: one it cannot name is not
      // announced.
      if (linkOnly[index]) {
        const record = onlyRecords[index];
        if (record && carried.length === 1) groups.push({ root: "task", association: { ...carried[0]!, records: [record] }, pointers: pointers[index]! });
      } else {
        groups.push({ root, pointers: pointers[index]!.filter(pointer => canonicalResourceType(pointer.resource_type) !== "space_object" || !threads.has(pointer.id)) });
        for (const link of carried) {
          groups.push({
            root: "task", association: link,
            pointers: [namedOnly(pointerAt("task", { id: link.task }))!, namedOnly(pointerAt("space_object", { id: link.thread }))!],
          });
        }
      }
    }
    rowGroups.set(space, [...rowGroups.get(space) ?? [], ...groups]);
  }
  const withheld = rows.length - released.length + skipped;
  return {
    delivered: true, result: projected, count: released.length, withheld, sources, rows: rowGroups,
    ...(narrowed > 0 && { narrowed }),
    consulted: allReleased && (aggregateReleased || position) ? spaces : scope === "space" ? [requestSpace] : [],
    ...(withheld > 0 && { withheldReason: withheldReason ?? skippedReason ?? "outside_personal_space" }),
    ...(entry.skipsUntold && skipped > 0 && { untold: skipped }),
  };
}

/**
 * The model's page of a paged list (`pagingOf`), chosen from the rows it may receive: the same read, as the person, batch
 * by batch from `start` — the read's start or the model's own cursor, or where its previous page stopped (`page_token`)
 * — each row judged by `admits` as a delivered row is. An offset page passes over `skip` releasable rows first (the
 * model's `offset`, counted among releasable rows alone) and states the offset it starts at; a cursor page states none.
 * Either holds `limit` releasable rows and continues (`next`, sealed by the caller as `next_page_token`) from the first
 * releasable row past it, or, when one call has examined `MODEL_PAGE_SCAN` rows of the read before it found one, from
 * where the scan stopped: a page may then hold fewer rows than its limit, never told as the read's end. It ends with no
 * continuation only at the read's own end. A read that drops rows after its own page (a Run list's domain gate) reports
 * how far it advanced (`ScanProgress`), so a dropped row neither ends a page early nor shifts where the next starts.
 * The page is always this body alone, whether or not a row was left out — never the browser's own body, its total or
 * other fields — so a withheld row changes neither a value nor which fields the model is given; only its rows' own
 * positions among the releasable ones, and the token, which the model can neither read nor move. `skipped` counts, for
 * the person's card alone, what the model's page left out: of a page read by its selector, the rows of the browser's own
 * page for it (what the card shows); of a continuation (`page_token`), which the card does not re-read, every row this
 * call's scan passed over, so each is counted once across the pages. The model is never told it. `spaces`: an account
 * read's scan is confined to them (`PersonReadInput.spaces`). The scans record no read (`redisplay`). A read refused
 * while scanning is given as that refusal.
 */
async function releasablePage(
  db: Queryable, userId: string, result: EntryResult, paging: Exclude<Paging, { kind: "empty" }>, start: ModelPagePosition,
  { config, spaces }: { config: ServerConfig | undefined; spaces?: readonly string[] },
  annotate: (body: unknown) => Promise<unknown>, admits: (rows: unknown[]) => Promise<boolean[] | null>,
): Promise<{ page: unknown; skipped: number; position: string[]; next?: ModelPagePosition } | { error: { status: number; detail: string } } | null> {
  const { result: browser, ...request } = result as Extract<EntryResult, { result: unknown }>;
  let size = Math.min(200, Math.max(paging.limit, MODEL_PAGE_BATCH));
  const items: unknown[] = [];
  let raw = start.raw, skip = start.skip, scanned = 0, passed = 0;
  let next: ModelPagePosition | undefined;
  scan: for (;;) {
    // Never past the bound: the last batch reads only what remains of it.
    const want = Math.min(size, MODEL_PAGE_SCAN - scanned);
    const { [MODEL_PAGE_TOKEN_QUERY]: _token, ...query }: Record<string, string> = { ...request.query, limit: String(want) };
    if (paging.kind === "offset") query.offset = String(raw ?? 0);
    else if (raw !== null) query[paging.param] = String(raw);
    else delete query[paging.param];
    const progress: ScanProgress = {};
    // The model's own read (`PersonReadInput.model`), as the launch's was: never one widened past it.
    const read = await readPersonEntry(db, userId, { ...request, query }, config, { redisplay: true, model: true, scan: progress, ...(spaces && { spaces }) });
    if ("error" in read) {
      // A read whose own page bound is below the batch: read at the page's own size, which it served.
      if (want > paging.limit && read.error.status === 422) { size = paging.limit; continue; }
      return { error: read.error };
    }
    const rows = rowsOf(read.result).rows;
    // Judged as annotated for the model, row by row in the same order; the browser's row is what the page keeps.
    const admitted = await admits(rowsOf(await annotate(read.result)).rows);
    // A row the release cannot attribute: no page is chosen past it (`admits`).
    if (!admitted) return null;
    // Where the row at `index` starts the read: its offset, or the id of the row read before it.
    const before = (index: number): number | string | null => paging.kind === "offset"
      ? (raw as number ?? 0) + (progress.at?.[index] ?? index)
      : index > 0 ? String((rows[index - 1] as { id?: unknown } | null)?.id ?? "") || null : raw;
    for (const [index, row] of rows.entries()) {
      if (!admitted[index]) { passed++; continue; }
      if (skip > 0) { skip--; continue; }
      if (items.length < paging.limit) { items.push(row); continue; }
      // One releasable row past the page: the next page starts at it, and nothing further is read.
      next = { raw: before(index), skip: 0, taken: start.taken + items.length };
      break scan;
    }
    const consumed = progress.raw ?? rows.length;
    scanned += consumed;
    // A read that serves a smaller page than asked (its own bound) states it: a page that full is not its end.
    const stated = (read.result as { limit?: unknown } | null)?.limit;
    const served = typeof stated === "number" && Number.isInteger(stated) && stated > 0 ? Math.min(want, stated) : want;
    const cursor = (read.result as { next_cursor?: unknown } | null)?.next_cursor;
    // The read's own end: nothing follows, and no continuation is given.
    if (paging.kind === "offset" ? consumed < served : typeof cursor !== "string" || !cursor) break;
    raw = paging.kind === "offset" ? (raw as number ?? 0) + consumed : cursor as string;
    // The bound: what remains is read by the next call, from here.
    if (scanned >= MODEL_PAGE_SCAN) { next = { raw, skip, taken: start.taken + items.length }; break; }
  }
  const given = new Set(items.map(rowKey));
  const skipped = paging.token ? passed : rowsOf(browser).rows.filter(row => !given.has(rowKey(row))).length;
  if (paging.kind === "offset") {
    return { page: { items, limit: paging.limit, offset: start.taken }, skipped, position: ["limit", "offset", "next_page_token"], ...(next && { next }) };
  }
  return { page: { items }, skipped, position: ["next_page_token"], ...(next && { next }) };
}

/** Room left for a retried page's own cursors and totals (not a releasable page's), which may be longer than this page's. */
const PAGE_SLACK = 256;

/**
 * The page size that fits, measured on the actual page: rows of a list
 * result, or the `limit`-paged arrays nested in an object result, each cut to
 * the candidate size the way the read pages it (its first rows, or its newest
 * rows at the tail, `pagedKeepsNewest`: what the same `offset` returns of a
 * smaller `limit`; an empty or shorter array stays as it is). The largest
 * size whose page fits, with room for its cursors, is offered; the retried
 * read is checked again, so a later page of larger rows is withheld and
 * offered a smaller size rather than cut.
 *
 * A releasable page (`releasablePage`) is measured as the retry returns it: the same request with that `limit`, its
 * first rows from the same start, its own `limit` and `offset`, and a continuation (`next_page_token`, every token
 * `MODEL_PAGE_TOKEN_CHARS` long) whether or not this page had one — its fields are all it carries, so no other room is
 * kept.
 */
function retry(
  entry: PersonReadEntry<unknown>, result: EntryResult,
  released: unknown[], list: boolean, rebuild: (rows: unknown[], drop?: boolean) => unknown, drop: boolean,
  /** A releasable page (`releasablePage`): `result` is its body as given, measured with a continuation. */
  releasable = false,
): { retryLimit?: number } {
  if (!entry.limitQuery) return {};
  const body = list ? undefined : rebuild(released) as Record<string, unknown> | undefined;
  const paged = list ? [] : (entry.pagedArrays ?? []).filter(key => Array.isArray(body?.[key]));
  if (!list && !paged.length) return {};
  const given = releasable ? (result as { result?: unknown }).result as Record<string, unknown> : undefined;
  const window = (rows: unknown[], limit: number) => entry.pagedKeepsNewest ? rows.slice(-limit) : rows.slice(0, limit);
  const page = (limit: number) => releasable ? {
    ...result, query: { ...result.query, limit: String(limit) },
    result: {
      items: released.slice(0, limit),
      ...("limit" in given! && { limit }), ...("offset" in given! && { offset: given!.offset }),
      next_page_token: "x".repeat(MODEL_PAGE_TOKEN_CHARS),
    },
  } : {
    ...result,
    // The rows a smaller page actually returns: the newest ones when the read keeps them at the tail.
    result: list ? rebuild(window(released, limit), drop)
      : { ...body, ...Object.fromEntries(paged.map(key => [key, window(body![key] as unknown[], limit)])) },
  };
  const longest = list ? released.length : Math.max(...paged.map(key => (body![key] as unknown[]).length));
  // The page grows with its size: the largest size below this page's that fits.
  let fit = 0;
  for (let low = 1, high = longest - 1; low <= high;) {
    const middle = Math.floor((low + high) / 2);
    if (size(page(middle)) + (releasable ? 0 : PAGE_SLACK) <= MAX_MODEL_RESULT_CHARS) { fit = middle; low = middle + 1; } else high = middle - 1;
  }
  return fit >= 1 ? { retryLimit: fit } : {};
}

/** A released account summary that does not fit is withheld whole. */
export function fitted(delivery: Extract<Delivery, { delivered: true }>): Delivery {
  return size(delivery.result) > MAX_MODEL_RESULT_CHARS ? { delivered: false, reason: "too_large" } : delivery;
}

/** A Personal Space alert as `readPersonalNotificationRecords` reads it: its Activity record's id kept internal. */
type AlertRecord = { id: string; title: string | null; space: string; space_id: string; text: string };

/**
 * The Personal Space alerts the model may receive, of the notifications summary it reads. Each alert is an Activity
 * record, and is judged as the formal Activity read judges that record (`personReads()["activity.list"]`): the reader's
 * own gate on it as the person alone and a formal daily briefing's Runs and Artifacts (`modelBody`), its pointers and
 * Source gates, and the Source lineage of the Run that wrote it (`source_run_id`, `modelSourceLineage`) through
 * `release`. The alerts given are judged again and their dependencies recorded (`collect`), so a revocation, a withdrawn
 * Source or a re-grant retires a continued context and keeps its replies out of history. An alert held through no gate
 * of the reader's own, or one that cannot be attributed, is withheld: no alert is given that cannot be judged so.
 * A given alert keeps the summary's row shape (no id), its text only at full level. `null`: an alert judged releasable
 * was not on delivery, so nothing can be attributed.
 */
export async function personalAlertDelivery(
  db: Queryable, userId: string, spaceId: string, records: readonly AlertRecord[], release: SourceRelease,
): Promise<{ released: Array<Omit<AlertRecord, "id">>; withheld: number; reason?: WithheldReason } | null> {
  if (!records.length) return { released: [], withheld: 0 };
  const activity = personReads()["activity.list"];
  const input = { params: {}, query: {} };
  const marked = await activity.modelBody!(db, { spaceId, userId }, records.map(({ id, space_id }) => ({ id, space_id })), input) as unknown[];
  const held = marked.map(activityModelHeld);
  const pointers = marked.map(row => rowPointers(activity, row, input));
  const rows = records.map((_, index) => ({ space: spaceId, pointers: pointers[index] ?? [], gates: activity.sourceGates?.(marked[index]) ?? [] }));
  const judgeable = records.flatMap((_, index) => pointers[index] && held[index] !== "none" ? [index] : []);
  const reasons: Array<WithheldReason | null> = records.map(() => "unverifiable_source");
  const verdicts = judgeable.length ? await release(judgeable.map(index => rows[index]!)) : [];
  judgeable.forEach((index, at) => { reasons[index] = verdicts[at] ?? null; });
  const kept = records.flatMap((_, index) => reasons[index] === null ? [index] : []);
  if (kept.length && (await release(kept.map(index => rows[index]!), { collect: true })).some(verdict => verdict !== null)) return null;
  return {
    released: kept.map(index => {
      const { id: _id, ...alert } = records[index]!;
      return { ...alert, text: held[index] === "full" ? alert.text : "" };
    }),
    withheld: records.length - kept.length,
    ...(kept.length < records.length && { reason: reasons.find((reason): reason is WithheldReason => !!reason)! }),
  };
}
