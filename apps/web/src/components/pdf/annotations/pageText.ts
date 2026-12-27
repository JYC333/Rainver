import type { PDFDocumentProxy } from 'pdfjs-dist'
import { pdfPageText, type PdfPageText } from '@rainver/reader-document'
import { textBox, type TextBox } from './geometry'

interface Item { str: string; dir: string; transform: number[]; width: number; height: number; fontName: string; hasEOL: boolean }
interface Style { ascent: number; descent: number; vertical: boolean; fontSubstitutionLoadedName?: string }
/** What pdf.js reads of one page: its text, and each run of it that is not empty, in the same order as the text layer's elements. */
export interface PageText extends PdfPageText { runs: { item: Item; start: number; end: number }[]; styles: Record<string, Style> }

/** Pages whose text is kept. A selection touches two, and people mark several times on the same ones. */
const KEPT = 8

export function pageTexts(pdf: PDFDocumentProxy) {
  const kept = new Map<number, Promise<PageText>>()
  const read = async (pageIndex: number): Promise<PageText> => {
    const { items, styles } = await (await pdf.getPage(pageIndex + 1)).getTextContent({ includeMarkedContent: true, disableNormalization: true })
    const page = pdfPageText(items as Item[])
    return { ...page, styles: styles as unknown as Record<string, Style>,
      runs: (items as Item[]).filter(({ str }) => str !== undefined).map((item, index) => ({ item, ...page.items[index]! })).filter(({ item }) => item.str) }
  }
  return (pageIndex: number) => {
    const text = kept.get(pageIndex) ?? read(pageIndex)
    kept.delete(pageIndex); kept.set(pageIndex, text)
    text.catch(() => kept.delete(pageIndex))
    if (kept.size > KEPT) kept.delete(kept.keys().next().value!)
    return text
  }
}

const SIZE = 100
/** What is between words. Some files name no character for their spaces, and pdf.js gives a control character. */
// eslint-disable-next-line no-control-regex
const GAP = /[\s\u0000-\u001f]/g
let canvas: CanvasRenderingContext2D | null = null
const drawnWith = (font: string) => { for (const face of document.fonts) if (face.status === 'loaded' && face.family.replace(/^["']|["']$/g, '') === font) return true; return false }

/**
 * How far along its run each place in it is, in units of the page. pdf.js loads the fonts it draws with, so their own widths are
 * measured; the rest lies between its words, or, in a single word, between its letters. Null where the
 * letters cannot be measured one after the other.
 */
function measured({ str, dir, transform, width }: Item, vertical: boolean, fontName: string): ((at: number) => number) | null {
  if (vertical || dir === 'rtl' || !drawnWith(fontName)) return null
  canvas ??= document.createElement('canvas').getContext('2d')
  if (!canvas) return null
  const context = canvas, scale = Math.hypot(transform[0]!, transform[1]!) / SIZE
  context.font = `${SIZE}px "${fontName}"`; context.fontKerning = 'none'
  const wide = (text: string) => context.measureText(text.replace(GAP, '')).width * scale, gaps = (text: string) => text.match(GAP)?.length ?? 0
  const rest = width - wide(str), all = gaps(str)
  return all && rest > 0 ? at => wide(str.slice(0, at)) + rest * gaps(str.slice(0, at)) / all : at => wide(str.slice(0, at)) + rest * at / str.length
}

/** The place of a part of a run. `shown` tells where the browser shows it, as fractions along the run, for text that cannot be measured. */
export function runBox({ item, styles }: { item: Item; styles: PageText['styles'] }, from: number, to: number, shown: () => [number, number]): TextBox {
  const style = styles[item.fontName], length = style?.vertical ? item.height : item.width, whole = from === 0 && to === item.str.length
  const place = whole ? null : measured(item, Boolean(style?.vertical), style?.fontSubstitutionLoadedName ?? item.fontName)
  const [start, end] = whole ? [0, length] : place ? [place(from), place(to)] : shown().map(share => share * length) as [number, number]
  if (style?.vertical) {
    // A column of upright letters, hanging from the middle of its top.
    const [a, b, c, d, e, f] = item.transform as [number, number, number, number, number, number], half = Math.hypot(a, b) / 2
    return textBox([-c, -d, a, b, e, f], start, end, -half, half)
  }
  const height = Math.hypot(item.transform[2]!, item.transform[3]!)
  const [above, below] = style && style.ascent > 0 ? [style.ascent, Math.min(0, style.descent)] : [0.8, -0.2]
  return textBox(item.transform, start, end, below * height, above * height)
}
