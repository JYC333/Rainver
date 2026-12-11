/**
 * The Reader's canonical text and the check that a quote is that text at an anchor's range. Pure: shared by the Reader's
 * writers (`repository.ts`) and the proof a Source item annotation's quote carries (`objectSourceConnections.ts`), which
 * judges an earlier build's proof on its recorded body version by exactly this rule.
 */

/**
 * Normalizes raw plainText into the canonical form used by the Tiptap reader:
 * trim → split on double-newlines → trim each paragraph → rejoin with ' '.
 *
 * This is the same text the editor produces via `textBetween(0, size, ' ')`,
 * so text_range offsets, content_hash, before_context, and after_context must
 * all be computed from this normalized form.
 */
export function normalizeReaderText(text: string | null | undefined): string {
  const trimmed = text?.trim() ?? "";
  if (!trimmed) return "";
  return trimmed
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .join(" ");
}

/** Whitespace runs as the Reader's selection compares a quote: each run one space (`anchorForSelection`'s collapse). */
const collapsedWhitespace = (value: string) => value.replace(/\s+/g, " ");

/**
 * Whether `quote` is the text of `normalizedText` at `range`, in UTF-16 code units (`text_range.unit = 'utf16'`): the
 * range whole integers inside the text (`0 <= start < end <= length`, never clipped by `slice`), and the quote that
 * slice with each whitespace run collapsed to one space — the form the Reader sends for a selection across lines,
 * indentation or a code block, whose range names the uncollapsed text (an exact slice passes too). Nothing else of
 * the text may differ. A range outside the text (the Reader's own placeholder past its end for a quote it cannot place)
 * is never a match.
 */
export function quoteAtRange(normalizedText: string, range: { start: unknown; end: unknown }, quote: string): boolean {
  const { start, end } = range;
  if (!Number.isInteger(start) || !Number.isInteger(end)) return false;
  const [from, to] = [start as number, end as number];
  if (from < 0 || to <= from || to > normalizedText.length || !quote) return false;
  return collapsedWhitespace(normalizedText.slice(from, to)) === collapsedWhitespace(quote);
}
