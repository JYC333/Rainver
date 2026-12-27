import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

// Synthetic PDFs in which the place of every letter is known, from the widths of the font that they carry.
const assets = join(dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')), 'standard_fonts')
const font = readFileSync(join(assets, 'LiberationSans-Regular.ttf'))
const { widths, ascent, descent } = (() => {
  const table = name => { for (let at = 12; ; at += 16) if (font.toString('latin1', at, at + 4) === name) return font.readUInt32BE(at + 8) }
  const unit = font.readUInt16BE(table('head') + 18), hhea = table('hhea'), metrics = font.readUInt16BE(hhea + 34), hmtx = table('hmtx'), cmap = table('cmap')
  let map = 0
  for (let n = 0; n < font.readUInt16BE(cmap + 2); n++) if (font.readUInt16BE(cmap + 4 + n * 8) === 3 && font.readUInt16BE(cmap + 6 + n * 8) === 1) map = cmap + font.readUInt32BE(cmap + 8 + n * 8)
  const segments = font.readUInt16BE(map + 6) / 2
  const glyph = code => {
    for (let n = 0; n < segments; n++) if (code <= font.readUInt16BE(map + 14 + n * 2)) {
      const start = font.readUInt16BE(map + 16 + (segments + n) * 2), delta = font.readUInt16BE(map + 16 + (2 * segments + n) * 2), at = map + 16 + (3 * segments + n) * 2, offset = font.readUInt16BE(at)
      if (code < start) return 0
      return offset ? (font.readUInt16BE(at + offset + (code - start) * 2) + delta) & 65535 : (code + delta) & 65535
    }
    return 0
  }
  return { widths: Array.from({ length: 224 }, (_, n) => font.readUInt16BE(hmtx + Math.min(glyph(n + 32), metrics - 1) * 4) / unit * 1000), ascent: font.readInt16BE(hhea + 4) / unit, descent: font.readInt16BE(hhea + 6) / unit }
})()
export const metrics = { ascent, descent }
const wide = (text, size) => [...text].reduce((sum, letter) => sum + widths[letter.charCodeAt(0) - 32], 0) * size / 1000

const vocabulary = 'the tide leaves shallow pools between rocks where small crabs and anemones wait for water to return while observers count species record temperature measure salinity compare seasons note unusual visitors discuss method evidence limits and further work affecting office flora (after 1998) in Wales, Kiel; AVATAR Type To'.split(' ')
const pairs = vocabulary.flatMap(one => vocabulary.map(two => ({ words: [one, two], wide: wide(one, 1) + wide(two, 1) }))).sort((a, b) => a.wide - b.wide)
/**
 * Lines of a column, set to its full width by the spaces between the words, as a typesetter does. In a `loose` one these are so
 * wide that pdf.js takes the words for runs of their own, and the lines end unevenly.
 */
function column({ x, top, width, lines, size = 10, leading = 12, seed, short = 9, loose = false }) {
  let next = seed
  const word = () => { next = next * 48271 % 2147483647; return vocabulary[next % vocabulary.length] }
  return Array.from({ length: lines }, (_, row) => {
    const last = row % short === short - 1, words = [word()]
    for (;;) { const more = word(); if (wide([...words, more].join(' '), size) > width * (last ? 0.5 : loose ? 0.88 : 1)) break; words.push(more) }
    if (!last && !loose) {
      // The two last words are the pair that fills the line best.
      const room = width - wide(words.slice(0, -2).concat('').join(' '), size) - wide(' ', size), [best] = pairs.filter(pair => pair.wide * size <= room).slice(-1)
      if (best) words.splice(-2, 2, ...best.words)
    }
    const text = words.join(' '), extra = last ? 0 : loose ? 6 : (width - wide(text, size)) / (words.length - 1)
    let at = x
    const places = words.map(word => { const from = at, to = from + wide(word, size); at = to + wide(' ', size) + extra; return { text: word, from, to } })
    return { text, x, y: top - row * leading, size, spacing: extra, to: places.at(-1).to, words: places, column: x < 300 ? 0 : 1 }
  })
}
const escape = text => text.replace(/[()\\]/g, '\\$&'), number = value => Number(value.toFixed(5))
const show = ({ text, x, y, size, spacing }) => `/F ${size} Tf ${number(spacing)} Tw 1 0 0 1 ${number(x)} ${number(y)} Tm (${escape(text)}) Tj`

/**
 * `pages` is `[{ lines, order?, view?, rotate?, unit?, links?, extra? }]`: `lines` in the order meant, `order` as they are written.
 */
export function pdfWith(pages) {
  const parts = [], offsets = []
  let at = 0
  const push = data => { const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, 'latin1'); parts.push(bytes); at += bytes.length }
  const object = (...body) => { offsets.push(at); push(`${offsets.length} 0 obj\n`); body.forEach(push); push('\nendobj\n') }
  push('%PDF-1.7\n')
  object('<< /Type /Catalog /Pages 2 0 R >>')
  object(`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, n) => `${7 + n * 2} 0 R`).join(' ')}] >>`)
  object(`<< /Type /Font /Subtype /TrueType /BaseFont /AAAAAA+LiberationSans /Encoding /WinAnsiEncoding /FirstChar 32 /LastChar 126 /Widths [${widths.slice(0, 95).map(number).join(' ')}] /FontDescriptor 4 0 R >>`)
  object(`<< /Type /FontDescriptor /FontName /AAAAAA+LiberationSans /Flags 32 /FontBBox [-544 -303 1302 980] /ItalicAngle 0 /Ascent ${Math.round(ascent * 1000)} /Descent ${Math.round(descent * 1000)} /CapHeight 729 /StemV 80 /FontFile2 5 0 R >>`)
  object(`<< /Length ${font.length} /Length1 ${font.length} >>\nstream\n`, font, '\nendstream')
  object('<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /FontDescriptor << /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 80 >> >>] >>')
  pages.forEach(({ lines, order = lines, media = [0, 0, 612, 792], view, rotate = 0, unit, links = [], extra = '' }, index) => {
    const content = `BT ${order.map(show).join('\n')} 0 Tw ${extra} ET`
    object(`<< /Type /Page /Parent 2 0 R /MediaBox [${media.join(' ')}]${view ? ` /CropBox [${view.join(' ')}]` : ''}${unit ? ` /UserUnit ${unit}` : ''} /Rotate ${rotate} /Resources << /Font << /F 3 0 R /C 6 0 R >> >> /Contents ${8 + index * 2} 0 R /Annots [${links.map(rect => `<< /Type /Annot /Subtype /Link /Rect [${rect.map(number).join(' ')}] /Border [0 0 0] /A << /S /URI /URI (https://example.test/source) >> >>`).join(' ')}] >>`)
    object(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`)
  })
  const xref = at
  push(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`)
  return Buffer.concat(parts)
}

const spread = (seed, loose) => [...column({ x: 54, top: 720, width: 240, lines: 54, seed, loose }), ...column({ x: 318, top: 720, width: 240, lines: 54, seed: seed + 77, loose })]
/** Text that no font of the file draws, so that its letters cannot be measured. */
const CHINESE = '<6F6E 6C60 89C2 5BDF 8BB0 5F55 4E0E 65B9 6CD5 8BA8 8BBA>'
const kind = page => ({ lines: column({ x: 120, top: 520, width: 260, lines: 6, seed: 5 }), extra: `/C 14 Tf 1 0 0 1 120 400 Tm ${CHINESE} Tj`, ...page })
/** The same text at the same place of the page, however the page is turned, cut or measured. */
export const KINDS = [{}, { rotate: 90 }, { rotate: 180 }, { rotate: 270 }, { view: [100, 300, 500, 700] }, { view: [100, 300, 500, 700], rotate: 90 }, { media: [-100, -50, 512, 742] }, { unit: 2 }]
const first = spread(11), linked = spread(37), pages = [
  { lines: first }, { lines: spread(23) },
  // Written row by row across both columns.
  { lines: first, order: first.slice(0, 54).flatMap((line, row) => [line, first[54 + row]]) },
  { lines: linked, links: [2, 5, 9, 20, 60, 61].map(row => { const { words, y } = linked[row]; return [words[1].from, y - 2, words[3].to, y + 9] }) },
  ...KINDS.map(kind), { lines: spread(41, true) }, ...Array.from({ length: 26 }, (_, n) => ({ lines: spread(100 + n) })),
]
export const paper = { pages: pages.map(page => ({ rotate: 0, unit: 1, ...page, view: page.view ?? page.media ?? [0, 0, 612, 792] })), bytes: () => pdfWith(pages), linked: 3, kinds: 4, loose: 12 }

/** Builds the viewer so that a page's checks reach the open document in `window.pdfs`. The app itself has no such door. */
export const exposePdf = {
  name: 'expose-pdf', enforce: 'pre', transform(code, id) {
    const change = (from, to) => { if (!code.includes(from)) throw new Error(`${id} no longer has ${from}`); code = code.replace(from, to) }
    if (id.endsWith('/components/pdf/pdfSurface.ts')) {
      change('export function createSurface(', `export function createSurface(from: Parameters<typeof create>[0]): PdfSurface {
        const surface = create(from), open = { surface, ...from, heard: [] as unknown[], presses: [] as unknown[] }
        surface.onSelection((selection, refused) => open.heard.push(selection ?? refused ?? null)); surface.onPagePress(press => open.presses.push(press))
        ;((window as unknown as { pdfs?: unknown[] }).pdfs ??= []).push(open)
        return surface
      }
      function create(`)
      return code
    }
    if (id.endsWith('/components/pdf/PdfViewer.tsx')) {
      change('if (!latest.current.onSurface) return', ''); change('latest.current.onSurface(createSurface(', ';(latest.current.onSurface ?? (() => {}))(createSurface(')
      return code
    }
  },
}
