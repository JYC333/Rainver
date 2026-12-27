import type { AllSpacesList, AllSpacesListPage, AllSpacesReadingPage, AllSpacesSource, AllSpacesReadingQuery, ReadingItem } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { listReadableSpaces } from "../access/readableSpaces.js";
import { ReadingService } from "../informationDigest/readingService.js";
import { dbPool, HttpError, parsePage, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { personReads } from "../systemActions/personReads.js";
import type { PersonReadEntry } from "../systemActions/personReadEntry.js";
import { decodeReadingCursor, encodeReadingCursor, readingChanged, START, type SpacePlace } from "./readingCursor.js";

/**
 * A person's list over every Space they are an active member of.
 *
 * Nothing here decides what may be read. Each Space is read separately through
 * that list's own one-Space read (`personReads()`: the function its browser
 * route runs), as the person in that Space, so its membership, module, Project,
 * visibility and redaction rules apply there unchanged. This file only names
 * the Spaces, merges their already-ordered rows and pages the result. No
 * browsed or preferred Space takes part.
 */

type Row = Record<string, unknown>;
type Query = Record<string, string | undefined>;
type SortKey = readonly [field: string, direction: "asc" | "desc", kind: "time" | "instant" | "number" | "text" | "name" | "urgency"];

interface ListDefinition {
  entry: () => PersonReadEntry<any>;
  /** The order the one-Space list already has. */
  order: readonly SortKey[];
  /** The one-Space read returns every row at once and takes no page: all of them are at hand, so they are sorted here. */
  unpaged?: true;
}

const LISTS: Record<AllSpacesList, ListDefinition> = {
  activity: { entry: () => personReads()["activity.list"], order: [["occurred_at", "desc", "time"], ["created_at", "desc", "time"], ["id", "desc", "text"]] },
  proposals: {
    entry: () => personReads()["proposals.list"],
    order: [["urgency", "desc", "urgency"], ["review_deadline", "asc", "time"], ["expires_at", "asc", "time"], ["created_at", "desc", "time"], ["id", "desc", "text"]],
  },
  tasks: { entry: () => personReads()["tasks.list"], order: [["updated_at", "desc", "time"], ["id", "desc", "text"]] },
  boards: { entry: () => personReads()["boards.list"], order: [["sort_order", "asc", "number"], ["updated_at", "desc", "time"], ["id", "desc", "text"]] },
  memory: { entry: () => personReads()["memory.list"], order: [["importance", "desc", "number"], ["updated_at", "desc", "time"], ["id", "desc", "text"]] },
  knowledge_items: { entry: () => personReads()["knowledge.items.list"], order: [["updated_at", "desc", "time"], ["id", "desc", "text"]] },
  knowledge_sources: { entry: () => personReads()["knowledge.sources.list"], order: [["updated_at", "desc", "time"], ["id", "desc", "text"]] },
  focus_areas: { entry: () => personReads()["focus_areas.list"], order: [["name", "asc", "name"], ["id", "asc", "text"]], unpaged: true },
  source_items: { entry: () => personReads()["sources.items.list"], order: [["last_seen_at", "desc", "time"], ["created_at", "desc", "time"], ["id", "desc", "text"]] },
  artifacts: { entry: () => personReads()["artifacts.list"], order: [["created_at", "desc", "time"], ["id", "desc", "text"]] },
  sessions: { entry: () => personReads()["sessions.list"], order: [["updated_at", "desc", "time"], ["id", "desc", "text"]] },
  plans: { entry: () => personReads()["plans.list"], order: [["updated_at", "desc", "time"], ["id", "asc", "text"]] },
};

/** Names as a person reads them; the database's collation is not the code-point order a merge would use. */
const BY_NAME = new Intl.Collator(undefined, { numeric: true });
const URGENCY: Record<string, number> = { critical: 4, high: 3, normal: 2, low: 1 };
/** A one-Space list serves at most this many rows a page. */
const CHUNK = 200;
/** Spaces read at once, so one request cannot take the connection pool. */
const CONCURRENCY = 4;
/** How far a merged page may start: every row before it is read again to place it. */
const MAX_DEPTH = 20_000;

/** PostgreSQL orders by the microsecond, `Date` keeps milliseconds: a place in the merged order must be the database's. */
function microseconds(value: string): number {
  return Date.parse(value) * 1000 + Number((/\.\d{3}(\d{1,3})/.exec(value)?.[1] ?? "").padEnd(3, "0"));
}

function sortValue(row: Row, [field, , kind]: SortKey): number | string | null {
  const value = row[field];
  if (kind === "urgency") return URGENCY[String(value)] ?? 0;
  if (value === null || value === undefined) return null;
  if (kind === "text" || kind === "name") return String(value);
  if (kind === "instant") return microseconds(String(value));
  const parsed = kind === "time" ? Date.parse(String(value)) : Number(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/** Nulls sort last either way, as every one-Space list with a nullable key orders them. */
export function compareRows(order: readonly SortKey[], a: Row, b: Row): number {
  for (const key of order) {
    const left = sortValue(a, key), right = sortValue(b, key);
    if (left === right) continue;
    if (left === null) return 1;
    if (right === null) return -1;
    if (key[2] === "name") {
      const byName = BY_NAME.compare(String(left), String(right));
      if (byName) return key[1] === "asc" ? byName : -byName;
      continue;
    }
    return (left < right ? -1 : 1) * (key[1] === "asc" ? 1 : -1);
  }
  return 0;
}

async function eachBounded<T>(values: readonly T[], run: (value: T) => Promise<void>): Promise<void> {
  const queue = [...values];
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) await run(next);
  }));
}

/** 4xx: this Space refuses the list, or a filter names an object that is not its own. */
const refused = (error: unknown): error is HttpError => {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === "number" && status < 500;
};

/** One Space's rows, read a chunk at a time only as far as the merged page needs them. */
class SpaceRows<T extends Row> {
  private rows: T[] = [];
  private at = 0;
  private done = false;
  total: number | null = null;
  error: unknown = null;

  constructor(readonly spaceId: string, private readonly fetch: (limit: number, offset: number) => Promise<{ rows: T[]; total: number | null; last: boolean }>) {}

  get needsRead() { return !this.done && this.at >= this.rows.length; }
  get head(): T | undefined { return this.rows[this.at]; }
  take(): T { return this.rows[this.at++]!; }
  rewind() { this.at = 0; }

  async fill(limit: number) {
    try {
      const next = await this.fetch(limit, this.rows.length);
      this.rows.push(...next.rows);
      this.total = next.total;
      this.done = next.last || next.rows.length === 0;
    } catch (error) {
      this.error = error;
      this.rows = [];
      this.at = 0;
      this.done = true;
    }
  }
}

function report(spaces: readonly SpaceRows<any>[]): AllSpacesSource[] {
  return spaces.filter(space => !refused(space.error)).map(space => ({
    space_id: space.spaceId, status: space.error ? "failed" as const : "ok" as const, total: space.error ? null : space.total,
  }));
}

/** Nothing answered: the person is told why, not shown an empty list. */
function requireAnswer(spaces: readonly SpaceRows<any>[]) {
  if (!spaces.length || spaces.some(space => !space.error)) return;
  const failure = spaces.find(space => !refused(space.error));
  if (failure) throw failure.error;
  // A filter value no Space accepts is the caller's mistake; an object no Space has is an empty list.
  const invalid = spaces.find(space => [400, 422].includes((space.error as HttpError).statusCode));
  if (invalid && spaces.every(space => [400, 422].includes((space.error as HttpError).statusCode))) throw invalid.error;
}

export class AllSpacesLists {
  constructor(
    private readonly db: Queryable,
    private readonly config: ServerConfig,
    private readonly onFailure: (failure: { spaceId: string; list: string; error: unknown }) => void = () => {},
  ) {}

  static fromConfig(config: ServerConfig, onFailure?: ConstructorParameters<typeof AllSpacesLists>[2]) {
    return new AllSpacesLists(dbPool(config), config, onFailure);
  }

  async list(userId: string, name: AllSpacesList, query: Query): Promise<AllSpacesListPage<Row>> {
    const { limit, offset } = parsePage(query);
    if (offset + limit > MAX_DEPTH) throw new HttpError(422, `offset and limit together must be at most ${MAX_DEPTH}`);
    const { entry: entryOf, order, unpaged } = LISTS[name];
    const entry = entryOf();
    const filters = { ...query };
    delete filters.limit;
    delete filters.offset;
    return this.overMemberships(userId, async spaceIds => {
      const spaces = spaceIds.map(spaceId => new SpaceRows<Row & { space_id: string }>(spaceId, async (take, skip) => {
        const identity: SpaceUserIdentity = { spaceId, userId };
        const body = await entry.read(entry.deps(this.db, this.config), identity, {
          params: {}, query: unpaged ? filters : { ...filters, limit: String(take), offset: String(skip) },
        });
        const shown = entry.browserBody ? entry.browserBody(body) : body;
        const page = Array.isArray(shown) ? { items: shown as Row[], total: unpaged ? shown.length : null } : shown as { items: Row[]; total?: number };
        const rows = page.items.map(row => ({ ...row, space_id: spaceId }));
        return {
          rows: unpaged ? rows.sort((a, b) => compareRows(order, a, b)) : rows,
          total: page.total ?? null,
          last: unpaged === true || page.items.length < take,
        };
      }));
      const rows = await this.merge(spaces, name, order, offset, limit);
      requireAnswer(spaces);
      const sources = report(spaces);
      return {
        items: rows.items,
        total: sources.some(source => source.status === "ok" && source.total === null) ? null
          : sources.reduce((sum, source) => sum + (source.total ?? 0), 0),
        limit, offset, has_more: rows.more, spaces: sources,
      };
    });
  }

  async reading(userId: string, input: AllSpacesReadingQuery): Promise<AllSpacesReadingPage> {
    const { cursor: composite, ...query } = input;
    const limit = query.limit ?? 30;
    const asked = [query.view ?? "pending", query.q ?? "", query.sort ?? "newest", query.favorite ?? ""];
    const continued = composite ? decodeReadingCursor(composite, userId, asked) : null;
    // One snapshot for the whole list, also for a Space first read on a later page.
    const asOf = continued?.asOf ?? new Date().toISOString();
    const field = query.sort === "opened" ? "opened_at" : "available_at";
    const direction = query.sort === "oldest" ? "asc" : "desc";
    const order: SortKey[] = [[field, direction, "instant"], ["key", direction, "text"]];
    return this.overMemberships(userId, async memberships => {
      // A Space the person has left, also one that had no more to give, starts the list again; a newly joined one waits for a reload.
      const from = continued?.over(memberships).spaces;
      const spaceIds = from ? [...from.keys()] : memberships;
      const checks = new Map<string, string>();
      const last = new Map<string, Row>();
      const more = new Set<string>();
      const spaces = spaceIds.map(spaceId => new SpaceRows<ReadingItem & { space_id: string }>(spaceId, async () => {
        const place = from?.get(spaceId) ?? START;
        // A Space read to its end goes on from its place like any other: no more rows, but its total, and its own
        // read checks what the person can read there. One that had no row to show is read from its start, so a row
        // that came into it since is shown and not only counted.
        const page = await new ReadingService(this.db).listFrom({ spaceId, userId },
          { ...query, limit }, { asOf, after: place === START ? undefined : place }, { privateLinks: true });
        checks.set(spaceId, page.check);
        if (page.more) more.add(spaceId);
        return { rows: page.items.map(item => ({ ...item, space_id: spaceId })), total: page.total, last: true };
      }));
      const { items } = await this.merge(spaces, "reading", order, 0, limit);
      // A Space the list began with now refuses it, or refuses its cursor: the whole list starts again, as one
      // Space's does, rather than going on after rows of that Space.
      if (from && spaces.some(space => refused(space.error))) throw readingChanged();
      requireAnswer(spaces);
      for (const item of items) last.set(item.space_id, item as Row);
      const end = items.at(-1) as Row | undefined;
      const rowOf = (place: { at: string; key: string }): Row => ({ [field]: place.at, key: place.key });
      const next = new Map<string, SpacePlace>();
      let goesOn = false;
      for (const space of spaces) {
        if (refused(space.error)) continue;
        const place = from?.get(space.spaceId) ?? START;
        // Not read now: its place and check stay, so its rows and the check are only put off.
        if (space.error) { next.set(space.spaceId, place); continue; }
        const ended = space.head === undefined && !more.has(space.spaceId);
        if (!ended) goesOn = true;
        const shown = last.get(space.spaceId) ?? (place === START ? undefined : rowOf(place));
        if (!shown) { next.set(space.spaceId, START); continue; }
        // It has no row between its last shown one and the end of this page, so it can stand at that end with the
        // others. Not when its next row is not past that end: the same row in another Space, or one it is behind with.
        const together = end && compareRows(order, shown, end) < 0 && (!space.head || compareRows(order, end, space.head) < 0);
        const at = together ? end : shown;
        next.set(space.spaceId, { at: String(at[field]), key: String(at.key), check: checks.get(space.spaceId)! });
      }
      const sources = report(spaces);
      return {
        items: items as AllSpacesReadingPage["items"],
        total: sources.reduce((sum, source) => sum + (source.total ?? 0), 0),
        next_cursor: goesOn ? encodeReadingCursor({ asOf, spaces: next }, userId, asked) : null,
        spaces: sources,
      };
    });
  }

  private async merge<T extends Row>(spaces: SpaceRows<T>[], name: string, order: readonly SortKey[], offset: number, limit: number) {
    let items: T[] = [];
    let position = 0;
    for (;;) {
      const pending = spaces.filter(space => space.needsRead);
      if (pending.length) {
        const size = Math.min(CHUNK, Math.max(1, offset + limit + 1 - position));
        await eachBounded(pending, space => space.fill(size));
        const broken = pending.filter(space => space.error);
        for (const space of broken) if (!refused(space.error)) this.onFailure({ spaceId: space.spaceId, list: name, error: space.error });
        if (broken.length && position > 0) {
          // Rows of that Space are already placed: begin again without it, so no page shows part of a Space as all of it.
          for (const space of spaces) space.rewind();
          items = [];
          position = 0;
        }
        continue;
      }
      let first: SpaceRows<T> | undefined;
      for (const space of spaces) {
        if (space.head && (!first?.head || compareRows(order, space.head, first.head) < 0)) first = space;
      }
      if (!first || position >= offset + limit) return { items, more: first !== undefined };
      const row = first.take();
      if (position++ >= offset) items.push(row);
    }
  }

  /**
   * Runs one aggregate read over the person's current memberships, and answers
   * it only while every Space it read is still theirs: a membership ended while
   * the Spaces were being read leaves none of that Space's rows or counts.
   */
  private async overMemberships<T extends { spaces: AllSpacesSource[] }>(userId: string, read: (spaceIds: string[]) => Promise<T>): Promise<T> {
    let current = (await listReadableSpaces(this.db, userId)).map(space => space.id);
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await read(current);
      const after = (await listReadableSpaces(this.db, userId)).map(space => space.id);
      if (current.every(id => after.includes(id))) return result;
      current = after;
    }
    throw new HttpError(503, "Space memberships are changing; try again");
  }
}
