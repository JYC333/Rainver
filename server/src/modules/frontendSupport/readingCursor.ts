import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { HttpError } from "../routeUtils/common.js";

/**
 * Where a person's reading over every Space goes on.
 *
 * It travels in a URL and names every Space the list began with, so nothing is
 * said once per Space that can be said once: the snapshot time is the list's,
 * and a place in the merged order is shared by all Spaces that stand there. A
 * Space costs 10 bytes, and 16 more once it has shown a row, whatever its rows'
 * keys and access fingerprint are.
 */

/** None of its rows shown: not read yet, all still to come, or it had none. */
export const START = "start";
/** After this row of the merged order; `check` stands for what the person could read in the Space then, and what the list's filters took. */
export interface ReadingPlace { at: string; key: string; check: string }
export type SpacePlace = typeof START | ReadingPlace;
export interface ReadingContinuation { asOf: string; spaces: Map<string, SpacePlace> }

export const readingChanged = () => new HttpError(409, "The reading list changed; read it again from the start");
const invalid = () => new HttpError(422, "Invalid reading cursor");

const VERSION = "2";
const TAG = 8, CHECK = 16;
const digest = (parts: readonly string[], bytes: number) => createHash("sha256").update(JSON.stringify(parts)).digest().subarray(0, bytes);
const spaceTag = (spaceId: string) => digest(["space", spaceId], TAG);
const bound = (parts: readonly string[]) => digest(parts, 12).toString("base64url");

/** `query`: every filter and order the list was asked with. */
export function encodeReadingCursor(from: ReadingContinuation, userId: string, query: readonly string[]): string {
  const places: [string, string][] = [];
  const indexOf = new Map<string, number>();
  const entries = [...from.spaces].map(([spaceId, place]) => {
    const state = Buffer.alloc(2);
    if (place === START) {
      return Buffer.concat([spaceTag(spaceId), state]);
    }
    const name = JSON.stringify([place.at, place.key]);
    let index = indexOf.get(name);
    if (index === undefined) {
      index = places.push([place.at, place.key]) - 1;
      indexOf.set(name, index);
    }
    state.writeUInt16BE(index + 1);
    return Buffer.concat([spaceTag(spaceId), state, Buffer.from(place.check, "base64url")]);
  });
  const head = JSON.stringify([bound(["user", userId]), bound(["query", ...query]), from.asOf, places]);
  return [VERSION, Buffer.from(head).toString("base64url"), Buffer.concat(entries).toString("base64url")].join(".");
}

/**
 * Only where to continue: each Space's own read still decides what is readable.
 * A Space of the cursor that is not among `memberships` has rows on the pages
 * already shown, so the list starts again.
 */
export function decodeReadingCursor(value: string, userId: string, query: readonly string[]): { asOf: string; over(memberships: readonly string[]): ReadingContinuation } {
  const [version, head, body, ...rest] = value.split(".");
  // An earlier release's cursor is not taken over: its reader starts again, as after any change.
  if (head === undefined) throw isEarlierCursor(value, userId) ? readingChanged() : invalid();
  if (version !== VERSION || body === undefined || rest.length) throw invalid();
  const { asOf, places, asked } = readHead(head, userId);
  if (asked !== bound(["query", ...query])) throw readingChanged();
  const byTag = new Map<string, SpacePlace>();
  const bytes = Buffer.from(body, "base64url");
  for (let at = 0; at < bytes.length;) {
    if (at + TAG + 2 > bytes.length) throw invalid();
    const tag = bytes.toString("hex", at, at + TAG), state = bytes.readUInt16BE(at + TAG);
    at += TAG + 2;
    if (byTag.has(tag)) throw invalid();
    if (state === 0) { byTag.set(tag, START); continue; }
    const place = places[state - 1];
    if (!place || at + CHECK > bytes.length) throw invalid();
    byTag.set(tag, { at: place[0], key: place[1], check: bytes.toString("base64url", at, at + CHECK) });
    at += CHECK;
  }
  return {
    asOf,
    over(memberships) {
      const spaces = new Map<string, SpacePlace>();
      for (const id of memberships) {
        const place = byTag.get(spaceTag(id).toString("hex"));
        if (place) spaces.set(id, place);
      }
      if (spaces.size !== byTag.size) throw readingChanged();
      return { asOf, spaces };
    },
  };
}

function readHead(value: string, userId: string): { asked: string; asOf: string; places: [string, string][] } {
  try {
    const [user, asked, asOf, places] = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown[];
    const isTime = (time: unknown): time is string => typeof time === "string" && Number.isFinite(Date.parse(time));
    if (user === bound(["user", userId]) && typeof asked === "string" && isTime(asOf) && Date.parse(asOf) <= Date.now()
      && Array.isArray(places) && places.every(place => Array.isArray(place) && isTime(place[0]) && typeof place[1] === "string")) {
      return { asked, asOf, places: places as [string, string][] };
    }
  } catch { /* refused below */ }
  throw invalid();
}

function isEarlierCursor(value: string, userId: string): boolean {
  try {
    const parsed = JSON.parse(inflateRawSync(Buffer.from(value, "base64url"), { maxOutputLength: 1_000_000 }).toString("utf8")) as { user?: unknown; spaces?: unknown } | null;
    return parsed?.user === userId && typeof parsed.spaces === "object";
  } catch { return false; }
}
