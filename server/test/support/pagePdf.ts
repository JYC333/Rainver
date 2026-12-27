import { constants, deflateSync } from "node:zlib";

/*
 * Real one-page PDFs, small enough to write out here. `fileWorld`'s `pdf()` is
 * enough where only the header counts; these can be opened and drawn.
 */

type Part = string | Buffer;
const bytesOf = (...parts: Part[]) => Buffer.concat(parts.map((part) => typeof part === "string" ? Buffer.from(part, "latin1") : part));
const stream = (dictionary: string, body: Part) => {
  const bytes = bytesOf(body);
  return bytesOf(`<<${dictionary}/Length ${bytes.length}>>stream\n`, bytes, "\nendstream");
};

function document(objects: readonly Part[], trailer = ""): Buffer {
  const parts: Buffer[] = [Buffer.from("%PDF-1.7\n")], offsets: number[] = [];
  let length = parts[0]!.length;
  const push = (part: Buffer) => { parts.push(part); length += part.length; };
  objects.forEach((object, index) => {
    offsets.push(length);
    push(bytesOf(`${index + 1} 0 obj\n`, object, "\nendobj\n"));
  });
  const xref = length;
  push(bytesOf(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`),
    `trailer<</Size ${objects.length + 1}/Root 1 0 R${trailer}>>\nstartxref\n${xref}\n%%EOF\n`));
  return Buffer.concat(parts);
}

const HELVETICA = "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>";
const BAR = "0.2 0.4 0.8 rg 60 600 300 40 re f";
const TEXT = "BT /F 48 Tf 60 700 Td (A page) Tj ET";
const page = (content: Part, more: readonly Part[] = [HELVETICA], resources = "/Font<</F 5 0 R>>", box = "0 0 595 842") => [
  "<</Type/Catalog/Pages 2 0 R>>", "<</Type/Pages/Count 1/Kids[3 0 R]>>",
  `<</Type/Page/Parent 2 0 R/MediaBox[${box}]/Resources<<${resources}>>/Contents 4 0 R>>`, stream("", content), ...more,
];

/** A page with text and a blue bar; another `mark` makes another file. */
export const pagePdf = (mark = "") => document(page(`${BAR} ${TEXT} % ${mark}`));
export const wordsPdf = () => document(page(TEXT));
export const blankPdf = () => document(page(""));
/**
 * The page of `pagePdf` with everything in it by which a PDF can ask for more than itself: actions with scripts and
 * addresses, a form with a script (XFA), and a picture, a font and a page of another document whose data are said to be at `address` or `path`.
 */
export function reachingPdf(address: string, path: string): Buffer {
  const at = `<</Type/Filespec/FS/URL/F(${address})>>`, script = `/S/JavaScript/JS(app.launchURL\\("${address}"\\); this.submitForm\\("${address}"\\);)`;
  const [, pages, first, content] = page(`${BAR} ${TEXT} BT /G 20 Tf 60 500 Td (More) Tj ET q 90 0 0 90 60 300 cm /I Do Q /R Do`,
    [], "/Font<</F 5 0 R/G 6 0 R>>/XObject<</I 9 0 R/R 10 0 R>>") as string[];
  return document([
    `<</Type/Catalog/Pages 2 0 R/OpenAction<<${script}/Next<</S/URI/URI(${address})/Next<</S/Launch/F(${path})>>>>>>/AA<</WC<<${script}>>>>`
      + `/Names<</JavaScript<</Names[(start)<<${script}>>]>>>>/AcroForm<</Fields[]/XFA 11 0 R>>/NeedsRendering true>>`,
    pages!, first!.replace("/Contents", `/AA<</O<<${script}>>>>/Annots[<</Type/Annot/Subtype/Link/Rect[0 0 595 842]/A<</S/GoToR/F(${path})/D[0/Fit]>>>>]/Contents`), content!, HELVETICA,
    "<</Type/Font/Subtype/TrueType/BaseFont/Elsewhere/FirstChar 32/LastChar 32/Widths[600]/FontDescriptor 7 0 R>>",
    "<</Type/FontDescriptor/FontName/Elsewhere/Flags 32/FontBBox[0 -200 1000 900]/ItalicAngle 0/Ascent 900/Descent -200/CapHeight 700/StemV 80/FontFile2 8 0 R>>",
    stream(`/F(${path})/Length1 0`, ""),
    stream(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/F ${at}`, Buffer.from([90])),
    stream(`/Type/XObject/Subtype/Form/BBox[0 0 595 842]/Ref<</F(${path})/Page 0>>`, "0.9 0.6 0.1 rg 60 200 90 40 re f"),
    stream("", `<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/"><template xmlns="http://www.xfa.org/schema/xfa-template/3.3/"><subform name="f"><event activity="initialize"><script contentType="application/x-javascript">xfa.host.gotoURL("${address}")</script></event><draw><value><image href="${address}"/></value></draw></subform></template></xdp:xdp>`),
  ]);
}
/** A page a hundred times as high as it is wide. */
export const tallPdf = () => document(page("0.2 0.4 0.8 rg 0 9000 50 900 re f", [HELVETICA], "", "0 0 100 10000"));
/** Asks for a password nobody has. */
export const encryptedPdf = () => document(page(`${BAR} ${TEXT}`),
  `/ID[<00112233445566778899aabbccddeeff><00112233445566778899aabbccddeeff>]/Encrypt<</Filter/Standard/V 1/R 2/P -4/O<${"5a".repeat(32)}>/U<${"a5".repeat(32)}>>>`);

const CHINESE = "文件存储与阅读";
/** Chinese text in a font that is named and not embedded; `named` maps its characters by a table that only pdf.js' own data holds. */
export function chinesePdf({ named = false } = {}): Buffer {
  const codes = named ? Buffer.from(CHINESE, "utf16le").swap16().toString("hex") : [...CHINESE].map((_, index) => (index + 1).toString(16).padStart(4, "0")).join("");
  const map = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def /CMapType 2 def 1 begincodespacerange <0000> <FFFF> endcodespacerange ${
    CHINESE.length} beginbfchar ${[...CHINESE].map((char, index) => `<${(index + 1).toString(16).padStart(4, "0")}> <${char.charCodeAt(0).toString(16).padStart(4, "0")}>`).join(" ")} endbfchar endcmap end end`;
  return document(page(`${named ? BAR : ""} BT /F 60 Tf 40 700 Td <${codes}> Tj ET`, [
    `<</Type/Font/Subtype/Type0/BaseFont/SimSun/Encoding/${named ? "UniGB-UCS2-H" : "Identity-H/ToUnicode 8 0 R"}/DescendantFonts[6 0 R]>>`,
    `<</Type/Font/Subtype/CIDFontType2/BaseFont/SimSun/CIDSystemInfo<</Registry(Adobe)/Ordering(${named ? "GB1" : "Identity"})/Supplement 2>>/FontDescriptor 7 0 R/DW 1000>>`,
    "<</Type/FontDescriptor/FontName/SimSun/Flags 4/FontBBox[0 -200 1000 900]/ItalicAngle 0/Ascent 900/Descent -200/CapHeight 700/StemV 80>>",
    stream("", map),
  ]));
}

/** A picture of `side` by `side` grey points that takes next to nothing in the file. */
export function hugePicturePdf(side: number): Buffer {
  const points = 16 * 1024 * 1024, block = deflateSync(Buffer.alloc(points, 128), { finishFlush: constants.Z_FULL_FLUSH });
  const packed = Buffer.concat([block, ...Array.from({ length: Math.ceil(side * side / points) - 1 }, () => block.subarray(2))]);
  return document(page(`${BAR} q 500 0 0 500 40 40 cm /I Do Q`, [
    stream(`/Type/XObject/Subtype/Image/Width ${side}/Height ${side}/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/FlateDecode`, packed),
  ], "/XObject<</I 5 0 R>>"));
}

/** Pages of Helvetica lines at 12 pt, the first line at 700 and each next one 20 lower. A page without lines shows a bar and has no text. */
export function linesPdf(pages: readonly (readonly string[])[]): Buffer {
  const at = (index: number) => 4 + index * 2, plain = (line: string) => line.replace(/[\\()]/g, "\\$&");
  return document([
    "<</Type/Catalog/Pages 2 0 R>>", `<</Type/Pages/Count ${pages.length}/Kids[${pages.map((_, index) => `${at(index)} 0 R`).join(" ")}]>>`, HELVETICA,
    ...pages.flatMap((lines, index) => [
      `<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Resources<</Font<</F 3 0 R>>>>/Contents ${at(index) + 1} 0 R>>`,
      stream("", lines.length ? lines.map((line, row) => `BT /F 12 Tf 60 ${700 - row * 20} Td (${plain(line)}) Tj ET`).join("\n") : BAR),
    ]),
  ]);
}
