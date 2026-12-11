import { describe, expect, it } from "vitest";
import { READER_BODY_SERIALIZED_MAX, READER_BODY_TEXT_MAX, readerPassage } from "../src/modules/reader/passage.js";

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;
/** Whether `at` is a whole-character boundary of `text` (never between the halves of a surrogate pair). */
const boundary = (text: string, at: number) => at <= 0 || at >= text.length || !(isHigh(text.charCodeAt(at - 1)) && isLow(text.charCodeAt(at)));
/** The width of the whole character starting at `at`. */
const width = (text: string, at: number) => isHigh(text.charCodeAt(at)) && at + 1 < text.length && isLow(text.charCodeAt(at + 1)) ? 2 : 1;
const serialized = (text: string) => JSON.stringify(text).length;

/** Every passage from 0 by `limit`, each continuing at the previous one's end, as a model reading on would. */
function pages(text: string, limit: number) {
  const out: Array<{ start: number; end: number }> = [];
  let offset = 0;
  do {
    const page = readerPassage(text, offset, limit);
    out.push(page);
    if (page.end <= offset && page.end < text.length) throw new Error(`no progress at ${offset}`);
    offset = page.end;
  } while (offset < text.length && out.length <= text.length + 1);
  return out;
}

/** Checks one passage against the published contract. */
function holds(text: string, offset: number, limit: number) {
  const { start, end } = readerPassage(text, offset, limit);
  const at = Math.min(offset, text.length);
  // Starts at the requested offset, or at the start of the character it falls inside.
  expect(start === at || (start === at - 1 && !boundary(text, at)), `start ${start} for ${at}`).toBe(true);
  expect(boundary(text, start) && boundary(text, end), `whole characters ${start}..${end}`).toBe(true);
  expect(serialized(text.slice(start, end))).toBeLessThanOrEqual(READER_BODY_SERIALIZED_MAX);
  if (at < text.length) {
    // Moves on: at least one whole character, past the requested offset.
    expect(end).toBeGreaterThan(at);
    expect(end - start <= limit || end - start === width(text, start), `${end - start} units for limit ${limit}`).toBe(true);
    // As long as it may be: the next whole character would outgrow the limit or the serialized budget.
    if (end < text.length) {
      const next = end + width(text, end);
      expect(next - start > limit || serialized(text.slice(start, next)) > READER_BODY_SERIALIZED_MAX, `could reach ${next}`).toBe(true);
    }
  } else {
    expect([start, end]).toEqual([text.length, text.length]);
  }
}

describe("readerPassage", () => {
  it("gives a character of two code units whole even when text_limit is 1, so reading on always moves", () => {
    expect(readerPassage("😀 abc", 0, 1)).toEqual({ start: 0, end: 2 });
    expect(readerPassage("😀 abc", 2, 1)).toEqual({ start: 2, end: 3 });
    // An offset inside the pair starts at the pair rather than skipping it.
    expect(readerPassage("😀 abc", 1, 1)).toEqual({ start: 0, end: 2 });
    // Read on one code unit at a time, the whole text arrives in order, every character whole.
    const text = "😀 a😀😀b\n\"c\\";
    const read = pages(text, 1);
    expect(read.map(({ start, end }) => text.slice(start, end)).join("")).toBe(text);
    expect(read.map(({ start, end }) => text.slice(start, end))).toEqual(["😀", " ", "a", "😀", "😀", "b", "\n", "\"", "c", "\\"]);
  });

  it("measures the serialized budget only at whole-character ends, so a fitting end past a pair is not missed", () => {
    // 7,997 backslashes, "xx" and a pair, then 7,999 letters: ending inside the pair serializes as an escape (16,004),
    // over the budget, while the whole pair ends at 16,000 exactly.
    const text = "\\".repeat(7997) + "xx😀" + "a".repeat(7999);
    expect([7999, 8000, 8001].map(end => serialized(text.slice(0, end)))).toEqual([15998, 16004, 16000]);
    expect(readerPassage(text, 0, READER_BODY_TEXT_MAX)).toEqual({ start: 0, end: 8001 });
    holds(text, 0, READER_BODY_TEXT_MAX);
    // The rest follows on from there, whole.
    const read = pages(text, READER_BODY_TEXT_MAX);
    expect(read.map(({ start, end }) => text.slice(start, end)).join("")).toBe(text);
    expect(read.at(-1)!.end).toBe(text.length);
  });

  it("keeps every passage within its limit and budget, whole, maximal and moving on, for escapes, controls, supplementary characters and lone surrogates", () => {
    const pieces = ["a", "é", "\"", "\\", "\n", "\t", "\u0001", "\u001f", " ", "😀", "𝄞", "\ud800", "\udc00", "中"];
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let round = 0; round < 40; round++) {
      let text = "";
      while (text.length < 60) text += pieces[Math.floor(random() * pieces.length)];
      for (let offset = 0; offset <= text.length + 1; offset++) for (const limit of [1, 2, 3, 7, 16, 1000]) holds(text, offset, limit);
      for (const limit of [1, 2, 5]) {
        const read = pages(text, limit);
        expect(read.map(({ start, end }) => text.slice(start, end)).join("")).toBe(text);
      }
    }
  });

  it("ends exactly at the text's end when the last passage fits exactly, and gives an empty passage at or past the end", () => {
    const text = "ab😀cd";
    expect(readerPassage(text, 2, 4)).toEqual({ start: 2, end: 6 });
    expect(readerPassage(text, 6, 4)).toEqual({ start: 6, end: 6 });
    expect(readerPassage(text, 60, 4)).toEqual({ start: 6, end: 6 });
    // A budget-bound text of escapes: each passage serializes to the budget or just under it, and the pages cover it.
    const quotes = "\"".repeat(20_001);
    const read = pages(quotes, READER_BODY_TEXT_MAX);
    expect(read.map(({ start, end }) => end - start)).toEqual([7999, 7999, 4003]);
    for (const { start, end } of read) expect(serialized(quotes.slice(start, end))).toBeLessThanOrEqual(READER_BODY_SERIALIZED_MAX);
  });
});
