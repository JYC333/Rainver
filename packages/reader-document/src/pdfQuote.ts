/** Letters in the form of a font: Latin, Armenian, Hebrew and Arabic ligatures and Arabic letters by their place in the word. What stands for a whole word, a phrase or a sign is above these. */
const PRESENTATION_FORM = /[\uFB00-\uFDC7\uFE80-\uFEFC]/g;
/** Of those only what is letters: some are a sign, or a mark on nothing. */
const lettersOf = (form: string): string => { const letters = form.normalize("NFKC"); return /^[\p{Ll}\p{Lo}\p{M}]+$/u.test(letters) ? letters : form; };
/** Written without spaces between words. Korean uses spaces, so its lines join like Latin ones. */
const CJK = String.raw`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3001-\u303F\u30FC\uFF01-\uFF60]`;
/** The end of one line. With an empty line behind it, it is the end of a paragraph, and that joins nothing. */
const BREAK = String.raw`[^\S\n]*\n[^\S\n]*`, IN_WORD = String.raw`[\p{L}\p{N}]`;
/** What does not count: a soft hyphen, with the line that it ends; a line that ends in a hyphen inside a word; a line between CJK. */
const GONE = [
  new RegExp(String.raw`\u00AD(?:${BREAK}(?=${IN_WORD}))?`, "gu"),
  new RegExp(String.raw`(?<=${IN_WORD}\p{M}*[-\u2010])${BREAK}(?=${IN_WORD})`, "gu"),
  new RegExp(`(?<=${CJK})${BREAK}(?=${CJK})`, "gu"),
];

/** A character with the marks on it, or a Korean syllable of its letters: what composing makes one of, or leaves together. */
const CHARACTER = /[\u1100-\u115F][\u1160-\u11A7]*[\u11A8-\u11FF]*\p{M}*|\P{M}\p{M}*|\p{M}+/gu;

export interface PdfReadText {
  text: string;
  /** For each unit of `text`, the whole characters of the page text that it stands for: from here, and to there. */
  from: number[];
  to: number[];
}

/**
 * Page text as a person reads it: whole words and one line, with the letters
 * of ligatures. Everything else keeps its form, so `10²` does not become `102`.
 *
 * This is also the one rule of which quotes are equal (design 5.5): two texts say the same when this makes the same of
 * them. A soft hyphen, the form of a ligature, the length of white space and the end of a line behind a hyphen do not
 * count; whether there is white space, a mark on a letter and everything else does. A hyphen itself always counts:
 * at a line's end nobody can tell `exam-ple` from `well-known`, so neither is written without it.
 */
export function pdfReadText(exact: string): PdfReadText {
  const from: number[] = [], to: number[] = [];
  let plain = "";
  for (const { 0: character, index } of exact.matchAll(CHARACTER)) {
    const form = character.replace(PRESENTATION_FORM, lettersOf).normalize("NFC");
    for (let unit = 0; unit < form.length; unit++) { from.push(index); to.push(index + character.length); }
    plain += form;
  }
  const gone = new Uint8Array(plain.length);
  for (const rule of GONE) for (const { 0: found, index } of plain.matchAll(rule)) gone.fill(1, index, index + found.length);
  const units: string[] = [], read = { from: [] as number[], to: [] as number[] };
  for (let at = 0; at < plain.length; at++) {
    if (gone[at]) continue;
    const unit = /\s/.test(plain[at]!) ? " " : plain[at]!;
    // One space for all of them, which stands for all; none at the start.
    if (unit === " " && (!units.length || units.at(-1) === " ")) { if (units.length) read.to[read.to.length - 1] = to[at]!; continue; }
    units.push(unit); read.from.push(from[at]!); read.to.push(to[at]!);
  }
  if (units.at(-1) === " ") { units.pop(); read.from.pop(); read.to.pop(); }
  return { text: units.join(""), ...read };
}

export const pdfDisplayQuote = (exact: string): string => pdfReadText(exact).text;

/** Every place of the page text that reads as these words, of whole characters only: no letter of a ligature and none without its mark. */
export function pdfPlacesOf(page: string, words: string): { start: number; end: number }[] {
  const { text, from, to } = pdfReadText(page), wanted = pdfDisplayQuote(words), places: { start: number; end: number }[] = [];
  if (wanted) for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1)) {
    const end = at + wanted.length;
    if ((at === 0 || from[at] !== from[at - 1]) && (end === text.length || to[end - 1] !== to[end])) places.push({ start: from[at]!, end: to[end - 1]! });
  }
  return places;
}

/** The first `units` UTF-16 units, without half of a character at the end. */
export function cutText(text: string, units: number): string {
  const cut = text.slice(0, units);
  return cut.length < text.length && /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}
