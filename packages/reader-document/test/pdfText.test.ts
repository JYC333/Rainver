import { describe, expect, it } from "vitest";
import { pdfPageText, pdfQuoteOf, storablePdfText, trimPdfRange } from "../src/index.js";

describe("the text of a PDF page", () => {
  it("joins the runs, ends a line where the file does, and tells where each run lies", () => {
    const page = pdfPageText([{ str: "Tide " }, {}, { str: "pools", hasEOL: true }, { str: "", hasEOL: true }, { str: "wait" }]);
    expect(page.text).toBe("Tide pools\n\nwait");
    expect(page.items.map(({ start, end }) => page.text.slice(start, end))).toEqual(["Tide ", "pools", "", "wait"]);
    expect(page.items[2]).toEqual({ start: 11, end: 11 });
  });

  it("replaces what cannot be stored without moving anything", () => {
    expect(pdfPageText([{ str: "a\u0000b" }, { str: "\uD83D", hasEOL: true }, { str: "😀" }])).toEqual({ text: "a\uFFFDb\uFFFD\n😀", items: [{ start: 0, end: 3 }, { start: 3, end: 4 }, { start: 5, end: 7 }] });
    expect(storablePdfText("\uDE00\uD83D")).toBe("\uFFFD\uFFFD");
  });

  it("a range starts and ends on a whole character that is not white space", () => {
    const text = " \n tide 😀 \n";
    expect(trimPdfRange(text, 0, text.length)).toEqual({ start: 3, end: 10 });
    expect(trimPdfRange(text, 9, 10)).toEqual({ start: 8, end: 10 });
    expect(trimPdfRange(text, 3, 9)).toEqual({ start: 3, end: 10 });
    expect(trimPdfRange(text, 0, 3)).toBeNull();
  });

  it("a quote keeps the text around it, over two pages too, and halves no character", () => {
    const text = `${"x".repeat(9)}😀${"y".repeat(79)}tide${"z".repeat(79)}😀${"x".repeat(9)}`;
    expect(pdfQuoteOf([{ text, start: 90, end: 94 }])).toEqual({ exact: "tide", prefix: "y".repeat(79), suffix: "z".repeat(79) });
    expect(pdfQuoteOf([{ text: "a tide", start: 2, end: 6 }, { text: "pool b", start: 0, end: 4 }])).toEqual({ exact: "tide\npool", prefix: "a ", suffix: " b" });
  });
});
