import { fstatSync, readSync, writeSync } from "node:fs";
import { createCanvas, DOMMatrix, ImageData, Path2D } from "@napi-rs/canvas";
import { getDocumentProxy, getResolvedPDFJS } from "unpdf";

/*
 * Reads the PDF on standard input and writes one answer to standard output.
 * Without an argument it draws page 1: two bytes of width, two of height, then the WebP.
 * `pages <which>` tells the text items of pages as JSON. It runs as a process
 * of its own (`pdfProgram.ts`), because the PDF is untrusted: it is given the
 * open file and nothing else. Why there is no answer is nobody's concern.
 * Node also runs it from this source, so it imports no other file of the server.
 */

const WIDTH = 320, MAX_HEIGHT = 1280, QUALITY = 80, CHUNK_BYTES = 65_536, INPUT = 0, OUTPUT = 1;
/** The largest canvas, in bytes of its points: half of what the process may use. */
const MAX_CANVAS_BYTES = 1024 * 1024 * 1024;

/**
 * What pdf.js may do with an untrusted file, all of it said here and nothing left to what `unpdf` or pdf.js assume.
 * An address that is null cannot be asked for: a character map, a font or a decoder that the file does not hold is missing.
 */
const CLOSED = {
  // No code made from the file, neither for its functions nor for its forms.
  isEvalSupported: false, enableXfa: false,
  // Nothing is fetched, and no part of pdf.js is looked for in another place.
  useWorkerFetch: false, useWasm: false, cMapUrl: null, standardFontDataUrl: null, wasmUrl: null, iccUrl: null,
  // Fonts of the file are drawn as shapes and never handed to the system. Only a font the file merely names is the system's.
  disableFontFace: true, useSystemFonts: true,
  // Pictures are decoded by pdf.js itself. The bound below is what it scales them by where it has such canvases; `PageCanvases` enforces it here.
  isOffscreenCanvasSupported: false, isImageDecoderSupported: false, enableWebGPU: false,
};

function read(begin: number, end: number): Uint8Array {
  const bytes = new Uint8Array(end - begin);
  for (let done = 0; done < bytes.length;) {
    const count = readSync(INPUT, bytes, done, bytes.length - done, begin + done);
    if (!count) throw new Error("The file ended early");
    done += count;
  }
  return bytes;
}

/** The open document. It is read in parts, as the page's own viewer reads it. */
async function openInput(canvasBytes: number, more: object = {}) {
  const pdfjs = await getResolvedPDFJS(), size = fstatSync(INPUT).size;
  const range = new pdfjs.PDFDataRangeTransport(size, null);
  range.requestDataRange = (begin: number, end: number) => range.onDataRange(begin, read(begin, Math.min(end, size)));
  return getDocumentProxy(undefined as never, {
    ...CLOSED, canvasMaxAreaInBytes: canvasBytes, data: undefined, range, rangeChunkSize: CHUNK_BYTES, disableAutoFetch: true, disableStream: true, ...more,
    // Nothing but the answer may reach the output.
    verbosity: pdfjs.VerbosityLevel.ERRORS,
  });
}

function answer(...parts: readonly Uint8Array[]): void {
  for (const bytes of parts) for (let done = 0; done < bytes.length;) done += writeSync(OUTPUT, bytes, done);
}

function canvasSize(width: number, height: number): [width: number, height: number] {
  const size: [number, number] = [Math.max(1, Math.ceil(width)), Math.max(1, Math.ceil(height))];
  if (!(size[0] * size[1] * 4 <= MAX_CANVAS_BYTES)) throw new Error("The page needs too large a canvas");
  return size;
}

class PageCanvases {
  create(width: number, height: number) {
    const canvas = createCanvas(...canvasSize(width, height));
    return { canvas, context: canvas.getContext("2d") };
  }

  reset({ canvas }: { canvas: { width: number; height: number } }, width: number, height: number) {
    [canvas.width, canvas.height] = canvasSize(width, height);
  }

  destroy(made: { canvas: { width: number; height: number } }) {
    made.canvas.width = 0;
    made.canvas.height = 0;
  }
}

async function drawCover(): Promise<void> {
  Object.assign(globalThis, { DOMMatrix, ImageData, Path2D });
  const pdf = await openInput(MAX_CANVAS_BYTES, { CanvasFactory: PageCanvases });
  const page = await pdf.getPage(1), natural = page.getViewport({ scale: 1 }), viewport = page.getViewport({ scale: WIDTH / natural.width });
  const height = Math.min(MAX_HEIGHT, Math.max(1, Math.round(viewport.height)));
  const { canvas, context } = new PageCanvases().create(WIDTH, height);
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, WIDTH, height);
  await page.render({ canvas, canvasContext: context, viewport } as never).promise;

  // A font that cannot be loaded leaves its text out, and the page may still show its lines and pictures.
  for (const [name, loaded] of page.commonObjs) {
    if (name.includes("_f") && (typeof loaded === "string" || loaded instanceof Error)) throw new Error("A font of the page cannot be loaded");
  }
  const pixels = new Uint32Array(context.getImageData(0, 0, WIDTH, height).data.buffer);
  if (pixels.every((pixel) => pixel === pixels[0])) throw new Error("The page shows nothing");
  const picture = canvas.toBuffer("image/webp", QUALITY), head = Buffer.alloc(4);
  head.writeUInt16BE(WIDTH, 0);
  head.writeUInt16BE(height, 2);
  answer(head, picture);
}

const rounded = (value: number) => Math.round(value * 1_000) / 1_000;

/** `named`: page indexes, or `all:<most>`, which reads none of a longer document. */
async function readPages(named: string): Promise<void> {
  // It draws nothing, so it needs no canvas.
  const pdf = await openInput(1), most = /^all:(\d+)$/.exec(named)?.[1];
  const wanted = most === undefined ? named.split(",").map(Number).filter((index) => index < pdf.numPages)
    : pdf.numPages <= Number(most) ? Array.from({ length: pdf.numPages }, (_, index) => index) : [];
  const labels = await pdf.getPageLabels().catch(() => null), pages: object[] = [];
  for (const index of wanted) {
    const page = await pdf.getPage(index + 1);
    // The same options as the reader in the browser, so that offsets count in the same text.
    const { items, styles } = await page.getTextContent({ includeMarkedContent: true, disableNormalization: true });
    pages.push({
      page_index: index, page_label: labels?.[index] || String(index + 1), view: page.view.map(rounded), rotate: page.rotate, user_unit: page.userUnit,
      items: items.flatMap((item: (typeof items)[number]) => "str" in item ? [{
        str: item.str, hasEOL: item.hasEOL, transform: item.transform.map(rounded), width: rounded(item.width), height: rounded(item.height),
        plain: !styles[item.fontName]?.vertical && item.dir !== "rtl",
      }] : []),
    });
    page.cleanup();
  }
  answer(Buffer.from(JSON.stringify({ engine: (await getResolvedPDFJS()).version, page_count: pdf.numPages, pages })));
}

// 3 says that there is nothing to be had of this PDF. Any other code, as of a module that cannot be loaded, says nothing of the PDF.
const [mode, which = ""] = process.argv.slice(2);
await (mode === "pages" ? readPages(which) : drawCover()).then(() => process.exit(0), () => process.exit(3));
