import { describe, expect, it } from "vitest";
import { cutText, pdfDisplayQuote, pdfOrder, pdfPlacesOf, type PdfPagePart } from "../src/index.js";

describe("the quote to read", () => {
  it.each([
    ["spells out ligatures and Arabic forms, and keeps a power", "e\uFB03cient 10² \uFEB3", "efficient 10² س"],
    ["composes accents", "cafe\u0301", "café"],
    ["expands no word, phrase or sign", "\uFDFD \uFDF2 \uFDFA \uFDFC \uFB29 \uFC5E", "\uFDFD \uFDF2 \uFDFA \uFDFC \uFB29 \uFC5E"],
    ["spells out the other ligatures of letters", "\uFB06 \uFB13 \uFB4F \uFEFB", "st \u0574\u0576 \u05D0\u05DC \u0644\u0627"],
    ["joins the line behind a hyphen and keeps the hyphen, which may belong to the word", "exam-\nple, well-\nknown, RE- \nDO, COVID-\n19, a\u2010\r\nb", "exam-ple, well-known, RE-DO, COVID-19, a\u2010b"],
    ["drops a soft hyphen everywhere, with the line that it ends", "co\u00AD \nauthor, in\u00ADvisible, end\u00AD\n\nNext", "coauthor, invisible, end Next"],
    ["joins no paragraphs", "word-\n\nnext 知识\n \n图谱", "word- next 知识 图谱"],
    ["joins no line to a dash that stands alone", "a -\nb", "a - b"],
    ["joins Chinese and Japanese lines without a space", "知识\n图谱。\nテスト\nです", "知识图谱。テストです"],
    ["puts a space where only one side is Chinese, and between Korean lines", "使用\nBERT\n模型 한국\n어", "使用 BERT 模型 한국 어"],
    ["makes one space of any white space", "  a \t\u00A0b\n\n c ", "a b c"],
    ["is empty for white space alone", " \n\u3000", ""],
  ])("%s", (_name, exact, shown) => expect(pdfDisplayQuote(exact)).toBe(shown));

  it("is cut at a whole character", () => {
    expect(cutText("ab😀", 3)).toBe("ab");
    expect(cutText("ab😀", 4)).toBe("ab😀");
    expect(cutText("abc", 3)).toBe("abc");
    expect(cutText("ab😀c", 4)).toBe("ab😀");
  });
});

describe("where words stand on a page", () => {
  const read = (page: string, words: string) => pdfPlacesOf(page, words).map(({ start, end }) => page.slice(start, end));
  it.each([
    ["over lines, whatever white space is between", "a  recurrent\n networks b", "recurrent networks", ["recurrent\n networks"]],
    ["over a hyphen at the end of a line", "an exam-\nple is", "exam-ple", ["exam-\nple"]],
    ["the same with the line in the words", "an exam-\nple is", "exam-\nple", ["exam-\nple"]],
    ["over a soft hyphen, on one line too", "an exam\u00AD\nple or ex\u00ADample", "example", ["exam\u00AD\nple", "ex\u00ADample"]],
    ["not without the hyphen, which may belong to the word", "well-\nknown exam-\nple", "wellknown", []],
    ["nor when it only parts the word", "well-\nknown exam-\nple", "example", []],
    ["not over the end of a paragraph as if it were a line", "word-\n\nnext", "word-next", []],
    ["nor between Chinese words", "知识\n\n图谱", "知识图谱", []],
    ["not for the words that a sign stands for", "\uFDF2", "\u0627\u0644\u0644\u0647", []],
    ["with a ligature as its letters", "an e\uFB03cient way", "efficient", ["e\uFB03cient"]],
    ["with a mark that is a character of its own", "a cafe\u0301 in", "café", ["cafe\u0301"]],
    ["at every place", "aXa aXa", "aXa", ["aXa", "aXa"]],
    ["over lines without spaces", "知识\n图谱", "知识图谱", ["知识\n图谱"]],
    ["not when a space is only on one side", "nota 12", "not a", []],
    ["nor on the other", "not a 1 2", "nota", []],
    ["not for numbers that are only parted", "1 2", "12", []],
    ["not for a letter without its mark", "a cafe\u0301 in", "cafe", []],
    ["not for the same letter composed", "a café in", "cafe", []],
    ["not for a letter of a ligature", "\uFB01ne", "f", []],
    ["not for a mark that cannot be composed", "x\u0302 = 1", "x", []],
    ["not for a power as a number", "10²", "102", []],
    ["not for a hyphen that is a part of the word", "well-known", "wellknown", []],
    ["not for other capitals", "The dominant", "the dominant", []],
    ["not for nothing", "words", " \n", []],
  ])("%s", (_name, page, words, found) => expect(read(page, words)).toEqual(found));
});

describe("the order on a page", () => {
  const part = (rotate: 0 | 90 | 180 | 270, rects: PdfPagePart["rects"], more: Partial<PdfPagePart> = {}): PdfPagePart =>
    ({ page_index: 3, page_box: { view: [-10, 20, 190, 420], rotate }, rects, text_range: null, near_offset: null, ...more });

  it("measures the distance from the top of the page as it is displayed", () => {
    const rects = [[40, 120, 60, 320], [90, 100, 100, 110]] as const;
    expect(pdfOrder(part(0, rects)).sort_top).toBe(250_000);
    expect(pdfOrder(part(90, rects)).sort_top).toBe(250_000);
    expect(pdfOrder(part(180, rects)).sort_top).toBe(200_000);
    expect(pdfOrder(part(270, rects)).sort_top).toBe(450_000);
  });

  it("takes the start of the text, that of the nearest text for an area, and the page alone for a bookmark", () => {
    expect(pdfOrder(part(0, [[0, 30, 1, 40]], { text_range: { start: 7 } }))).toMatchObject({ page_index: 3, sort_offset: 7 });
    expect(pdfOrder(part(0, [[0, 30, 1, 40]], { near_offset: 9 })).sort_offset).toBe(9);
    expect(pdfOrder(part(0, []))).toEqual({ page_index: 3, sort_offset: 0, sort_top: 0 });
  });

  it("stays within the page when rounding moved a rectangle a trace outside", () => {
    expect(pdfOrder(part(0, [[0, 420, 1, 420.0004]])).sort_top).toBe(0);
    expect(pdfOrder(part(0, [[0, 19, 1, 19.9996]])).sort_top).toBe(1_000_000);
  });
});
