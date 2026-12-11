import { describe, expect, it } from 'vitest';
import { readerContentFromFetchedText } from '../src/modules/sources/contentParsing.js';
import { normalizeReaderText, quoteAtRange } from '../src/modules/reader/repository.js';

// The canonical text the Reader's annotation tests use
// (apps/web/src/components/reader/__tests__/anchorCreation.test.tsx): if the
// server's text for these Markdown inputs changes, those fixtures must too.
const L = 'Long repeated paragraph '.repeat(5).trim();
const FIXTURES: Record<string, { markdown: string; canonical: string }> = {
  code: { markdown: '```\n    x\n```\n\nQ\n\ngap\n\nQ', canonical: 'x Q gap Q' },
  list: { markdown: '- Same item\n  - Same item\n- Other item', canonical: 'Same item Same item\nOther item' },
  table: { markdown: '| A | B |\n|---|---|\n| Same | Same |', canonical: 'A | B\nSame | Same' },
  emoji: { markdown: '🙂 Q\n\nmiddle\n\n🙂 Q', canonical: '🙂 Q middle 🙂 Q' },
  long: { markdown: `${L}\n\nQ\n\n${L}\n\nQ\n\n${L}`, canonical: [L, 'Q', L, 'Q', L].join(' ') },
  tableEscaped: { markdown: '| X | Y |\n|---|---|\n| A \\| | B |\n| A | B |', canonical: 'X | Y\nA | | B\nA | B' },
  codeCopy: { markdown: '```\ndef f():\n    return 1\n```', canonical: 'def f():\n    return 1' },
};

describe('canonical Reader text of Markdown inputs used by the annotation tests', () => {
  it.each(Object.entries(FIXTURES))('%s', (_name, { markdown, canonical }) => {
    const content = readerContentFromFetchedText(markdown, 'text/markdown', 'https://example.test/a.md');
    expect(normalizeReaderText(content.plain_text)).toBe(canonical);
  });
});

// The payloads the Web Reader actually sends for a selection (anchorCreation.test.tsx): the quote with each whitespace
// run collapsed, the range naming the stored normalized text it was taken from, in UTF-16 code units.
describe('a Reader quote is checked against its range as the Web Reader selects it', () => {
  it('accepts a code block or a selection across lines, whose quote is collapsed while its range names the text as stored', () => {
    const code = FIXTURES.codeCopy!.canonical;
    expect(quoteAtRange(code, { start: 0, end: code.length }, 'def f(): return 1')).toBe(true);
    expect(quoteAtRange(code, { start: 0, end: code.length }, code)).toBe(true);
    const list = FIXTURES.list!.canonical;
    const start = list.indexOf('Same item\nOther');
    expect(quoteAtRange(list, { start, end: list.length }, 'Same item Other item')).toBe(true);
    const emoji = FIXTURES.emoji!.canonical;
    expect(quoteAtRange(emoji, { start: 0, end: '🙂 Q'.length }, '🙂 Q')).toBe(true);
  });

  it('refuses anything but whitespace differing, and a range that is not whole UTF-16 positions inside the text', () => {
    const code = FIXTURES.codeCopy!.canonical;
    expect(quoteAtRange(code, { start: 0, end: code.length }, 'def f(): return 2')).toBe(false);
    expect(quoteAtRange(code, { start: 0, end: code.length }, 'deff(): return 1')).toBe(false);
    // Leading or trailing whitespace the range does not hold is another text.
    expect(quoteAtRange(code, { start: 0, end: code.length }, ' def f(): return 1')).toBe(false);
    // A range past the end is never clipped to a matching tail, nor a fractional one truncated.
    expect(quoteAtRange('abc', { start: 1, end: 10 }, 'bc')).toBe(false);
    expect(quoteAtRange('abc', { start: 0.5, end: 3 }, 'abc')).toBe(false);
    expect(quoteAtRange('abc', { start: 1, end: 2.5 }, 'b')).toBe(false);
    expect(quoteAtRange('abc', { start: -1, end: 2 }, 'ab')).toBe(false);
    expect(quoteAtRange('abc', { start: 2, end: 2 }, '')).toBe(false);
    expect(quoteAtRange('abc', { start: '0', end: '3' }, 'abc')).toBe(false);
    // The Web Reader's own placeholder for a quote it cannot place: just past the end of the text.
    expect(quoteAtRange('abc', { start: 3, end: 6 }, 'abc')).toBe(false);
    // UTF-16 code units: half a surrogate pair is not the emoji.
    const emoji = FIXTURES.emoji!.canonical;
    expect(quoteAtRange(emoji, { start: 0, end: 1 }, emoji.slice(0, 1))).toBe(true);
    expect(quoteAtRange(emoji, { start: 0, end: 1 }, '🙂')).toBe(false);
  });
});
